import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Volume2,
  Play,
  Square,
  Download,
  RefreshCw,
  Mic,
  Upload,
  Plus,
  Trash2,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Sliders,
  Users,
  Sparkles,
  Languages,
  Search,
  X,
  Headphones,
  Film,
  Subtitles,
} from 'lucide-react';
import {
  ApiConfig,
  DubbingMixerSettings,
  DubbingParagraph,
  DubbingProjectState,
  SUPPORTED_LANGUAGES,
  TranscriptionProject,
  VoiceAsset,
} from '../types';
import {
  getAudioBlob,
  getCustomVoicesFromStorage,
  removeCustomVoiceFromStorage,
  saveAudioBlob,
  saveCustomVoiceToStorage,
} from '../utils/db';
import {
  audioBlobTo24kMonoWavBase64,
  formatAudioTime,
  pcmBase64ToWavBlob,
} from '../utils/audioUtils';
import { buildNaturalDubbingParagraphs, mixDubbingTimelineToWav } from '../utils/dubbingMixer';
import { generateSrtContent } from '../utils/subtitleUtils';
import { muxDubbingIntoMp4 } from '../utils/videoMuxer';

interface DubbingStudioTabProps {
  project: TranscriptionProject;
  audioBlob?: Blob | null;
  apiConfig?: ApiConfig;
  buildApiHeaders: () => Record<string, string>;
  onUpdateProject: (updated: TranscriptionProject) => void;
  onGoToTranslation: () => void;
}

const DEFAULT_MIXER: DubbingMixerSettings = {
  mode: 'mixed',
  originalVolume: 0.125, // ≈ -18 dB
  dubbingVolume: 1.0,
  maxSpeedUp: 1.2,
};

const STYLE_PRESETS = [
  { label: '專業簡報講者', value: 'Clear, articulate, natural business presentation speaker' },
  { label: '新聞播報風格', value: 'Clear, steady, professional broadcast news anchor' },
  { label: '親切教學解說', value: 'Warm, engaging, friendly tutorial instructor' },
  { label: '沉穩紀錄片旁白', value: 'Calm, authoritative documentary narrator' },
];

const OFFICIAL_CONSENT_SCRIPT =
  'I am the owner of this voice and I consent to Google using this voice to create a synthetic voice model.';

export const DubbingStudioTab: React.FC<DubbingStudioTabProps> = ({
  project,
  audioBlob,
  buildApiHeaders,
  onUpdateProject,
  onGoToTranslation,
}) => {
  const availableTranslations = useMemo(() => Object.keys(project.translations || {}), [project.translations]);
  const defaultTargetLang = useMemo(() => {
    if (project.dubbing?.targetLanguage) return project.dubbing.targetLanguage;
    if (project.translations?.['zh-TW']) return 'zh-TW';
    if (availableTranslations.length > 0) return availableTranslations[0];
    return '__original__';
  }, [project.dubbing?.targetLanguage, project.translations, availableTranslations]);

  const uniqueSpeakers = useMemo(() => {
    const set = new Set<string>();
    for (const seg of project.segments || []) {
      const spk = (seg.speaker || '').trim();
      if (spk) set.add(spk);
    }
    if (set.size === 0) set.add('主講者');
    return Array.from(set);
  }, [project.segments]);

  const [targetLanguage, setTargetLanguage] = useState<string>(defaultTargetLang);
  const [modelPreference, setModelPreference] = useState<DubbingProjectState['modelPreference']>(
    project.dubbing?.modelPreference || 'auto'
  );
  const [defaultStyle, setDefaultStyle] = useState<string>(
    project.dubbing?.defaultStyle || STYLE_PRESETS[0].value
  );
  const [speakerVoiceMap, setSpeakerVoiceMap] = useState<Record<string, string>>(() => {
    if (project.dubbing?.speakerVoiceMap && Object.keys(project.dubbing.speakerVoiceMap).length > 0) {
      return project.dubbing.speakerVoiceMap;
    }
    const defaults = ['Kore', 'Puck', 'Charon', 'Zephyr', 'Aoede', 'Orus', 'Leda', 'Fenrir'];
    const map: Record<string, string> = { default: 'Kore' };
    uniqueSpeakers.forEach((spk, idx) => {
      map[spk] = defaults[idx % defaults.length];
    });
    return map;
  });

  const [paragraphs, setParagraphs] = useState<DubbingParagraph[]>(() => {
    if (project.dubbing?.paragraphs && project.dubbing.paragraphs.length > 0) {
      return project.dubbing.paragraphs;
    }
    return buildNaturalDubbingParagraphs(
      project,
      defaultTargetLang === '__original__' ? (project.sourceLanguage || 'zh-TW') : defaultTargetLang,
      speakerVoiceMap,
      defaultStyle
    );
  });

  const [mixerSettings, setMixerSettings] = useState<DubbingMixerSettings>(() => ({
    ...DEFAULT_MIXER,
    ...(project.dubbing?.mixer || {}),
    mode: !audioBlob ? 'pure' : (project.dubbing?.mixer?.mode || 'mixed'),
  }));

  // Voices catalog state
  const [voices, setVoices] = useState<VoiceAsset[]>([]);
  const [isLoadingVoices, setIsLoadingVoices] = useState<boolean>(false);
  const [voiceSearch, setVoiceSearch] = useState<string>('');
  const [voiceTypeFilter, setVoiceTypeFilter] = useState<'all' | 'prebuilt' | 'replicated'>('all');
  const [auditioningVoiceId, setAuditioningVoiceId] = useState<string | null>(null);

  // Custom voice drawer state
  const [showVoiceDrawer, setShowVoiceDrawer] = useState<boolean>(false);
  const [newVoiceName, setNewVoiceName] = useState<string>('');
  const [newVoiceStore, setNewVoiceStore] = useState<boolean>(true);
  const [newVoiceLang, setNewVoiceLang] = useState<string>('zh-TW');
  const [sourceVoiceFile, setSourceVoiceFile] = useState<Blob | null>(null);
  const [sourceVoiceLabel, setSourceVoiceLabel] = useState<string>('');
  const [consentVoiceFile, setConsentVoiceFile] = useState<Blob | null>(null);
  const [consentVoiceLabel, setConsentVoiceLabel] = useState<string>('');
  const [recordingSlot, setRecordingSlot] = useState<'source' | 'consent' | null>(null);
  const [recordingSec, setRecordingSec] = useState<number>(0);
  const [isCreatingVoice, setIsCreatingVoice] = useState<boolean>(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceSuccess, setVoiceSuccess] = useState<string | null>(null);

  // Batch & single dubbing job state
  const [isGeneratingBatch, setIsGeneratingBatch] = useState<boolean>(false);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [jobStage, setJobStage] = useState<string>('');
  const [jobCooldownSec, setJobCooldownSec] = useState<number>(0);
  const [jobModel, setJobModel] = useState<string>('');
  const [dubbingError, setDubbingError] = useState<string | null>(null);
  const [redubbingId, setRedubbingId] = useState<string | null>(null);

  // Audio playback & mixing state
  const [playingParaId, setPlayingParaId] = useState<string | null>(null);
  const [isMixing, setIsMixing] = useState<boolean>(false);
  const [mixedAudioUrl, setMixedAudioUrl] = useState<string | null>(null);
  const [mixedAudioDuration, setMixedAudioDuration] = useState<number>(0);
  const [mixedAudioModeLabel, setMixedAudioModeLabel] = useState<string>('');

  // Browser-side lossless MP4 remuxing & soft-subtitle state
  const [sourceVideoBlob, setSourceVideoBlob] = useState<Blob | null>(null);
  const [sourceVideoName, setSourceVideoName] = useState<string>('');
  const [sourceVideoAutoLoaded, setSourceVideoAutoLoaded] = useState<boolean>(false);
  const [mp4SubtitleMode, setMp4SubtitleMode] = useState<'translated' | 'bilingual' | 'original' | 'none'>(() =>
    project.translations?.['zh-TW'] || Object.keys(project.translations || {}).length > 0
      ? 'translated'
      : 'original'
  );
  const [keepOriginalAudioTrack, setKeepOriginalAudioTrack] = useState<boolean>(false);
  const [isMuxingMp4, setIsMuxingMp4] = useState<boolean>(false);
  const [mp4ProgressPct, setMp4ProgressPct] = useState<number>(0);
  const [mp4Stage, setMp4Stage] = useState<string>('');
  const [mp4Error, setMp4Error] = useState<string | null>(null);
  const [exportedMp4Url, setExportedMp4Url] = useState<string | null>(null);
  const [exportedVttUrl, setExportedVttUrl] = useState<string | null>(null);
  const [exportedMp4Info, setExportedMp4Info] = useState<{
    sizeBytes: number;
    lossless: boolean;
    hasSub: boolean;
    tracks: number;
    fileName: string;
  } | null>(null);

  const activeAudioElRef = useRef<HTMLAudioElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recorderChunksRef = useRef<Blob[]>([]);
  const recorderTimerRef = useRef<number | null>(null);
  const cancelPollRef = useRef<boolean>(false);
  const videoFileInputRef = useRef<HTMLInputElement | null>(null);

  // Load voices from API + localStorage
  const loadVoices = async () => {
    setIsLoadingVoices(true);
    try {
      const res = await fetch('/api/voices', {
        method: 'GET',
        headers: buildApiHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      const apiList: VoiceAsset[] = Array.isArray(data.voices) ? data.voices : [];
      const localCustom = getCustomVoicesFromStorage();

      // Merge deduplicated (custom local voices first, especially stateless voicekey_...)
      const mergedMap = new Map<string, VoiceAsset>();
      for (const lv of localCustom) {
        mergedMap.set(lv.id, lv);
      }
      for (const av of apiList) {
        if (!mergedMap.has(av.id)) {
          mergedMap.set(av.id, av);
        }
      }
      setVoices(Array.from(mergedMap.values()));
    } catch {
      setVoices(getCustomVoicesFromStorage());
    } finally {
      setIsLoadingVoices(false);
    }
  };

  useEffect(() => {
    loadVoices();
    // Restore previously mixed audio URL from IndexedDB if available
    const restoreKey =
      project.dubbing?.mixer?.mode === 'pure'
        ? project.dubbing?.pureAudioKey
        : project.dubbing?.mixedAudioKey || project.dubbing?.pureAudioKey;
    if (restoreKey) {
      getAudioBlob(restoreKey).then((blob) => {
        if (blob) {
          setMixedAudioUrl(URL.createObjectURL(blob));
          setMixedAudioModeLabel(restoreKey.includes('_pure_') ? '純中文配音' : '原聲壓低混音');
        }
      });
    }
    // Auto-restore cached original video blob if this project came from a video upload
    const candidateVideoKey = project.sourceVideoKey || `video_${project.id}`;
    getAudioBlob(candidateVideoKey).then((vBlob) => {
      if (vBlob && vBlob.size > 0) {
        setSourceVideoBlob(vBlob);
        setSourceVideoName(project.fileName || 'source_video.mp4');
        setSourceVideoAutoLoaded(true);
      } else {
        setSourceVideoBlob(null);
        setSourceVideoName('');
        setSourceVideoAutoLoaded(false);
      }
    });
    return () => {
      cancelPollRef.current = true;
      if (activeAudioElRef.current) {
        activeAudioElRef.current.pause();
      }
      if (recorderTimerRef.current) clearInterval(recorderTimerRef.current);
    };
  }, [project.id]);

  // Persist dubbing state back to project
  const persistDubbingState = (
    nextParagraphs: DubbingParagraph[],
    overrides?: Partial<DubbingProjectState>
  ) => {
    const nextState: DubbingProjectState = {
      targetLanguage,
      modelPreference,
      defaultStyle,
      speakerVoiceMap,
      paragraphs: nextParagraphs,
      mixer: mixerSettings,
      mixedAudioKey: project.dubbing?.mixedAudioKey,
      pureAudioKey: project.dubbing?.pureAudioKey,
      updatedAt: new Date().toISOString(),
      ...overrides,
    };
    onUpdateProject({
      ...project,
      dubbing: nextState,
      updatedAt: new Date().toISOString(),
    });
  };

  // Rebuild natural paragraphs from chosen language
  const handleRebuildParagraphs = (langOverride?: string) => {
    const lang = langOverride ?? targetLanguage;
    const rebuilt = buildNaturalDubbingParagraphs(
      project,
      lang === '__original__' ? (project.sourceLanguage || 'zh-TW') : lang,
      speakerVoiceMap,
      defaultStyle
    );
    setParagraphs(rebuilt);
    persistDubbingState(rebuilt, { targetLanguage: lang });
  };

  // Assign a voice to a speaker (updates all paragraphs for that speaker)
  const handleAssignSpeakerVoice = (speaker: string, voiceId: string) => {
    const nextMap = { ...speakerVoiceMap, [speaker]: voiceId };
    setSpeakerVoiceMap(nextMap);
    const nextParas = paragraphs.map((p) => (p.speaker === speaker ? { ...p, voiceId } : p));
    setParagraphs(nextParas);
    persistDubbingState(nextParas, { speakerVoiceMap: nextMap });
  };

  // Play any Blob via single shared Audio element
  const playBlobOnce = (blob: Blob, tagId: string) => {
    if (activeAudioElRef.current) {
      activeAudioElRef.current.pause();
      activeAudioElRef.current = null;
    }
    if (playingParaId === tagId) {
      setPlayingParaId(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    activeAudioElRef.current = audio;
    setPlayingParaId(tagId);
    audio.onended = () => {
      setPlayingParaId(null);
      URL.revokeObjectURL(url);
    };
    audio.onerror = () => {
      setPlayingParaId(null);
      URL.revokeObjectURL(url);
    };
    audio.play().catch(() => setPlayingParaId(null));
  };

  // Quick 1-sentence voice audition
  const handleAuditionVoice = async (voiceId: string) => {
    if (auditioningVoiceId) return;
    setAuditioningVoiceId(voiceId);
    setDubbingError(null);
    try {
      const sampleText =
        targetLanguage.startsWith('en')
          ? 'Hello, this is a quick voice preview for your dubbing studio.'
          : targetLanguage === 'ja'
          ? 'こんにちは、こちらは日本語吹き替えスタジオの音声プレビューです。'
          : '您好，這是 AI 中文配音工作室的聲線試聽範例，音色清晰自然。';

      const res = await fetch('/api/dubbing-segment', {
        method: 'POST',
        headers: buildApiHeaders(),
        body: JSON.stringify({
          text: sampleText,
          voiceId,
          style: defaultStyle,
          targetLanguage: targetLanguage === '__original__' ? 'zh-TW' : targetLanguage,
          modelPreference,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.audioBase64) {
        throw new Error(data.error || '聲線試聽失敗');
      }
      const wavBlob = pcmBase64ToWavBlob(data.audioBase64, 24000, 1);
      playBlobOnce(wavBlob, `audition_${voiceId}`);
    } catch (err: any) {
      setDubbingError(err?.message || '聲線試聽失敗');
    } finally {
      setAuditioningVoiceId(null);
    }
  };

  // Play an already generated paragraph WAV from IndexedDB
  const handlePlayParagraph = async (para: DubbingParagraph) => {
    if (!para.audioKey) return;
    if (playingParaId === para.id) {
      activeAudioElRef.current?.pause();
      setPlayingParaId(null);
      return;
    }
    const blob = await getAudioBlob(para.audioKey);
    if (!blob) {
      setDubbingError(`找不到第 ${para.index} 段的本機配音音訊，請點選「單段重配」。`);
      return;
    }
    playBlobOnce(blob, para.id);
  };

  // Re-dub a single paragraph
  const handleRedubSingle = async (para: DubbingParagraph) => {
    if (redubbingId || isGeneratingBatch) return;
    setRedubbingId(para.id);
    setDubbingError(null);

    try {
      const res = await fetch('/api/dubbing-segment', {
        method: 'POST',
        headers: buildApiHeaders(),
        body: JSON.stringify({
          text: para.text,
          voiceId: para.voiceId,
          style: para.style || defaultStyle,
          targetLanguage: targetLanguage === '__original__' ? 'zh-TW' : targetLanguage,
          modelPreference,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.audioBase64) {
        throw new Error(data.error || '單段重新配音失敗');
      }

      const wavBlob = pcmBase64ToWavBlob(data.audioBase64, 24000, 1);
      const audioKey = `dub_${project.id}_${para.id}`;
      await saveAudioBlob(audioKey, wavBlob);

      const nextParas = paragraphs.map((p) =>
        p.id === para.id
          ? {
              ...p,
              status: 'done' as const,
              error: undefined,
              audioDuration: data.durationSec,
              modelUsed: data.modelUsed,
              audioKey,
            }
          : p
      );
      setParagraphs(nextParas);
      persistDubbingState(nextParas);
      playBlobOnce(wavBlob, para.id);
    } catch (err: any) {
      setDubbingError(err?.message || '單段重新配音失敗');
    } finally {
      setRedubbingId(null);
    }
  };

  // Start async paced batch dubbing job
  const handleStartBatchDubbing = async () => {
    if (isGeneratingBatch || paragraphs.length === 0) return;
    setIsGeneratingBatch(true);
    setDubbingError(null);
    setJobCooldownSec(0);
    setJobStage('正在提交非同步配音排程...');
    cancelPollRef.current = false;

    // Mark paragraphs without audio (or failed) as pending; if all are done, regenerate all
    const pendingTargets = paragraphs.filter((p) => p.status !== 'done' || !p.audioKey);
    const toProcess = pendingTargets.length > 0 ? pendingTargets : paragraphs;
    const toProcessIds = new Set(toProcess.map((p) => p.id));

    let workingParas: DubbingParagraph[] = paragraphs.map((p) =>
      toProcessIds.has(p.id) ? { ...p, status: 'pending', error: undefined } : p
    );
    setParagraphs(workingParas);

    try {
      const submitRes = await fetch('/api/dubbing-job', {
        method: 'POST',
        headers: buildApiHeaders(),
        body: JSON.stringify({
          paragraphs: toProcess.map((p) => ({
            id: p.id,
            text: p.text,
            voiceId: p.voiceId,
            style: p.style || defaultStyle,
            speaker: p.speaker,
          })),
          targetLanguage: targetLanguage === '__original__' ? 'zh-TW' : targetLanguage,
          modelPreference,
        }),
      });

      const submitData = await submitRes.json().catch(() => ({}));
      if (!submitRes.ok || !submitData.jobId) {
        throw new Error(submitData.error || '無法啟動配音排程');
      }

      const jobId: string = submitData.jobId;
      setActiveJobId(jobId);
      setJobStage(submitData.stage || '配音排程進行中...');

      let cursor = 0;
      while (!cancelPollRef.current) {
        await new Promise((r) => setTimeout(r, 1500));
        if (cancelPollRef.current) break;

        const pollRes = await fetch(`/api/dubbing-job/${encodeURIComponent(jobId)}?since=${cursor}`, {
          method: 'GET',
          cache: 'no-store',
        });
        const pollData = await pollRes.json().catch(() => ({}));
        if (!pollRes.ok) {
          throw new Error(pollData.error || '查詢配音進度失敗');
        }

        if (pollData.stage) setJobStage(pollData.stage);
        if (typeof pollData.cooldownSec === 'number') setJobCooldownSec(pollData.cooldownSec);
        if (pollData.currentModel) setJobModel(pollData.currentModel);

        // Save newly completed WAV outputs immediately into IndexedDB
        const newOutputs: Array<{
          id: string;
          audioBase64: string;
          durationSec: number;
          modelUsed: string;
          error?: string;
        }> = Array.isArray(pollData.newOutputs) ? pollData.newOutputs : [];

        if (newOutputs.length > 0) {
          cursor = pollData.nextCursor ?? cursor + newOutputs.length;
          for (const out of newOutputs) {
            if (out.audioBase64) {
              const wavBlob = pcmBase64ToWavBlob(out.audioBase64, 24000, 1);
              const audioKey = `dub_${project.id}_${out.id}`;
              await saveAudioBlob(audioKey, wavBlob);
              workingParas = workingParas.map((p) =>
                p.id === out.id
                  ? {
                      ...p,
                      status: 'done',
                      error: undefined,
                      audioDuration: out.durationSec,
                      modelUsed: out.modelUsed,
                      audioKey,
                    }
                  : p
              );
            } else {
              workingParas = workingParas.map((p) =>
                p.id === out.id ? { ...p, status: 'error', error: out.error || '合成失敗' } : p
              );
            }
          }
          setParagraphs(workingParas);
          persistDubbingState(workingParas);
        }

        // Highlight currently generating paragraph
        if (pollData.currentParagraphId && pollData.status === 'processing') {
          setParagraphs((prev) =>
            prev.map((p) =>
              p.id === pollData.currentParagraphId && p.status === 'pending'
                ? { ...p, status: 'generating' }
                : p
            )
          );
        }

        if (pollData.status === 'completed' || pollData.status === 'cancelled') {
          break;
        }
        if (pollData.status === 'failed') {
          throw new Error(pollData.error || '配音排程失敗');
        }
      }
    } catch (err: any) {
      setDubbingError(err?.message || '配音排程發生錯誤');
    } finally {
      setIsGeneratingBatch(false);
      setActiveJobId(null);
      setJobCooldownSec(0);
    }
  };

  const handleCancelBatch = async () => {
    cancelPollRef.current = true;
    if (activeJobId) {
      await fetch(`/api/dubbing-job/${encodeURIComponent(activeJobId)}/cancel`, {
        method: 'POST',
      }).catch(() => {});
    }
    setIsGeneratingBatch(false);
    setJobStage('已中止配音排程（已完成的語段均已自動保存）');
  };

  // Assemble full timeline track in browser Web Audio OfflineAudioContext
  const handleMixFullTrack = async () => {
    const doneParas = paragraphs.filter((p) => p.status === 'done' && p.audioKey);
    if (doneParas.length === 0) {
      setDubbingError('請先生成至少一個配音語段，再合成完整音軌。');
      return;
    }

    setIsMixing(true);
    setDubbingError(null);

    try {
      const blobMap = new Map<string, Blob>();
      for (const p of doneParas) {
        if (!p.audioKey) continue;
        const b = await getAudioBlob(p.audioKey);
        if (b) blobMap.set(p.id, b);
      }

      const effectiveSettings: DubbingMixerSettings = {
        ...mixerSettings,
        mode: !audioBlob ? 'pure' : mixerSettings.mode,
      };

      const { blob, durationSec } = await mixDubbingTimelineToWav({
        paragraphs,
        paragraphBlobs: blobMap,
        originalAudioBlob: audioBlob,
        totalDurationSec: project.duration || paragraphs[paragraphs.length - 1]?.end || 60,
        settings: effectiveSettings,
      });

      const storeKey =
        effectiveSettings.mode === 'pure'
          ? `dub_pure_${project.id}`
          : `dub_mix_${project.id}`;
      await saveAudioBlob(storeKey, blob);

      if (mixedAudioUrl) URL.revokeObjectURL(mixedAudioUrl);
      setMixedAudioUrl(URL.createObjectURL(blob));
      setMixedAudioDuration(durationSec);
      setMixedAudioModeLabel(
        effectiveSettings.mode === 'pure'
          ? '純中文配音（24kHz WAV）'
          : `原聲壓低混音（原聲 ${Math.round(effectiveSettings.originalVolume * 100)}%）`
      );

      persistDubbingState(paragraphs, {
        mixer: effectiveSettings,
        ...(effectiveSettings.mode === 'pure'
          ? { pureAudioKey: storeKey }
          : { mixedAudioKey: storeKey }),
      });
    } catch (err: any) {
      setDubbingError(err?.message || '瀏覽器音軌混音失敗');
    } finally {
      setIsMixing(false);
    }
  };

  const handleDownloadMixedWav = async () => {
    const key =
      mixerSettings.mode === 'pure'
        ? project.dubbing?.pureAudioKey || `dub_pure_${project.id}`
        : project.dubbing?.mixedAudioKey || `dub_mix_${project.id}`;
    const blob = await getAudioBlob(key);
    if (!blob) {
      setDubbingError('請先點擊「合成完整音軌」再下載 WAV 檔案。');
      return;
    }
    const safeName = (project.title || 'dubbing').replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]/g, '_');
    const suffix = mixerSettings.mode === 'pure' ? 'dub_pure_zh.wav' : 'dub_mixed_zh.wav';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeName}_${suffix}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // Build SRT text for MP4 soft-subtitle embedding based on user choice
  const buildSrtForMp4Export = (): { srt: string | null; title: string; langCode: string } => {
    if (mp4SubtitleMode === 'none') {
      return { srt: null, title: '', langCode: 'zh-TW' };
    }
    const chosenLang =
      targetLanguage !== '__original__' && project.translations?.[targetLanguage]
        ? targetLanguage
        : project.translations?.['zh-TW']
        ? 'zh-TW'
        : availableTranslations[0] || '';

    const translation = chosenLang ? project.translations?.[chosenLang] : undefined;
    const langObj = SUPPORTED_LANGUAGES.find((l) => l.code === chosenLang);
    const langLabel = langObj?.name || (chosenLang === 'zh-TW' ? '繁體中文' : chosenLang || '字幕');

    if (mp4SubtitleMode === 'original' || !translation) {
      return {
        srt: generateSrtContent(project.segments),
        title: '原始字幕',
        langCode: project.sourceLanguage || 'zh-TW',
      };
    }

    const transMap = new Map<number, string>();
    for (const seg of translation.segments || []) {
      transMap.set(seg.id, seg.text);
    }
    const mergedSegments = project.segments.map((seg) => ({
      ...seg,
      translatedText: transMap.get(seg.id) || seg.text,
    }));

    if (mp4SubtitleMode === 'bilingual') {
      return {
        srt: generateSrtContent(mergedSegments, {
          bilingual: true,
          bilingualOrder: 'translatedFirst',
        }),
        title: `${langLabel}＋原文雙語`,
        langCode: chosenLang || 'zh-TW',
      };
    }

    return {
      srt: generateSrtContent(mergedSegments, { useTranslated: true }),
      title: langLabel,
      langCode: chosenLang || 'zh-TW',
    };
  };

  // One-click browser-side lossless MP4 remux (video copy + AAC dubbing audio + optional soft subtitles)
  const handleExportDubbedMp4 = async () => {
    if (isMuxingMp4) return;
    if (!sourceVideoBlob) {
      setMp4Error('請先選擇要合入配音的原影片檔案（.mp4 / .mov / .mkv / .webm）。');
      return;
    }

    const doneParas = paragraphs.filter((p) => p.status === 'done' && p.audioKey);
    if (doneParas.length === 0) {
      setMp4Error('請先生成至少一個中文配音語段，再執行原影片合體匯出。');
      return;
    }

    setIsMuxingMp4(true);
    setMp4Error(null);
    setMp4ProgressPct(2);
    setMp4Stage('準備中文配音完整音軌...');

    try {
      // 1. Obtain existing mixed/pure WAV or mix automatically on the fly
      const effectiveSettings: DubbingMixerSettings = {
        ...mixerSettings,
        mode: !audioBlob ? 'pure' : mixerSettings.mode,
      };
      const storeKey =
        effectiveSettings.mode === 'pure'
          ? project.dubbing?.pureAudioKey || `dub_pure_${project.id}`
          : project.dubbing?.mixedAudioKey || `dub_mix_${project.id}`;

      let wavBlob = await getAudioBlob(storeKey);
      if (!wavBlob) {
        setMp4Stage('尚未建立完整配音音軌，正在自動進行時間軸混音...');
        const blobMap = new Map<string, Blob>();
        for (const p of doneParas) {
          if (!p.audioKey) continue;
          const b = await getAudioBlob(p.audioKey);
          if (b) blobMap.set(p.id, b);
        }
        const mixed = await mixDubbingTimelineToWav({
          paragraphs,
          paragraphBlobs: blobMap,
          originalAudioBlob: audioBlob,
          totalDurationSec: project.duration || paragraphs[paragraphs.length - 1]?.end || 60,
          settings: effectiveSettings,
        });
        wavBlob = mixed.blob;
        await saveAudioBlob(storeKey, wavBlob);
        if (mixedAudioUrl) URL.revokeObjectURL(mixedAudioUrl);
        setMixedAudioUrl(URL.createObjectURL(wavBlob));
        setMixedAudioDuration(mixed.durationSec);
        setMixedAudioModeLabel(
          effectiveSettings.mode === 'pure'
            ? '純中文配音（24kHz WAV）'
            : `原聲壓低混音（原聲 ${Math.round(effectiveSettings.originalVolume * 100)}%）`
        );
        persistDubbingState(paragraphs, {
          mixer: effectiveSettings,
          ...(effectiveSettings.mode === 'pure'
            ? { pureAudioKey: storeKey }
            : { mixedAudioKey: storeKey }),
        });
      }

      // 2. Build optional UTF-8 SRT soft subtitle track
      const subPayload = buildSrtForMp4Export();

      // 3. Run single-threaded browser FFmpeg lossless remux
      const result = await muxDubbingIntoMp4({
        videoBlob: sourceVideoBlob,
        videoFileName: sourceVideoName || project.fileName || 'video.mp4',
        dubbingWavBlob: wavBlob,
        dubbingLanguage: targetLanguage === '__original__' ? (project.sourceLanguage || 'zh-TW') : targetLanguage,
        srtContent: subPayload.srt,
        subtitleTitle: subPayload.title,
        subtitleLangCode: subPayload.langCode,
        keepOriginalAudioTrack,
        onProgress: (pct, stage) => {
          setMp4ProgressPct(pct);
          setMp4Stage(stage);
        },
      });

      if (exportedMp4Url) URL.revokeObjectURL(exportedMp4Url);
      if (exportedVttUrl) URL.revokeObjectURL(exportedVttUrl);
      const url = URL.createObjectURL(result.blob);
      let nextVttUrl: string | null = null;
      if (result.hasEmbeddedSubtitle && subPayload.srt) {
        const vttBody =
          'WEBVTT\n\n' +
          subPayload.srt
            .replace(/^\uFEFF/, '')
            .replace(/\r\n/g, '\n')
            .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
        nextVttUrl = URL.createObjectURL(new Blob([vttBody], { type: 'text/vtt;charset=utf-8' }));
      }
      const safeName = (project.title || 'dubbed_video').replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]/g, '_');
      const outFileName = `${safeName}_zh_dub${result.hasEmbeddedSubtitle ? '_sub' : ''}.mp4`;

      setExportedMp4Url(url);
      setExportedVttUrl(nextVttUrl);
      setExportedMp4Info({
        sizeBytes: result.sizeBytes,
        lossless: result.videoCopiedLosslessly,
        hasSub: result.hasEmbeddedSubtitle,
        tracks: result.audioTrackCount,
        fileName: outFileName,
      });

      // Trigger immediate download
      const a = document.createElement('a');
      a.href = url;
      a.download = outFileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch (err: any) {
      setMp4Error(err?.message || '瀏覽器 MP4 封裝失敗，請確認原影片檔案正常後重試。');
    } finally {
      setIsMuxingMp4(false);
    }
  };

  const handleTriggerMp4Redownload = () => {
    if (!exportedMp4Url || !exportedMp4Info) return;
    const a = document.createElement('a');
    a.href = exportedMp4Url;
    a.download = exportedMp4Info.fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  // Microphone recording for custom voice source / consent sample
  const startVoiceMicRecording = async (slot: 'source' | 'consent') => {
    try {
      setVoiceError(null);
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recorderChunksRef.current = [];
      const mr = new MediaRecorder(stream);
      mediaRecorderRef.current = mr;

      mr.ondataavailable = (e) => {
        if (e.data.size > 0) recorderChunksRef.current.push(e.data);
      };
      mr.onstop = () => {
        const blob = new Blob(recorderChunksRef.current, { type: 'audio/webm' });
        if (slot === 'source') {
          setSourceVoiceFile(blob);
          setSourceVoiceLabel(`麥克風錄製樣本 (${recordingSec}s)`);
        } else {
          setConsentVoiceFile(blob);
          setConsentVoiceLabel(`麥克風錄製授權同意 (${recordingSec}s)`);
        }
        stream.getTracks().forEach((t) => t.stop());
      };

      mr.start(250);
      setRecordingSlot(slot);
      setRecordingSec(0);
      recorderTimerRef.current = window.setInterval(() => {
        setRecordingSec((s) => s + 1);
      }, 1000);
    } catch {
      setVoiceError('無法開啟麥克風，請確認瀏覽器權限設定。');
    }
  };

  const stopVoiceMicRecording = () => {
    if (mediaRecorderRef.current && recordingSlot) {
      mediaRecorderRef.current.stop();
      setRecordingSlot(null);
      if (recorderTimerRef.current) clearInterval(recorderTimerRef.current);
    }
  };

  // Submit custom Voice Replication request
  const handleCreateCustomVoice = async () => {
    if (!newVoiceName.trim()) {
      setVoiceError('請輸入自訂聲音名稱。');
      return;
    }
    if (!sourceVoiceFile || !consentVoiceFile) {
      setVoiceError('請同時提供「10～30 秒人聲樣本」與「本人授權同意錄音」。');
      return;
    }

    setIsCreatingVoice(true);
    setVoiceError(null);
    setVoiceSuccess(null);

    try {
      const sourceWav = await audioBlobTo24kMonoWavBase64(sourceVoiceFile);
      const consentWav = await audioBlobTo24kMonoWavBase64(consentVoiceFile);

      if (sourceWav.durationSec < 5) {
        throw new Error(`人聲樣本長度僅 ${sourceWav.durationSec.toFixed(1)} 秒，建議提供 10～30 秒清晰人聲以確保複製效果。`);
      }

      const res = await fetch('/api/voices/replicate', {
        method: 'POST',
        headers: buildApiHeaders(),
        body: JSON.stringify({
          displayName: newVoiceName.trim(),
          sourceAudioBase64: sourceWav.base64,
          sourceMimeType: 'audio/wav',
          consentAudioBase64: consentWav.base64,
          consentMimeType: 'audio/wav',
          store: newVoiceStore,
          languageCode: newVoiceLang,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.voice) {
        throw new Error(data.error || '建立自訂聲音失敗');
      }

      saveCustomVoiceToStorage(data.voice);
      await loadVoices();
      setVoiceSuccess(
        `已成功建立自訂聲音「${data.voice.displayName}」（${data.voice.stored ? '雲端保存 1 年' : '隱私金鑰 7 天'}），現在可直接於講者對映選單套用！`
      );
      setNewVoiceName('');
      setSourceVoiceFile(null);
      setSourceVoiceLabel('');
      setConsentVoiceFile(null);
      setConsentVoiceLabel('');
    } catch (err: any) {
      setVoiceError(err?.message || '建立自訂聲音失敗');
    } finally {
      setIsCreatingVoice(false);
    }
  };

  const handleDeleteCustomVoice = async (voice: VoiceAsset) => {
    setVoiceError(null);
    try {
      if (voice.stored && voice.id.startsWith('voice_')) {
        const res = await fetch(`/api/voices/${encodeURIComponent(voice.id)}`, {
          method: 'DELETE',
          headers: buildApiHeaders(),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || '刪除雲端聲音失敗');
        }
      }
      removeCustomVoiceFromStorage(voice.id);
      await loadVoices();
    } catch (err: any) {
      setVoiceError(err?.message || '刪除失敗');
    }
  };

  const completedCount = paragraphs.filter((p) => p.status === 'done' && p.audioKey).length;
  const failedCount = paragraphs.filter((p) => p.status === 'error').length;
  const customVoicesList = voices.filter((v) => v.type !== 'prebuilt');

  const filteredVoices = useMemo(() => {
    const q = voiceSearch.trim().toLowerCase();
    return voices.filter((v) => {
      if (voiceTypeFilter === 'prebuilt' && v.type !== 'prebuilt') return false;
      if (voiceTypeFilter === 'replicated' && v.type === 'prebuilt') return false;
      if (!q) return true;
      return (
        v.displayName.toLowerCase().includes(q) ||
        v.id.toLowerCase().includes(q) ||
        String(v.description || '').toLowerCase().includes(q) ||
        String(v.gender || '').toLowerCase().includes(q)
      );
    });
  }, [voices, voiceSearch, voiceTypeFilter]);

  const origVolumeDb =
    mixerSettings.originalVolume <= 0.001
      ? '-∞ dB'
      : `${(20 * Math.log10(mixerSettings.originalVolume)).toFixed(1)} dB`;

  const hasZhTranslation = Boolean(project.translations?.['zh-TW']);

  return (
    <div className="space-y-6">
      {/* Top Studio Header & Configuration */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-5 border-b border-slate-800">
          <div>
            <h2 className="text-lg font-bold text-white flex items-center space-x-2">
              <Headphones className="w-5 h-5 text-indigo-400" />
              <span>AI 中文配音工作室</span>
            </h2>
            <p className="text-xs text-slate-400 mt-1 font-mono tabular-nums">
              {paragraphs.length} 個自然語段 · 已完成 {completedCount}/{paragraphs.length} 段 · 24kHz WAV 時間軸對齊
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              id="btn-open-voice-library"
              onClick={() => setShowVoiceDrawer(true)}
              className="flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-slate-200 whitespace-nowrap transition-colors"
            >
              <Mic className="w-3.5 h-3.5 text-cyan-400" />
              <span>我的聲音資產庫 ({customVoicesList.length})</span>
            </button>

            <button
              type="button"
              onClick={() => handleRebuildParagraphs()}
              disabled={isGeneratingBatch}
              className="flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-slate-300 whitespace-nowrap transition-colors disabled:opacity-50"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>依停頓重組語段</span>
            </button>

            {isGeneratingBatch ? (
              <button
                type="button"
                onClick={handleCancelBatch}
                className="flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold whitespace-nowrap transition-colors"
              >
                <Square className="w-3.5 h-3.5" />
                <span>中止配音排程</span>
              </button>
            ) : (
              <button
                type="button"
                id="btn-start-batch-dubbing"
                onClick={handleStartBatchDubbing}
                disabled={paragraphs.length === 0}
                className="flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold whitespace-nowrap transition-colors disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>
                  {completedCount > 0 && completedCount < paragraphs.length
                    ? `續傳剩餘 ${paragraphs.length - completedCount} 段`
                    : completedCount === paragraphs.length && paragraphs.length > 0
                    ? '全部重新生成中文配音'
                    : '開始生成中文配音'}
                </span>
              </button>
            )}
          </div>
        </div>

        {/* Translation pre-check notice if no zh-TW translation yet */}
        {!hasZhTranslation && (project.sourceLanguage || '').toLowerCase() !== 'zh-tw' && (
          <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start space-x-2.5 text-xs text-slate-300">
              <Languages className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-white">尚未偵測到繁體中文翻譯字幕</p>
                <p className="text-slate-400 mt-0.5">
                  建議先至「多語言翻譯字幕」產出繁體中文譯文，再回來一鍵合成中文配音；或直接對現有逐字稿進行語音合成。
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onGoToTranslation}
              className="px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium whitespace-nowrap transition-colors shrink-0"
            >
              前往翻譯分頁
            </button>
          </div>
        )}

        {/* Core Dubbing Parameters */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-300">配音文字來源語言</label>
            <select
              value={targetLanguage}
              onChange={(e) => {
                const nextLang = e.target.value;
                setTargetLanguage(nextLang);
                handleRebuildParagraphs(nextLang);
              }}
              className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-indigo-500"
            >
              {availableTranslations.map((code) => {
                const langObj = SUPPORTED_LANGUAGES.find((l) => l.code === code);
                return (
                  <option key={code} value={code}>
                    已翻譯：{langObj ? `${langObj.name} (${code})` : code}
                  </option>
                );
              })}
              <option value="__original__">
                原始逐字稿 ({project.sourceLanguage || 'auto'})
              </option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-300">Gemini TTS 合成引擎</label>
            <select
              value={modelPreference}
              onChange={(e) => setModelPreference(e.target.value as DubbingProjectState['modelPreference'])}
              className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-indigo-500"
            >
              <option value="auto">智慧選擇（預設聲線用 Flash Lite、複製聲線用 Flash TTS）</option>
              <option value="gemini-3.8-flash-lite-tts">Gemini 3.8 Flash Lite TTS（高速低延遲）</option>
              <option value="gemini-3.8-flash-tts">Gemini 3.8 Flash TTS（細膩表現／多講者）</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-300">語氣風格指示（可自訂）</label>
            <div className="flex items-center space-x-1.5">
              <select
                value={STYLE_PRESETS.some((p) => p.value === defaultStyle) ? defaultStyle : '__custom__'}
                onChange={(e) => {
                  if (e.target.value !== '__custom__') setDefaultStyle(e.target.value);
                }}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-indigo-500"
              >
                {STYLE_PRESETS.map((p) => (
                  <option key={p.label} value={p.value}>
                    {p.label}
                  </option>
                ))}
                <option value="__custom__">自訂語氣指示</option>
              </select>
            </div>
          </div>
        </div>

        {/* Multi-Speaker Voice Mapping */}
        <div className="pt-4 border-t border-slate-800 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2">
              <Users className="w-4 h-4 text-indigo-400" />
              <span className="text-xs font-semibold text-white">
                多講者聲線指派（偵測到 {uniqueSpeakers.length} 位講者）
              </span>
            </div>
            {isLoadingVoices && (
              <span className="text-xs text-slate-400 flex items-center space-x-1">
                <Loader2 className="w-3 h-3 animate-spin" />
                <span>載入聲線庫...</span>
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {uniqueSpeakers.map((spk) => {
              const assigned = speakerVoiceMap[spk] || speakerVoiceMap.default || 'Kore';
              return (
                <div
                  key={spk}
                  className="flex items-center justify-between gap-2 p-3 rounded-xl bg-slate-950 border border-slate-800"
                >
                  <span className="text-xs font-medium text-slate-200 truncate max-w-[120px]" title={spk}>
                    {spk}
                  </span>
                  <div className="flex items-center space-x-2 flex-1 justify-end">
                    <select
                      value={assigned}
                      onChange={(e) => handleAssignSpeakerVoice(spk, e.target.value)}
                      className="max-w-[200px] bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                    >
                      {customVoicesList.length > 0 && (
                        <optgroup label="我的自訂複製聲音">
                          {customVoicesList.map((v) => (
                            <option key={v.id} value={v.id}>
                              ★ {v.displayName} ({v.stored ? '雲端' : '7天金鑰'})
                            </option>
                          ))}
                        </optgroup>
                      )}
                      <optgroup label="Gemini 內建預設聲線">
                        {voices
                          .filter((v) => v.type === 'prebuilt')
                          .map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.displayName}
                              {v.gender ? ` · ${v.gender}` : ''}
                            </option>
                          ))}
                      </optgroup>
                    </select>

                    <button
                      type="button"
                      disabled={Boolean(auditioningVoiceId)}
                      onClick={() => handleAuditionVoice(assigned)}
                      className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 flex items-center space-x-1 whitespace-nowrap transition-colors"
                      title="試聽此聲線"
                    >
                      {auditioningVoiceId === assigned ? (
                        <Loader2 className="w-3 h-3 animate-spin text-indigo-400" />
                      ) : (
                        <Volume2 className="w-3 h-3 text-cyan-400" />
                      )}
                      <span>試聽</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Live Async Pacing Progress */}
        {(isGeneratingBatch || jobStage) && (
          <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-2.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <div className="flex items-center space-x-2 text-slate-200">
                {isGeneratingBatch ? (
                  <Loader2 className="w-4 h-4 text-indigo-400 animate-spin shrink-0" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                )}
                <span>{jobStage}</span>
              </div>
              <span className="font-mono tabular-nums text-slate-400 whitespace-nowrap">
                {completedCount}/{paragraphs.length} 段
                {jobModel ? ` · ${jobModel}` : ''}
                {jobCooldownSec > 0 ? ` · 冷卻 ${jobCooldownSec}s` : ''}
              </span>
            </div>
            <div className="w-full bg-slate-900 rounded-full h-2 overflow-hidden">
              <div
                className="h-full bg-indigo-500 transition-all duration-300"
                style={{
                  width: `${paragraphs.length > 0 ? Math.round((completedCount / paragraphs.length) * 100) : 0}%`,
                }}
              />
            </div>
          </div>
        )}

        {dubbingError && (
          <div className="p-3.5 rounded-xl bg-rose-950/40 border border-rose-500/40 text-xs text-rose-200 flex items-start space-x-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <div className="space-y-1.5">
              <p>{dubbingError}</p>
              {(dubbingError.includes('402') ||
                dubbingError.includes('預付額度') ||
                dubbingError.toLowerCase().includes('prepayment')) && (
                <div className="flex flex-wrap items-center gap-3 pt-0.5">
                  <a
                    href="https://aistudio.google.com/billing"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/40 text-rose-100 font-medium transition-colors"
                  >
                    前往 AI Studio 計費與儲值管理
                  </a>
                  <span className="text-rose-300/80">
                    或點擊右上角「設定 API Key」改用其他具額度之金鑰
                  </span>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Timeline Mixer & WAV Export */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-800">
          <div>
            <h3 className="text-sm font-bold text-white flex items-center space-x-2">
              <Sliders className="w-4 h-4 text-cyan-400" />
              <span>瀏覽器時間軸混音器與完整 WAV 匯出</span>
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              透過 Web Audio OfflineAudioContext 將所有配音段落依原字幕時間軸精準排程，無須上傳伺服器即可即時重混。
            </p>
          </div>

          <div className="flex items-center space-x-2 shrink-0">
            <button
              type="button"
              id="btn-mix-full-dubbing"
              disabled={isMixing || completedCount === 0}
              onClick={handleMixFullTrack}
              className="flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold whitespace-nowrap transition-colors disabled:opacity-50"
            >
              {isMixing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
              <span>{isMixing ? '正在混音合成中...' : '合成完整音軌'}</span>
            </button>

            {mixedAudioUrl && (
              <button
                type="button"
                id="btn-download-dubbing-wav"
                onClick={handleDownloadMixedWav}
                className="flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium whitespace-nowrap transition-colors"
              >
                <Download className="w-3.5 h-3.5 text-emerald-400" />
                <span>下載 WAV</span>
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="space-y-2">
            <label className="text-xs font-medium text-slate-300">輸出音軌模式</label>
            <div className="flex p-1 bg-slate-950 border border-slate-800 rounded-lg">
              <button
                type="button"
                disabled={!audioBlob}
                onClick={() => setMixerSettings((s) => ({ ...s, mode: 'mixed' }))}
                className={`flex-1 py-1.5 px-2 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                  mixerSettings.mode === 'mixed' && audioBlob
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:text-slate-200 disabled:opacity-40'
                }`}
              >
                原聲壓低混音
              </button>
              <button
                type="button"
                onClick={() => setMixerSettings((s) => ({ ...s, mode: 'pure' }))}
                className={`flex-1 py-1.5 px-2 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                  mixerSettings.mode === 'pure' || !audioBlob
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                純中文配音
              </button>
            </div>
            {!audioBlob && (
              <p className="text-[11px] text-slate-500">
                此專案無本機原始音檔（例如 GCS 雲端直連），將輸出純中文配音音軌。
              </p>
            )}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-300 font-medium">原聲背景音量</span>
              <span className="font-mono tabular-nums text-cyan-300">
                {Math.round(mixerSettings.originalVolume * 100)}% ({origVolumeDb})
              </span>
            </div>
            <input
              type="range"
              min="0"
              max="0.4"
              step="0.01"
              disabled={mixerSettings.mode === 'pure' || !audioBlob}
              value={mixerSettings.originalVolume}
              onChange={(e) =>
                setMixerSettings((s) => ({ ...s, originalVolume: parseFloat(e.target.value) }))
              }
              className="w-full accent-indigo-500 cursor-pointer disabled:opacity-40"
            />
            <p className="text-[11px] text-slate-500">預設 12.5%（-18 dB），保留現場氛圍不干擾中文人聲</p>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-300 font-medium">防重疊自動語速上限</span>
              <span className="font-mono tabular-nums text-indigo-300">
                {mixerSettings.maxSpeedUp.toFixed(2)}x
              </span>
            </div>
            <input
              type="range"
              min="1.0"
              max="1.25"
              step="0.05"
              value={mixerSettings.maxSpeedUp}
              onChange={(e) =>
                setMixerSettings((s) => ({ ...s, maxSpeedUp: parseFloat(e.target.value) }))
              }
              className="w-full accent-indigo-500 cursor-pointer"
            />
            <p className="text-[11px] text-slate-500">當中文略長於原區間時微幅加速，避免前後段重疊</p>
          </div>
        </div>

        {mixedAudioUrl && (
          <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="text-xs space-y-0.5">
              <p className="font-semibold text-emerald-300">完整配音音軌已合成就緒</p>
              <p className="text-slate-400 font-mono tabular-nums">
                {mixedAudioModeLabel}
                {mixedAudioDuration > 0 ? ` · 總長 ${formatAudioTime(mixedAudioDuration)}` : ''}
              </p>
            </div>
            <audio controls src={mixedAudioUrl} className="h-10 w-full sm:max-w-md" />
          </div>
        )}
      </div>

      {/* Browser-Side Lossless MP4 Video Muxer + Soft Subtitles */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-800">
          <div>
            <h3 className="text-sm font-bold text-white flex items-center space-x-2">
              <Film className="w-4 h-4 text-indigo-400" />
              <span>一鍵合入原影片匯出 MP4（無損原畫質＋內嵌繁中軟字幕）</span>
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              全程於瀏覽器本機封裝（免上傳影片、零伺服器負擔）：視訊軌無損複製不重編碼、中文配音轉 AAC 192k，並內嵌標準 MP4 軟字幕軌。
            </p>
          </div>

          <div className="flex items-center space-x-2 shrink-0">
            <input
              ref={videoFileInputRef}
              type="file"
              accept="video/mp4,video/quicktime,video/webm,video/x-matroska,.mp4,.mov,.m4v,.mkv,.webm"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  setSourceVideoBlob(file);
                  setSourceVideoName(file.name);
                  setSourceVideoAutoLoaded(false);
                  setMp4Error(null);
                }
                e.target.value = '';
              }}
            />

            <button
              type="button"
              id="btn-select-source-video"
              disabled={isMuxingMp4}
              onClick={() => videoFileInputRef.current?.click()}
              className="flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium whitespace-nowrap transition-colors disabled:opacity-50"
            >
              <Upload className="w-3.5 h-3.5 text-cyan-400" />
              <span>{sourceVideoBlob ? '更換原影片' : '選擇原影片'}</span>
            </button>

            <button
              type="button"
              id="btn-export-dubbed-mp4"
              disabled={isMuxingMp4 || !sourceVideoBlob || completedCount === 0}
              onClick={handleExportDubbedMp4}
              className="flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold whitespace-nowrap transition-colors disabled:opacity-50"
            >
              {isMuxingMp4 ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Film className="w-3.5 h-3.5" />
              )}
              <span>{isMuxingMp4 ? '正在無損封裝 MP4...' : '合入原影片並匯出 MP4'}</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {/* Source Video Status */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-300">原影片來源</label>
            <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 text-xs">
              {sourceVideoBlob ? (
                <div className="space-y-1">
                  <p className="text-emerald-300 font-medium truncate" title={sourceVideoName}>
                    {sourceVideoName || '已載入原影片'}
                  </p>
                  <p className="text-[11px] text-slate-400 font-mono tabular-nums">
                    {(sourceVideoBlob.size / (1024 * 1024)).toFixed(1)} MB
                    {sourceVideoAutoLoaded ? ' · 已自動載入上傳影片' : ' · 已選取本機檔案'}
                  </p>
                </div>
              ) : (
                <p className="text-slate-400 leading-relaxed">
                  尚未關聯影片檔。請點擊右上「選擇原影片」挑選原本的 MP4／MOV 影片（建議 ≤ 400 MB）。
                </p>
              )}
            </div>
          </div>

          {/* Soft Subtitle Track Option */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-300 flex items-center space-x-1.5">
              <Subtitles className="w-3.5 h-3.5 text-cyan-400" />
              <span>內嵌軟字幕軌（MP4 mov_text）</span>
            </label>
            <select
              value={mp4SubtitleMode}
              disabled={isMuxingMp4}
              onChange={(e) =>
                setMp4SubtitleMode(e.target.value as 'translated' | 'bilingual' | 'original' | 'none')
              }
              className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-indigo-500 disabled:opacity-50"
            >
              {availableTranslations.length > 0 && (
                <option value="translated">繁體中文／翻譯字幕（軟字幕，播放器可開關）</option>
              )}
              {availableTranslations.length > 0 && (
                <option value="bilingual">繁中＋原文雙語軟字幕</option>
              )}
              <option value="original">原始逐字稿軟字幕</option>
              <option value="none">不內嵌字幕（僅無損替換中文音軌）</option>
            </select>
            <p className="text-[11px] text-slate-500">
              免重編碼畫面，支援 QuickTime、VLC、IINA、PotPlayer 與剪輯軟體直接讀取。
            </p>
          </div>

          {/* Dual Audio Track Option */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-300">多聲道音軌選項</label>
            <label className="flex items-start space-x-2.5 p-3 rounded-xl bg-slate-950 border border-slate-800 cursor-pointer">
              <input
                type="checkbox"
                checked={keepOriginalAudioTrack}
                disabled={isMuxingMp4}
                onChange={(e) => setKeepOriginalAudioTrack(e.target.checked)}
                className="mt-0.5 rounded border-slate-600 bg-slate-900 accent-indigo-500"
              />
              <div className="text-xs">
                <p className="text-slate-200 font-medium">保留原影片音軌為第二聲道</p>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  預設播放中文配音，播放時可自由切換回原聲雙語對照
                </p>
              </div>
            </label>
          </div>
        </div>

        {/* Live Browser Muxing Progress */}
        {(isMuxingMp4 || mp4Stage) && !mp4Error && (
          <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-2">
            <div className="flex items-center justify-between text-xs gap-2">
              <div className="flex items-center space-x-2 text-slate-200">
                {isMuxingMp4 ? (
                  <Loader2 className="w-4 h-4 text-indigo-400 animate-spin shrink-0" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                )}
                <span>{mp4Stage}</span>
              </div>
              <span className="font-mono tabular-nums text-slate-400">{mp4ProgressPct}%</span>
            </div>
            <div className="w-full bg-slate-900 rounded-full h-2 overflow-hidden">
              <div
                className="h-full bg-indigo-500 transition-all duration-300"
                style={{ width: `${mp4ProgressPct}%` }}
              />
            </div>
          </div>
        )}

        {mp4Error && (
          <div className="p-3.5 rounded-xl bg-rose-950/40 border border-rose-500/40 text-xs text-rose-200 flex items-start space-x-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{mp4Error}</span>
          </div>
        )}

        {/* Exported MP4 Preview & Download */}
        {exportedMp4Url && exportedMp4Info && (
          <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs space-y-0.5">
                <p className="font-semibold text-emerald-300">
                  中文配音 MP4 已封裝完成：{exportedMp4Info.fileName}
                </p>
                <p className="text-slate-400 font-mono tabular-nums">
                  {(exportedMp4Info.sizeBytes / (1024 * 1024)).toFixed(2)} MB ·{' '}
                  {exportedMp4Info.lossless ? '原畫質無損複製' : 'H.264 相容封裝'} ·{' '}
                  {exportedMp4Info.tracks === 2 ? '雙語音軌（中文＋原聲）' : '中文配音音軌'}
                  {exportedMp4Info.hasSub ? ' · 已內嵌軟字幕軌' : ''}
                </p>
              </div>
              <button
                type="button"
                id="btn-redownload-dubbed-mp4"
                onClick={handleTriggerMp4Redownload}
                className="flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium whitespace-nowrap transition-colors shrink-0"
              >
                <Download className="w-3.5 h-3.5 text-emerald-400" />
                <span>重新下載 MP4</span>
              </button>
            </div>
            <video
              controls
              src={exportedMp4Url}
              className="w-full max-h-[360px] rounded-xl bg-black border border-slate-800"
            >
              {exportedVttUrl && (
                <track
                  kind="subtitles"
                  src={exportedVttUrl}
                  srcLang="zh-TW"
                  label="繁體中文"
                  default
                />
              )}
            </video>
          </div>
        )}
      </div>

      {/* Natural Paragraph Table */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-800">
          <div>
            <h3 className="text-sm font-bold text-white">自然語段配音清單（可逐段微調與單獨重配）</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              系統已依靜音停頓與講者切換將 {project.segments.length} 條短字幕合併為 {paragraphs.length} 段自然語氣區塊。
              {failedCount > 0 ? `（${failedCount} 段失敗可單獨重試）` : ''}
            </p>
          </div>
        </div>

        <div className="space-y-3 max-h-[620px] overflow-y-auto pr-1">
          {paragraphs.map((para) => {
            const slotSec = Math.max(0.5, para.end - para.start);
            const isPlaying = playingParaId === para.id;
            const isRedubbing = redubbingId === para.id;

            return (
              <div
                key={para.id}
                className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-slate-400 font-mono tabular-nums">
                    <span className="text-slate-300 font-semibold">#{para.index}</span>
                    <span>
                      {para.startTimeStr.slice(0, 8)} → {para.endTimeStr.slice(0, 8)}
                    </span>
                    <span>·</span>
                    <span className="font-sans text-slate-300">{para.speaker}</span>
                    <span>·</span>
                    <span>原區間 {slotSec.toFixed(1)}s</span>
                    {para.audioDuration ? (
                      <>
                        <span>·</span>
                        <span
                          className={
                            para.audioDuration > slotSec * 1.25 ? 'text-amber-300' : 'text-emerald-300'
                          }
                        >
                          配音 {para.audioDuration.toFixed(1)}s
                        </span>
                      </>
                    ) : null}
                  </div>

                  <div className="flex items-center space-x-2">
                    <select
                      value={para.voiceId}
                      disabled={isGeneratingBatch}
                      onChange={(e) => {
                        const vId = e.target.value;
                        const next = paragraphs.map((p) => (p.id === para.id ? { ...p, voiceId: vId } : p));
                        setParagraphs(next);
                        persistDubbingState(next);
                      }}
                      className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-[11px] text-slate-200 max-w-[140px]"
                    >
                      {voices.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.type !== 'prebuilt' ? `★ ${v.displayName}` : v.displayName}
                        </option>
                      ))}
                    </select>

                    {para.status === 'done' && para.audioKey && (
                      <button
                        type="button"
                        onClick={() => handlePlayParagraph(para)}
                        className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 flex items-center space-x-1 whitespace-nowrap"
                      >
                        {isPlaying ? (
                          <Square className="w-3 h-3 text-rose-400" />
                        ) : (
                          <Play className="w-3 h-3 text-emerald-400" />
                        )}
                        <span>{isPlaying ? '停止' : '試聽'}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={isGeneratingBatch || isRedubbing}
                      onClick={() => handleRedubSingle(para)}
                      className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 flex items-center space-x-1 whitespace-nowrap disabled:opacity-50"
                    >
                      {isRedubbing || para.status === 'generating' ? (
                        <Loader2 className="w-3 h-3 animate-spin text-indigo-400" />
                      ) : (
                        <RefreshCw className="w-3 h-3 text-cyan-400" />
                      )}
                      <span>{para.status === 'done' ? '單段重配' : '生成此段'}</span>
                    </button>
                  </div>
                </div>

                <textarea
                  rows={2}
                  value={para.text}
                  onChange={(e) => {
                    const txt = e.target.value;
                    setParagraphs((prev) =>
                      prev.map((p) => (p.id === para.id ? { ...p, text: txt } : p))
                    );
                  }}
                  onBlur={() => persistDubbingState(paragraphs)}
                  className="w-full bg-slate-900 border border-slate-800 focus:border-indigo-500 rounded-lg px-3 py-2 text-xs text-slate-100 leading-relaxed focus:outline-none resize-y"
                />

                {para.error && (
                  <p className="text-[11px] text-rose-400">錯誤：{para.error}</p>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Custom Voice Asset Library & Voice Replication Modal */}
      {showVoiceDrawer && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-3xl max-h-[90vh] overflow-y-auto p-6 space-y-6">
            <div className="flex items-center justify-between pb-4 border-b border-slate-800">
              <div>
                <h3 className="text-base font-bold text-white">聲音資產庫與自訂聲音複製（Voice Replication）</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  瀏覽 Gemini 預設聲線，或上傳／現場錄製您自己的聲音樣本與授權聲明建立專屬配音聲線。
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowVoiceDrawer(false)}
                className="p-2 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Create Custom Replicated Voice Form */}
            <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-4">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold text-white flex items-center space-x-1.5">
                  <Plus className="w-3.5 h-3.5 text-cyan-400" />
                  <span>新增自訂複製聲音（需 Google AI Studio Paid Tier 1 以上金鑰）</span>
                </h4>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">聲音顯示名稱</label>
                  <input
                    type="text"
                    value={newVoiceName}
                    onChange={(e) => setNewVoiceName(e.target.value)}
                    placeholder="例如：我的中文簡報聲線"
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">主要語言</label>
                  <select
                    value={newVoiceLang}
                    onChange={(e) => setNewVoiceLang(e.target.value)}
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                  >
                    <option value="zh-TW">繁體中文 (cmn-CN)</option>
                    <option value="en">英文 (en-US)</option>
                    <option value="ja">日文 (ja-JP)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">保存模式</label>
                  <select
                    value={newVoiceStore ? 'store' : 'stateless'}
                    onChange={(e) => setNewVoiceStore(e.target.value === 'store')}
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                  >
                    <option value="store">雲端保存 (voice_... · 1 年續期)</option>
                    <option value="stateless">隱私無狀態 (voicekey_... · 7 天)</option>
                  </select>
                </div>
              </div>

              {/* Dual Audio Uploads / Recordings */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {/* 1. Source Sample */}
                <div className="p-3 rounded-lg bg-slate-900 border border-slate-800 space-y-2">
                  <div className="text-xs font-semibold text-white">① 人聲樣本（10～30 秒清晰人聲）</div>
                  <p className="text-[11px] text-slate-400">
                    請於安靜環境錄製或上傳 10～30 秒無背景音樂的單人朗讀音檔。
                  </p>
                  <div className="flex items-center gap-2">
                    <label className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 cursor-pointer flex items-center space-x-1 whitespace-nowrap">
                      <Upload className="w-3 h-3" />
                      <span>上傳音檔</span>
                      <input
                        type="file"
                        accept="audio/*"
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) {
                            setSourceVoiceFile(f);
                            setSourceVoiceLabel(f.name);
                          }
                        }}
                      />
                    </label>
                    {recordingSlot === 'source' ? (
                      <button
                        type="button"
                        onClick={stopVoiceMicRecording}
                        className="px-2.5 py-1.5 rounded-lg bg-rose-600 text-white text-xs flex items-center space-x-1 whitespace-nowrap font-mono tabular-nums"
                      >
                        <Square className="w-3 h-3" />
                        <span>停止 ({recordingSec}s)</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={recordingSlot !== null}
                        onClick={() => startVoiceMicRecording('source')}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 flex items-center space-x-1 whitespace-nowrap disabled:opacity-40"
                      >
                        <Mic className="w-3 h-3 text-rose-400" />
                        <span>現場錄音</span>
                      </button>
                    )}
                  </div>
                  {sourceVoiceLabel && (
                    <p className="text-[11px] text-emerald-300 truncate">已載入：{sourceVoiceLabel}</p>
                  )}
                </div>

                {/* 2. Consent Audio */}
                <div className="p-3 rounded-lg bg-slate-900 border border-slate-800 space-y-2">
                  <div className="text-xs font-semibold text-white">② 本人授權同意錄音（必備）</div>
                  <p className="text-[11px] text-cyan-300/90 font-mono leading-relaxed">
                    「{OFFICIAL_CONSENT_SCRIPT}」
                  </p>
                  <div className="flex items-center gap-2">
                    <label className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 cursor-pointer flex items-center space-x-1 whitespace-nowrap">
                      <Upload className="w-3 h-3" />
                      <span>上傳同意檔</span>
                      <input
                        type="file"
                        accept="audio/*"
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) {
                            setConsentVoiceFile(f);
                            setConsentVoiceLabel(f.name);
                          }
                        }}
                      />
                    </label>
                    {recordingSlot === 'consent' ? (
                      <button
                        type="button"
                        onClick={stopVoiceMicRecording}
                        className="px-2.5 py-1.5 rounded-lg bg-rose-600 text-white text-xs flex items-center space-x-1 whitespace-nowrap font-mono tabular-nums"
                      >
                        <Square className="w-3 h-3" />
                        <span>停止 ({recordingSec}s)</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={recordingSlot !== null}
                        onClick={() => startVoiceMicRecording('consent')}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 flex items-center space-x-1 whitespace-nowrap disabled:opacity-40"
                      >
                        <Mic className="w-3 h-3 text-rose-400" />
                        <span>現場錄製聲明</span>
                      </button>
                    )}
                  </div>
                  {consentVoiceLabel && (
                    <p className="text-[11px] text-emerald-300 truncate">已載入：{consentVoiceLabel}</p>
                  )}
                </div>
              </div>

              {voiceError && (
                <p className="text-xs text-rose-300 bg-rose-950/40 border border-rose-500/30 rounded-lg p-2.5">
                  {voiceError}
                </p>
              )}
              {voiceSuccess && (
                <p className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-500/30 rounded-lg p-2.5">
                  {voiceSuccess}
                </p>
              )}

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={isCreatingVoice || !sourceVoiceFile || !consentVoiceFile || !newVoiceName.trim()}
                  onClick={handleCreateCustomVoice}
                  className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold flex items-center space-x-1.5 disabled:opacity-50"
                >
                  {isCreatingVoice ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                  <span>{isCreatingVoice ? '正在建立專屬複製聲音...' : '建立自訂複製聲音'}</span>
                </button>
              </div>
            </div>

            {/* Browse Voices List */}
            <div className="space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="relative flex-1">
                  <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={voiceSearch}
                    onChange={(e) => setVoiceSearch(e.target.value)}
                    placeholder="搜尋聲線名稱、性別或音色描述..."
                    className="w-full bg-slate-950 border border-slate-700 rounded-lg pl-8 pr-3 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div className="flex items-center space-x-1 bg-slate-950 p-1 rounded-lg border border-slate-800 text-xs">
                  {(['all', 'replicated', 'prebuilt'] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setVoiceTypeFilter(t)}
                      className={`px-2.5 py-1 rounded-md whitespace-nowrap ${
                        voiceTypeFilter === t ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {t === 'all' ? '全部' : t === 'replicated' ? '我的自訂' : '內建預設'}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                {filteredVoices.map((v) => (
                  <div
                    key={v.id}
                    className="flex items-center justify-between gap-3 p-3 rounded-xl bg-slate-950 border border-slate-800"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-white truncate">
                        {v.type !== 'prebuilt' ? `★ ${v.displayName}` : v.displayName}
                      </div>
                      <div className="text-[11px] text-slate-400 truncate font-mono tabular-nums">
                        {v.type === 'prebuilt' ? '內建預設' : v.stored ? '雲端保存' : '7天無狀態金鑰'}
                        {v.gender ? ` · ${v.gender}` : ''}
                        {v.description ? ` · ${v.description}` : ''}
                      </div>
                    </div>
                    <div className="flex items-center space-x-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={Boolean(auditioningVoiceId)}
                        onClick={() => handleAuditionVoice(v.id)}
                        className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 flex items-center space-x-1"
                      >
                        {auditioningVoiceId === v.id ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Volume2 className="w-3 h-3 text-cyan-400" />
                        )}
                        <span>試聽</span>
                      </button>
                      {v.type !== 'prebuilt' && (
                        <button
                          type="button"
                          onClick={() => handleDeleteCustomVoice(v)}
                          className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-900/60 text-slate-400 hover:text-rose-300"
                          title="刪除此自訂聲音"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
