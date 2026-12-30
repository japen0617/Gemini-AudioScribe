import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile, toBlobURL } from '@ffmpeg/util';

let ffmpegSingleton: FFmpeg | null = null;
let ffmpegLoadPromise: Promise<FFmpeg> | null = null;

function mapLangToIso639_2(langCode?: string): string {
  const code = (langCode || 'zh-TW').toLowerCase();
  if (code.startsWith('zh')) return 'chi'; // ISO 639-2/B preferred by Apple QuickTime / AVFoundation
  if (code.startsWith('en')) return 'eng';
  if (code.startsWith('ja')) return 'jpn';
  if (code.startsWith('ko')) return 'kor';
  if (code.startsWith('es')) return 'spa';
  if (code.startsWith('fr')) return 'fra';
  if (code.startsWith('de')) return 'deu';
  if (code.startsWith('th')) return 'tha';
  if (code.startsWith('vi')) return 'vie';
  if (code.startsWith('id')) return 'ind';
  return 'und';
}

function getSafeVideoExtension(fileName?: string, mimeType?: string): string {
  if (fileName) {
    const extMatch = fileName.toLowerCase().match(/\.([a-z0-9]{2,5})$/);
    if (extMatch && ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'ts', 'flv'].includes(extMatch[1])) {
      return extMatch[1];
    }
  }
  const mt = (mimeType || '').toLowerCase();
  if (mt.includes('quicktime')) return 'mov';
  if (mt.includes('webm')) return 'webm';
  if (mt.includes('matroska') || mt.includes('mkv')) return 'mkv';
  return 'mp4';
}

function sanitizeSrtForMovText(rawSrt: string): string {
  return rawSrt
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim() + '\n';
}

interface Mp4BoxSpan {
  start: number;
  end: number;
  dataStart: number;
}

function findMp4Boxes(bytes: Uint8Array, view: DataView, start: number, end: number, target: string): Mp4BoxSpan[] {
  const results: Mp4BoxSpan[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = view.getUint32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    let headerLen = 8;
    if (size === 1 && pos + 16 <= end) {
      size = Number(view.getBigUint64(pos + 8));
      headerLen = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerLen || pos + size > end) break;
    if (type === target) {
      results.push({ start: pos, end: pos + size, dataStart: pos + headerLen });
    }
    pos += size;
  }
  return results;
}

/**
 * In-place MP4 moov patcher for Apple QuickTime Player / AVFoundation compatibility.
 * FFmpeg's mp4 mov_text muxer writes tkhd width=0, height=0 and tx3g default-text-box=(0,0,0,0),
 * which causes QuickTime Player to clip subtitles to 0x0 pixels (invisible).
 * Patching these fixed-size fields in-place keeps all chunk offsets (stco/co64) 100% intact.
 */
function patchMp4SubtitleTrackForQuickTime(mp4Bytes: Uint8Array): void {
  try {
    const view = new DataView(mp4Bytes.buffer, mp4Bytes.byteOffset, mp4Bytes.byteLength);
    const moov = findMp4Boxes(mp4Bytes, view, 0, mp4Bytes.byteLength, 'moov')[0];
    if (!moov) return;

    const traks = findMp4Boxes(mp4Bytes, view, moov.dataStart, moov.end, 'trak');
    let videoW = 1280;
    let videoH = 720;
    const subTraks: Array<{ tkhd: Mp4BoxSpan; mdia: Mp4BoxSpan }> = [];

    for (const trak of traks) {
      const tkhd = findMp4Boxes(mp4Bytes, view, trak.dataStart, trak.end, 'tkhd')[0];
      const mdia = findMp4Boxes(mp4Bytes, view, trak.dataStart, trak.end, 'mdia')[0];
      if (!tkhd || !mdia) continue;

      const hdlr = findMp4Boxes(mp4Bytes, view, mdia.dataStart, mdia.end, 'hdlr')[0];
      if (!hdlr || hdlr.start + 20 > hdlr.end) continue;
      const handler = String.fromCharCode(
        mp4Bytes[hdlr.start + 16],
        mp4Bytes[hdlr.start + 17],
        mp4Bytes[hdlr.start + 18],
        mp4Bytes[hdlr.start + 19]
      );

      const ver = view.getUint8(tkhd.dataStart);
      const wOff = ver === 1 ? tkhd.dataStart + 88 : tkhd.dataStart + 76;
      const hOff = ver === 1 ? tkhd.dataStart + 92 : tkhd.dataStart + 80;

      if (handler === 'vide' && hOff + 4 <= tkhd.end) {
        const parsedW = Math.round(view.getUint32(wOff) / 65536);
        const parsedH = Math.round(view.getUint32(hOff) / 65536);
        if (parsedW >= 160 && parsedH >= 120) {
          videoW = parsedW;
          videoH = parsedH;
        }
      } else if (handler === 'sbtl' || handler === 'text') {
        subTraks.push({ tkhd, mdia });
      }
    }

    for (const { tkhd, mdia } of subTraks) {
      const subH = Math.max(72, Math.round(videoH * 0.16));
      const ty = Math.max(0, videoH - subH);
      const ver = view.getUint8(tkhd.dataStart);
      const layerOff = ver === 1 ? tkhd.dataStart + 44 : tkhd.dataStart + 32;
      const tyOff = ver === 1 ? tkhd.dataStart + 80 : tkhd.dataStart + 68;
      const wOff = ver === 1 ? tkhd.dataStart + 88 : tkhd.dataStart + 76;
      const hOff = ver === 1 ? tkhd.dataStart + 92 : tkhd.dataStart + 80;

      if (hOff + 4 <= tkhd.end) {
        // Ensure TrackEnabled | TrackInMovie flags (0x000003)
        mp4Bytes[tkhd.dataStart + 1] = 0x00;
        mp4Bytes[tkhd.dataStart + 2] = 0x00;
        mp4Bytes[tkhd.dataStart + 3] = 0x03;
        // Render subtitle layer above video (layer = -1) at bottom of frame
        view.setInt16(layerOff, -1);
        view.setInt32(tyOff, ty * 65536);
        view.setUint32(wOff, videoW * 65536);
        view.setUint32(hOff, subH * 65536);
      }

      const minf = findMp4Boxes(mp4Bytes, view, mdia.dataStart, mdia.end, 'minf')[0];
      const stbl = minf && findMp4Boxes(mp4Bytes, view, minf.dataStart, minf.end, 'stbl')[0];
      const stsd = stbl && findMp4Boxes(mp4Bytes, view, stbl.dataStart, stbl.end, 'stsd')[0];
      if (!stsd || stsd.dataStart + 8 >= stsd.end) continue;

      const tx3g = findMp4Boxes(mp4Bytes, view, stsd.dataStart + 8, stsd.end, 'tx3g')[0];
      if (tx3g && tx3g.end - tx3g.start >= 46) {
        const o = tx3g.start;
        // 0x80000000 = kDisplayAllSamplesForced so QuickTime displays subtitles automatically on open
        view.setUint32(o + 16, 0x80000000);
        // Horizontal center (1), vertical bottom (-1 = 0xff)
        view.setUint8(o + 20, 0x01);
        view.setUint8(o + 21, 0xff);
        // Transparent background (0x00000000) so QuickTime uses its native clean caption pill
        view.setUint32(o + 22, 0x00000000);
        // Non-zero default-text-box: top=0, left=0, bottom=subH, right=videoW
        view.setInt16(o + 26, 0);
        view.setInt16(o + 28, 0);
        view.setInt16(o + 30, Math.min(32767, subH));
        view.setInt16(o + 32, Math.min(32767, videoW));
        // Readable font size (~5% of video height) & opaque white text
        view.setUint8(o + 41, Math.max(24, Math.min(64, Math.round(videoH * 0.05))));
        view.setUint32(o + 42, 0xffffffff);
      }
    }
  } catch (err) {
    console.warn('[VideoMuxer] QuickTime tx3g patch skipped:', err);
  }
}

async function resolveCoreUrls(): Promise<{ coreURL: string; wasmURL: string }> {
  const localBase = `${window.location.origin}/ffmpeg-core`;
  try {
    const probe = await fetch(`${localBase}/ffmpeg-core.js`, { method: 'HEAD' });
    if (probe.ok) {
      const [coreURL, wasmURL] = await Promise.all([
        toBlobURL(`${localBase}/ffmpeg-core.js`, 'text/javascript'),
        toBlobURL(`${localBase}/ffmpeg-core.wasm`, 'application/wasm'),
      ]);
      return { coreURL, wasmURL };
    }
  } catch {
    // Fall back to CDN below
  }

  const cdnBase = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm';
  const [coreURL, wasmURL] = await Promise.all([
    toBlobURL(`${cdnBase}/ffmpeg-core.js`, 'text/javascript'),
    toBlobURL(`${cdnBase}/ffmpeg-core.wasm`, 'application/wasm'),
  ]);
  return { coreURL, wasmURL };
}

async function getLoadedFfmpeg(onStatus?: (pct: number, stage: string) => void): Promise<FFmpeg> {
  if (ffmpegSingleton && ffmpegSingleton.loaded) {
    return ffmpegSingleton;
  }
  if (ffmpegLoadPromise) {
    return ffmpegLoadPromise;
  }

  ffmpegLoadPromise = (async () => {
    onStatus?.(5, '正在載入瀏覽器無損封裝引擎（首次載入約需數秒，之後會自動快取）...');
    const instance = new FFmpeg();
    const { coreURL, wasmURL } = await resolveCoreUrls();
    await instance.load({ coreURL, wasmURL });
    ffmpegSingleton = instance;
    return instance;
  })();

  try {
    return await ffmpegLoadPromise;
  } catch (err) {
    ffmpegLoadPromise = null;
    throw err;
  }
}

export interface MuxDubbingVideoOptions {
  videoBlob: Blob;
  videoFileName?: string;
  dubbingWavBlob: Blob;
  dubbingLanguage?: string;
  srtContent?: string | null;
  subtitleTitle?: string;
  subtitleLangCode?: string;
  keepOriginalAudioTrack?: boolean;
  onProgress?: (pct: number, stage: string) => void;
}

export interface MuxDubbingVideoResult {
  blob: Blob;
  sizeBytes: number;
  videoCopiedLosslessly: boolean;
  hasEmbeddedSubtitle: boolean;
  audioTrackCount: number;
}

/**
 * Browser-side lossless MP4 remuxer using single-threaded @ffmpeg/ffmpeg WASM.
 * Zero server/Cloud Run memory or upload overhead:
 *  - Video stream: copied bit-for-bit (-c:v copy) for instant lossless output
 *  - Audio stream: encodes 24kHz dubbed WAV to universal AAC 192kbps
 *  - Optional 2nd audio track: keeps original audio for bilingual player switching
 *  - Optional soft subtitle track: embeds UTF-8 SRT as standard MP4 mov_text (TX3G)
 */
export async function muxDubbingIntoMp4(options: MuxDubbingVideoOptions): Promise<MuxDubbingVideoResult> {
  const {
    videoBlob,
    videoFileName,
    dubbingWavBlob,
    dubbingLanguage = 'zh-TW',
    srtContent,
    subtitleTitle = '繁體中文',
    subtitleLangCode = 'zh-TW',
    keepOriginalAudioTrack = false,
    onProgress,
  } = options;

  const ffmpeg = await getLoadedFfmpeg(onProgress);

  const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const ext = getSafeVideoExtension(videoFileName, videoBlob.type);
  const inputVideoPath = `in_${runId}.${ext}`;
  const inputAudioPath = `dub_${runId}.wav`;
  const inputSrtPath = `sub_${runId}.srt`;
  const outputPath = `out_${runId}.mp4`;

  const cleanedSrt = srtContent && srtContent.trim().length > 0 ? sanitizeSrtForMovText(srtContent) : null;
  const recentLogs: string[] = [];

  const handleLog = ({ message }: { message: string }) => {
    if (message) {
      recentLogs.push(message);
      if (recentLogs.length > 30) recentLogs.shift();
    }
  };

  const handleProgress = ({ progress }: { progress: number }) => {
    if (typeof progress === 'number' && Number.isFinite(progress)) {
      const clamped = Math.max(0, Math.min(1, progress));
      const pct = Math.round(25 + clamped * 68);
      onProgress?.(pct, `正在封裝原畫質 MP4 影片（${Math.round(clamped * 100)}%）...`);
    }
  };

  ffmpeg.on('log', handleLog);
  ffmpeg.on('progress', handleProgress);

  try {
    onProgress?.(12, '正在將原影片與中文配音音軌寫入瀏覽器記憶體工作區...');
    await ffmpeg.writeFile(inputVideoPath, await fetchFile(videoBlob));
    onProgress?.(20, '正在載入中文配音音軌與字幕...');
    await ffmpeg.writeFile(inputAudioPath, await fetchFile(dubbingWavBlob));

    if (cleanedSrt) {
      const srtBytes = new TextEncoder().encode(cleanedSrt);
      await ffmpeg.writeFile(inputSrtPath, srtBytes);
    }

    const dubLangIso = mapLangToIso639_2(dubbingLanguage);
    const subLangIso = mapLangToIso639_2(subtitleLangCode);

    const buildArgs = (losslessVideo: boolean, withSubtitles: boolean): string[] => {
      const args: string[] = ['-i', inputVideoPath, '-i', inputAudioPath];
      if (withSubtitles && cleanedSrt) {
        args.push('-sub_charenc', 'UTF-8', '-i', inputSrtPath);
      }

      // Stream mapping: video from input 0, dubbed Chinese audio as track 0
      args.push('-map', '0:v:0', '-map', '1:a:0');
      if (keepOriginalAudioTrack) {
        args.push('-map', '0:a:0?');
      }
      if (withSubtitles && cleanedSrt) {
        args.push('-map', '2:s:0');
      }

      // Video codec: bit-for-bit lossless copy by default
      if (losslessVideo) {
        args.push('-c:v', 'copy');
      } else {
        args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-pix_fmt', 'yuv420p');
      }

      // Audio codec: AAC for maximum MP4 player compatibility
      args.push('-c:a:0', 'aac', '-b:a:0', '192k', '-ar', '48000');
      args.push('-metadata:s:a:0', `language=${dubLangIso}`);
      args.push('-metadata:s:a:0', 'title=中文配音');
      args.push('-disposition:a:0', 'default');

      if (keepOriginalAudioTrack) {
        args.push('-c:a:1', 'aac', '-b:a:1', '128k');
        args.push('-metadata:s:a:1', 'title=原始音軌');
        args.push('-disposition:a:1', '0');
      }

      // Soft subtitle track: MP4 standard mov_text (TX3G) with QuickTime-friendly metadata
      if (withSubtitles && cleanedSrt) {
        args.push('-c:s', 'mov_text');
        args.push('-metadata:s:s:0', `language=${subLangIso}`);
        args.push('-metadata:s:s:0', `title=${subtitleTitle}`);
        args.push('-metadata:s:s:0', `handler_name=${subtitleTitle}`);
        args.push('-disposition:s:0', 'default+forced');
      }

      args.push('-movflags', '+faststart', outputPath);
      return args;
    };

    onProgress?.(25, '正在無損複製原畫質視訊並封裝中文音軌與字幕...');
    let videoCopiedLosslessly = true;
    let hasEmbeddedSubtitle = Boolean(cleanedSrt);

    let exitCode = await ffmpeg.exec(buildArgs(true, hasEmbeddedSubtitle));

    // If lossless copy into MP4 failed on a non-MP4 source (e.g. WebM VP8/Theora), retry with fast H.264 compatibility transcode
    if (exitCode !== 0 && !['mp4', 'mov', 'm4v'].includes(ext)) {
      onProgress?.(30, '偵測到原影片編碼與 MP4 容器不相容，改用相容模式快速轉封裝...');
      videoCopiedLosslessly = false;
      exitCode = await ffmpeg.exec(buildArgs(false, hasEmbeddedSubtitle));
    }

    // If subtitle muxing failed specifically, fall back to audio-only lossless MP4 so user still gets video
    if (exitCode !== 0 && hasEmbeddedSubtitle) {
      onProgress?.(35, '字幕軌封裝異常，嘗試僅封裝無損畫質與中文配音音軌...');
      hasEmbeddedSubtitle = false;
      videoCopiedLosslessly = true;
      exitCode = await ffmpeg.exec(buildArgs(true, false));
    }

    if (exitCode !== 0) {
      const errTail = recentLogs.slice(-6).join(' | ');
      throw new Error(`瀏覽器 MP4 封裝失敗（代碼 ${exitCode}）。${errTail ? `詳情：${errTail}` : ''}`);
    }

    onProgress?.(95, '正在產生 MP4 下載檔案...');
    const outputData = await ffmpeg.readFile(outputPath);
    const uint8 =
      outputData instanceof Uint8Array
        ? outputData
        : new TextEncoder().encode(String(outputData));

    // Copy into standalone ArrayBuffer to guarantee clean Blob memory after FS cleanup
    const cleanCopy = new Uint8Array(uint8.byteLength);
    cleanCopy.set(uint8);

    // Patch subtitle tkhd dimensions + tx3g text-box in-place for Apple QuickTime Player visibility
    if (hasEmbeddedSubtitle) {
      patchMp4SubtitleTrackForQuickTime(cleanCopy);
    }

    const mp4Blob = new Blob([cleanCopy.buffer], { type: 'video/mp4' });

    if (mp4Blob.size < 1024) {
      throw new Error('產出的 MP4 檔案異常過小，請確認原影片檔案未損毀。');
    }

    onProgress?.(100, '原畫質中文配音 MP4 封裝完成！');
    return {
      blob: mp4Blob,
      sizeBytes: mp4Blob.size,
      videoCopiedLosslessly,
      hasEmbeddedSubtitle,
      audioTrackCount: keepOriginalAudioTrack ? 2 : 1,
    };
  } finally {
    ffmpeg.off('log', handleLog);
    ffmpeg.off('progress', handleProgress);
    await Promise.allSettled([
      ffmpeg.deleteFile(inputVideoPath),
      ffmpeg.deleteFile(inputAudioPath),
      ...(cleanedSrt ? [ffmpeg.deleteFile(inputSrtPath)] : []),
      ffmpeg.deleteFile(outputPath),
    ]);
  }
}
