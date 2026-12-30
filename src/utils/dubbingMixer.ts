import { DubbingMixerSettings, DubbingParagraph, TranscriptionProject } from '../types';
import { secondsToSrtTime } from './subtitleUtils';

/**
 * Group subtitle segments into natural 15-35s dubbing paragraphs based on:
 *  - speaker switches
 *  - natural silence gaps (>= 0.8s)
 *  - comfortable spoken length (~60-145 chars or <= 32s)
 */
export function buildNaturalDubbingParagraphs(
  project: TranscriptionProject,
  targetLanguage: string,
  speakerVoiceMap: Record<string, string>,
  defaultStyle: string
): DubbingParagraph[] {
  const segments = project.segments || [];
  if (segments.length === 0) return [];

  const translation = project.translations?.[targetLanguage];
  const transLookup = new Map<number, string>();
  if (translation && Array.isArray(translation.segments)) {
    for (const ts of translation.segments) {
      transLookup.set(ts.id, String(ts.text || '').trim());
    }
  }

  const useTranslated = transLookup.size > 0;
  const paragraphs: DubbingParagraph[] = [];

  let currentSegs: Array<{
    id: number;
    start: number;
    end: number;
    speaker: string;
    sourceText: string;
    targetText: string;
  }> = [];

  const flush = () => {
    if (currentSegs.length === 0) return;
    const first = currentSegs[0];
    const last = currentSegs[currentSegs.length - 1];
    const speaker = first.speaker || '主講者';
    const isCjkTarget = targetLanguage.startsWith('zh') || targetLanguage === 'ja';
    const joiner = isCjkTarget ? '' : ' ';
    const mergedText = currentSegs
      .map((s) => s.targetText.trim())
      .filter(Boolean)
      .join(joiner)
      .replace(/\s{2,}/g, ' ')
      .trim();

    if (!mergedText) {
      currentSegs = [];
      return;
    }

    const idx = paragraphs.length + 1;
    const voiceId = speakerVoiceMap[speaker] || speakerVoiceMap.default || 'Kore';

    paragraphs.push({
      id: `para_${idx}_${first.id}`,
      index: idx,
      speaker,
      segmentIds: currentSegs.map((s) => s.id),
      start: first.start,
      end: Math.max(first.start + 0.5, last.end),
      startTimeStr: secondsToSrtTime(first.start),
      endTimeStr: secondsToSrtTime(Math.max(first.start + 0.5, last.end)),
      sourceText: currentSegs.map((s) => s.sourceText.trim()).filter(Boolean).join(' '),
      text: mergedText,
      voiceId,
      style: defaultStyle,
      status: 'idle',
    });
    currentSegs = [];
  };

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const speaker = (seg.speaker || '主講者').trim();
    const sourceText = String(seg.text || '').trim();
    const targetText = useTranslated
      ? (transLookup.get(seg.id) || sourceText)
      : sourceText;

    if (!targetText) continue;

    if (currentSegs.length > 0) {
      const first = currentSegs[0];
      const prev = currentSegs[currentSegs.length - 1];
      const gap = Math.max(0, seg.start - prev.end);
      const curDuration = prev.end - first.start;
      const projectedDuration = seg.end - first.start;
      const curChars = currentSegs.reduce((sum, s) => sum + s.targetText.length, 0);
      const projectedChars = curChars + targetText.length;

      const speakerChanged = speaker !== first.speaker;
      const naturalPauseBreak = gap >= 0.8 && (curDuration >= 10 || curChars >= 38);
      const lengthLimitBreak = projectedDuration > 32 || projectedChars > 145;

      if (speakerChanged || naturalPauseBreak || lengthLimitBreak) {
        flush();
      }
    }

    currentSegs.push({
      id: seg.id,
      start: seg.start,
      end: seg.end,
      speaker,
      sourceText,
      targetText,
    });
  }

  flush();
  return paragraphs;
}

/**
 * Encode a 1-channel or 2-channel AudioBuffer to 16-bit PCM WAV Blob
 */
function encodeAudioBufferToWav(buffer: AudioBuffer): Blob {
  const numChannels = Math.min(2, buffer.numberOfChannels);
  const sampleRate = buffer.sampleRate;
  const frameCount = buffer.length;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = frameCount * blockAlign;

  const arrayBuffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(arrayBuffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(buffer.getChannelData(ch));
  }

  let offset = 44;
  for (let i = 0; i < frameCount; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const s = Math.max(-1, Math.min(1, channels[ch][i] || 0));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([arrayBuffer], { type: 'audio/wav' });
}

/**
 * Assemble all synthesized dubbing paragraph WAVs on a timeline via Web Audio OfflineAudioContext,
 * optionally mixing with ducked original audio (-18 dB default) and applying gentle speedup (<= maxSpeedUp)
 * to prevent adjacent dubbed paragraphs from overlapping.
 */
export async function mixDubbingTimelineToWav(params: {
  paragraphs: DubbingParagraph[];
  paragraphBlobs: Map<string, Blob>;
  originalAudioBlob?: Blob | null;
  totalDurationSec: number;
  settings: DubbingMixerSettings;
}): Promise<{ blob: Blob; durationSec: number }> {
  const { paragraphs, paragraphBlobs, originalAudioBlob, totalDurationSec, settings } = params;
  const sampleRate = 24000;
  const AudioCtxClass =
    window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const decodeCtx = new AudioCtxClass();

  try {
    let originalBuffer: AudioBuffer | null = null;
    if (settings.mode === 'mixed' && originalAudioBlob && settings.originalVolume > 0.001) {
      try {
        const origAb = await originalAudioBlob.arrayBuffer();
        originalBuffer = await decodeCtx.decodeAudioData(origAb);
      } catch (e) {
        console.warn('[DubbingMixer] Could not decode original audio for mixing, continuing pure:', e);
      }
    }

    // Decode all available dubbed paragraph WAV blobs
    const decodedClips: Array<{
      para: DubbingParagraph;
      buffer: AudioBuffer;
      nextStart: number | null;
    }> = [];

    const readyParagraphs = paragraphs.filter((p) => paragraphBlobs.has(p.id));
    for (let i = 0; i < readyParagraphs.length; i++) {
      const p = readyParagraphs[i];
      const blob = paragraphBlobs.get(p.id);
      if (!blob) continue;
      try {
        const ab = await blob.arrayBuffer();
        const buf = await decodeCtx.decodeAudioData(ab);
        const nextStart = i < readyParagraphs.length - 1 ? readyParagraphs[i + 1].start : null;
        decodedClips.push({ para: p, buffer: buf, nextStart });
      } catch (e) {
        console.warn(`[DubbingMixer] Failed to decode clip ${p.id}:`, e);
      }
    }

    if (decodedClips.length === 0) {
      throw new Error('尚無已生成的配音語段可供合成。');
    }

    // Calculate timeline schedule and final output duration
    let cursorEnd = Math.max(totalDurationSec || 0, originalBuffer?.duration || 0);
    const scheduled: Array<{
      buffer: AudioBuffer;
      startTime: number;
      playbackRate: number;
      endTime: number;
    }> = [];

    let prevClipEnd = 0;
    const maxSpeed = Math.max(1.0, Math.min(1.25, settings.maxSpeedUp || 1.2));

    for (const clip of decodedClips) {
      // Never start earlier than previous clip finished (add tiny 0.08s breathing room if delayed)
      const startTime = Math.max(clip.para.start, prevClipEnd > 0 ? prevClipEnd + 0.08 : 0);
      const rawDur = clip.buffer.duration;

      // Determine available window before next paragraph starts
      const targetWindow =
        clip.nextStart !== null
          ? Math.max(0.8, clip.nextStart - startTime - 0.1)
          : Math.max(rawDur, clip.para.end - startTime + 1.5);

      let playbackRate = 1.0;
      if (rawDur > targetWindow && maxSpeed > 1.0) {
        playbackRate = Math.min(maxSpeed, rawDur / targetWindow);
      }

      const effectiveDur = rawDur / playbackRate;
      const endTime = startTime + effectiveDur;
      prevClipEnd = endTime;
      if (endTime + 0.5 > cursorEnd) {
        cursorEnd = endTime + 0.5;
      }

      scheduled.push({
        buffer: clip.buffer,
        startTime,
        playbackRate,
        endTime,
      });
    }

    const numChannels = originalBuffer && originalBuffer.numberOfChannels > 1 ? 2 : 1;
    const totalFrames = Math.max(sampleRate, Math.ceil(cursorEnd * sampleRate));

    const OfflineCtxClass =
      window.OfflineAudioContext ||
      (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext;

    const offlineCtx = new OfflineCtxClass(numChannels, totalFrames, sampleRate);

    // 1. Original background track (ducked to originalVolume)
    if (originalBuffer) {
      const bgSource = offlineCtx.createBufferSource();
      bgSource.buffer = originalBuffer;
      const bgGain = offlineCtx.createGain();
      const baseVol = Math.max(0, Math.min(0.45, settings.originalVolume));
      bgGain.gain.setValueAtTime(baseVol, 0);
      bgSource.connect(bgGain);
      bgGain.connect(offlineCtx.destination);
      bgSource.start(0);
    }

    // 2. Dubbed Chinese speech clips
    const dubGain = offlineCtx.createGain();
    dubGain.gain.setValueAtTime(Math.max(0.3, Math.min(1.5, settings.dubbingVolume || 1.0)), 0);
    dubGain.connect(offlineCtx.destination);

    for (const item of scheduled) {
      const src = offlineCtx.createBufferSource();
      src.buffer = item.buffer;
      src.playbackRate.setValueAtTime(item.playbackRate, item.startTime);
      src.connect(dubGain);
      src.start(item.startTime);
    }

    const rendered = await offlineCtx.startRendering();
    const wavBlob = encodeAudioBufferToWav(rendered);
    return {
      blob: wavBlob,
      durationSec: Number(rendered.duration.toFixed(2)),
    };
  } finally {
    await decodeCtx.close().catch(() => {});
  }
}
