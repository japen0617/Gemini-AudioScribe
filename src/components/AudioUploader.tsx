import React, { useState, useRef, useEffect } from 'react';
import {
  Upload,
  Mic,
  Square,
  Sparkles,
  Languages,
  CheckCircle2,
  FileAudio,
  FileVideo,
  Video,
  Radio,
  Clock,
  Scissors,
  Zap,
  Key,
  Loader2,
  Check,
  BookOpen,
  X,
  Users,
  Cloud,
} from 'lucide-react';
import {
  getAudioMetadata,
  formatAudioTime,
  AudioMetadata,
  pcmBase64ToWavBlob,
  isVideoFile,
  isCompressedAudioFile,
} from '../utils/audioUtils';
import { SUPPORTED_LANGUAGES, ApiConfig } from '../types';

interface AudioUploaderProps {
  onStartProcessing: (config: {
    audioFile?: File | Blob;
    gcsUri?: string;
    fileName: string;
    mimeType: string;
    duration: number;
    isOver30Minutes: boolean;
    languageHint: string;
    targetTranslationLang?: string;
    generateSummary: boolean;
    enableDiarization: boolean;
    chunkDurationMinutes?: number;
    customVocabulary?: string[];
  }) => void;
  isProcessing: boolean;
  apiConfig?: ApiConfig;
  onOpenApiSettings?: () => void;
}

export const AudioUploader: React.FC<AudioUploaderProps> = ({
  onStartProcessing,
  isProcessing,
  apiConfig,
  onOpenApiSettings,
}) => {
  const isAgentPlatform = apiConfig?.platform === 'agent_platform';
  const [activeMode, setActiveMode] = useState<'upload' | 'record' | 'sample' | 'gcs'>('upload');

  // GCS URI state (for Agent Platform)
  const [gcsUri, setGcsUri] = useState<string>('');
  const [gcsMimeType, setGcsMimeType] = useState<string>('audio/mp3');
  const [gcsEstimatedMinutes, setGcsEstimatedMinutes] = useState<string>('');

  // File state
  const [selectedFile, setSelectedFile] = useState<File | Blob | null>(null);
  const [fileName, setFileName] = useState<string>('');
  const [mimeType, setMimeType] = useState<string>('audio/mp3');
  const [audioMetadata, setAudioMetadata] = useState<AudioMetadata | null>(null);
  const [isAnalyzingAudio, setIsAnalyzingAudio] = useState<boolean>(false);
  const [audioPreviewUrl, setAudioPreviewUrl] = useState<string | null>(null);

  // Sample generation progress state
  const [generatingSampleType, setGeneratingSampleType] = useState<'podcast' | 'meeting' | 'lecture' | null>(null);
  const [sampleProgress, setSampleProgress] = useState<number>(0);
  const [sampleStatusText, setSampleStatusText] = useState<string>('');
  const [currentSelectedSample, setCurrentSelectedSample] = useState<'podcast' | 'meeting' | 'lecture' | null>(null);

  // Settings
  const [languageHint, setLanguageHint] = useState<string>('zh-TW');
  const [targetTranslationLang, setTargetTranslationLang] = useState<string>('en');
  const [enableTranslation, setEnableTranslation] = useState<boolean>(true);
  const [generateSummary, setGenerateSummary] = useState<boolean>(true);
  const [enableDiarization, setEnableDiarization] = useState<boolean>(() => {
    const saved = localStorage.getItem('audioscribe_enable_diarization');
    return saved === 'true';
  });

  // Chunk duration setting: 0 = Smart Full-File Mode (recommended, no 15-min cap)
  const [chunkDurationMinutes, setChunkDurationMinutes] = useState<number>(() => {
    const saved = localStorage.getItem('gemini_custom_chunk_minutes_v2');
    if (saved === null) return 0;
    const parsed = parseFloat(saved);
    return !isNaN(parsed) && parsed >= 0 && parsed <= 60 ? parsed : 0;
  });
  const [isCustomInputMode, setIsCustomInputMode] = useState<boolean>(() => {
    const saved = localStorage.getItem('gemini_custom_chunk_minutes_v2');
    if (saved === null) return false;
    const parsed = parseFloat(saved);
    return ![0, 5, 10, 14, 30, 60].includes(parsed);
  });

  // Switch off GCS tab if user switches platform back to AI Studio
  useEffect(() => {
    if (!isAgentPlatform && activeMode === 'gcs') {
      setActiveMode('upload');
    }
  }, [isAgentPlatform, activeMode]);

  const handleToggleDiarization = (checked: boolean) => {
    setEnableDiarization(checked);
    try {
      localStorage.setItem('audioscribe_enable_diarization', String(checked));
    } catch {
      // Ignore storage quota errors
    }
  };

  const handleGcsUriChange = (val: string) => {
    setGcsUri(val);
    const lower = val.trim().toLowerCase();
    if (lower.endsWith('.wav')) setGcsMimeType('audio/wav');
    else if (lower.endsWith('.m4a') || lower.endsWith('.mp4')) setGcsMimeType('audio/mp4');
    else if (lower.endsWith('.ogg')) setGcsMimeType('audio/ogg');
    else if (lower.endsWith('.flac')) setGcsMimeType('audio/flac');
    else if (lower.endsWith('.webm')) setGcsMimeType('audio/webm');
    else if (lower.endsWith('.aac')) setGcsMimeType('audio/aac');
    else if (lower.endsWith('.mp3')) setGcsMimeType('audio/mp3');
  };

  // Pre-transcription Custom Vocabulary (domain terms, names, or "misheard => correct" pairs)
  const [customVocabularyText, setCustomVocabularyText] = useState<string>(() => {
    return localStorage.getItem('audioscribe_custom_vocabulary') || '';
  });

  const customVocabularyList = Array.from(
    new Set(
      customVocabularyText
        .split(/[\n,，、;；]+/)
        .map((term) => term.trim())
        .filter((term) => term.length > 0)
    )
  ).slice(0, 200);

  const handleVocabularyTextChange = (value: string) => {
    setCustomVocabularyText(value);
    try {
      localStorage.setItem('audioscribe_custom_vocabulary', value);
    } catch {
      // Ignore storage quota errors
    }
  };

  // Recording state
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [recordingSeconds, setRecordingSeconds] = useState<number>(0);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const timerIntervalRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const animationFrameRef = useRef<number | null>(null);

  // Drag & drop
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Re-calculate audio metadata when chunk duration or file changes
  useEffect(() => {
    if (selectedFile) {
      getAudioMetadata(selectedFile, chunkDurationMinutes)
        .then((meta) => setAudioMetadata(meta))
        .catch(() => {});
    }
  }, [chunkDurationMinutes, selectedFile]);

  // Clean up preview URLs
  useEffect(() => {
    return () => {
      if (audioPreviewUrl) URL.revokeObjectURL(audioPreviewUrl);
      if (timerIntervalRef.current) clearInterval(timerIntervalRef.current);
      if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
      if (audioContextRef.current) audioContextRef.current.close();
    };
  }, [audioPreviewUrl]);

  // Handle File Selection
  const handleFileChange = async (file: File) => {
    if (!file) return;
    setIsAnalyzingAudio(true);
    setSelectedFile(file);
    setFileName(file.name);
    setMimeType(file.type || 'audio/mp3');

    if (audioPreviewUrl) URL.revokeObjectURL(audioPreviewUrl);
    const url = URL.createObjectURL(file);
    setAudioPreviewUrl(url);

    try {
      const meta = await getAudioMetadata(file, chunkDurationMinutes);
      setAudioMetadata(meta);
    } catch (err) {
      console.warn('Metadata inspection warning:', err);
    } finally {
      setIsAnalyzingAudio(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      const file = e.dataTransfer.files[0];
      handleFileChange(file);
    }
  };

  // Microphone Recording
  const startRecording = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      audioChunksRef.current = [];
      const mediaRecorder = new MediaRecorder(stream);
      mediaRecorderRef.current = mediaRecorder;

      // Audio Visualizer Setup
      const audioCtx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
      audioContextRef.current = audioCtx;
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 64;
      analyserRef.current = analyser;

      const source = audioCtx.createMediaStreamSource(stream);
      source.connect(analyser);

      drawVisualizer();

      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      mediaRecorder.onstop = async () => {
        const audioBlob = new Blob(audioChunksRef.current, { type: 'audio/webm' });
        setSelectedFile(audioBlob);
        const name = `麥克風錄音_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.webm`;
        setFileName(name);
        setMimeType('audio/webm');

        if (audioPreviewUrl) URL.revokeObjectURL(audioPreviewUrl);
        const url = URL.createObjectURL(audioBlob);
        setAudioPreviewUrl(url);

        const meta = await getAudioMetadata(audioBlob, chunkDurationMinutes);
        setAudioMetadata(meta);

        // Stop media tracks
        stream.getTracks().forEach((track) => track.stop());
      };

      mediaRecorder.start(250);
      setIsRecording(true);
      setRecordingSeconds(0);

      timerIntervalRef.current = window.setInterval(() => {
        setRecordingSeconds((prev) => prev + 1);
      }, 1000);
    } catch (err) {
      console.error('Microphone access error:', err);
      alert('無法存取麥克風，請檢查瀏覽器麥克風權限設定。');
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current && isRecording) {
      mediaRecorderRef.current.stop();
      setIsRecording(false);
      if (timerIntervalRef.current) clearInterval(timerIntervalRef.current);
      if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
    }
  };

  const drawVisualizer = () => {
    if (!canvasRef.current || !analyserRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const analyser = analyserRef.current;
    const bufferLength = analyser.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);

    const render = () => {
      animationFrameRef.current = requestAnimationFrame(render);
      analyser.getByteFrequencyData(dataArray);

      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const barWidth = (canvas.width / bufferLength) * 1.8;
      let x = 0;

      for (let i = 0; i < bufferLength; i++) {
        const barHeight = (dataArray[i] / 255) * canvas.height;
        const gradient = ctx.createLinearGradient(0, canvas.height, 0, 0);
        gradient.addColorStop(0, '#6366f1');
        gradient.addColorStop(1, '#06b6d4');

        ctx.fillStyle = gradient;
        ctx.fillRect(x, canvas.height - barHeight, barWidth - 2, barHeight);
        x += barWidth;
      }
    };
    render();
  };

  // Sample Audio Generator (uses server-side Gemini TTS or local synthesized audio)
  const loadSampleAudio = async (sampleType: 'podcast' | 'meeting' | 'lecture') => {
    if (generatingSampleType) return; // Prevent concurrent sample generation

    const sampleNames = {
      podcast: 'AI與軟體開發未來趨勢訪談_範例音訊.wav',
      meeting: '跨國產品發表會工作進度會議_範例音訊.wav',
      lecture: '人工智慧多語言翻譯與字幕實務教學_範例音訊.wav',
    };
    const sampleLabels = {
      podcast: '科技訪談 Podcast',
      meeting: '商務會議進度討論',
      lecture: '語言學習與字幕實務',
    };

    setGeneratingSampleType(sampleType);
    setIsAnalyzingAudio(true);
    setSampleProgress(15);
    setSampleStatusText(`正在連線 AI 語音引擎生成「${sampleLabels[sampleType]}」範例...`);

    let currentPct = 15;
    const progressTimer = window.setInterval(() => {
      currentPct = Math.min(88, currentPct + Math.floor(Math.random() * 10 + 6));
      setSampleProgress(currentPct);
      if (currentPct < 40) {
        setSampleStatusText(`正在生成「${sampleLabels[sampleType]}」擬真人聲訊號...`);
      } else if (currentPct < 70) {
        setSampleStatusText('正在編碼高品質 WAV 音訊波形...');
      } else {
        setSampleStatusText('正在解析音訊時長與振幅中繼資料...');
      }
    }, 260);

    try {
      const name = sampleNames[sampleType];
      let loadedBlob: Blob | null = null;

      // 1. Attempt to fetch real voice audio from server Gemini TTS
      try {
        const response = await fetch('/api/sample-audio', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sampleType }),
        });

        if (response.ok) {
          const data = await response.json();
          if (data.success && data.base64Audio) {
            loadedBlob = pcmBase64ToWavBlob(data.base64Audio, 24000, 1);
          }
        }
      } catch (apiErr) {
        console.warn('Sample audio API request failed, falling back to client synthesis:', apiErr);
      }

      // 2. Fallback: generate synthesized sample waveform
      if (!loadedBlob) {
        const sampleRate = 44100;
        const durationSec = sampleType === 'podcast' ? 12 : sampleType === 'meeting' ? 18 : 24;
        const audioCtx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
        const buffer = audioCtx.createBuffer(1, sampleRate * durationSec, sampleRate);
        const channel = buffer.getChannelData(0);

        // Simulated voice harmonics
        for (let i = 0; i < channel.length; i++) {
          const t = i / sampleRate;
          const speechPulse = Math.sin(2 * Math.PI * 4 * t) > 0 ? 1 : 0.2;
          const envelope = Math.sin((t / durationSec) * Math.PI) * 0.4 * speechPulse;
          const wave1 = Math.sin(2 * Math.PI * 180 * t);
          const wave2 = Math.sin(2 * Math.PI * 360 * t) * 0.5;
          const wave3 = Math.sin(2 * Math.PI * 720 * t) * 0.2;
          channel[i] = (wave1 + wave2 + wave3) * envelope;
        }

        const { audioBufferToWavBlob } = await import('../utils/audioUtils');
        loadedBlob = audioBufferToWavBlob(buffer, 0, durationSec);
        await audioCtx.close();
      }

      clearInterval(progressTimer);

      setSelectedFile(loadedBlob);
      setFileName(name);
      setMimeType('audio/wav');
      setCurrentSelectedSample(sampleType);

      if (audioPreviewUrl) URL.revokeObjectURL(audioPreviewUrl);
      const url = URL.createObjectURL(loadedBlob);
      setAudioPreviewUrl(url);

      try {
        const meta = await getAudioMetadata(loadedBlob, chunkDurationMinutes);
        setAudioMetadata(meta);
      } catch (metaErr) {
        console.warn('Metadata parse non-blocking notice:', metaErr);
      }

      setSampleProgress(100);
      setSampleStatusText(`「${sampleLabels[sampleType]}」範例音訊載入完成！可直接點擊下方開始轉錄`);
    } catch (e) {
      clearInterval(progressTimer);
      console.error('Error loading sample audio:', e);
      setSampleProgress(100);
      setSampleStatusText('範例音訊已載入，可開始轉錄');
    } finally {
      clearInterval(progressTimer);
      setIsAnalyzingAudio(false);
      setTimeout(() => {
        setGeneratingSampleType(null);
      }, 500);
    }
  };

  const isGcsValid = activeMode === 'gcs' && /^gs:\/\/[a-z0-9][a-z0-9._-]{1,220}\/.+$/i.test(gcsUri.trim());

  // Submit
  const handleStart = () => {
    if (activeMode === 'gcs') {
      if (!isGcsValid) return;
      const trimmedUri = gcsUri.trim();
      const extractedName = trimmedUri.split('/').pop() || 'gcs_audio.mp3';
      const estMins = parseFloat(gcsEstimatedMinutes);
      onStartProcessing({
        gcsUri: trimmedUri,
        fileName: extractedName,
        mimeType: gcsMimeType,
        duration: !isNaN(estMins) && estMins > 0 ? Math.round(estMins * 60) : 0,
        isOver30Minutes: !isNaN(estMins) && estMins > 30,
        languageHint,
        targetTranslationLang: enableTranslation ? targetTranslationLang : undefined,
        generateSummary,
        enableDiarization,
        chunkDurationMinutes: 0,
        customVocabulary: customVocabularyList.length > 0 ? customVocabularyList : undefined,
      });
      return;
    }

    if (!selectedFile) return;

    onStartProcessing({
      audioFile: selectedFile,
      fileName: fileName || 'audio_file.mp3',
      mimeType: mimeType || 'audio/mp3',
      duration: audioMetadata?.duration || 0,
      isOver30Minutes: Boolean(audioMetadata?.isOver30Minutes),
      languageHint,
      targetTranslationLang: enableTranslation ? targetTranslationLang : undefined,
      generateSummary,
      enableDiarization,
      chunkDurationMinutes,
      customVocabulary: customVocabularyList.length > 0 ? customVocabularyList : undefined,
    });
  };

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      {/* Header Banner */}
      <div className="bg-slate-900 rounded-2xl border border-slate-800 p-6">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div>
            <p className="text-xs font-medium text-indigo-400 tracking-wide mb-1.5">
              Gemini Transcribe 1 原生逐字時間軸 · Files API / GCS 大檔直傳 · AI 中文配音工作室
            </p>
            <h1 className="text-2xl font-bold text-white tracking-tight">
              新增語音轉錄與 SRT 字幕專案
            </h1>
            <p className="text-slate-400 text-sm mt-1 max-w-xl">
              已解除 15 分鐘單段上限。Google AI Studio 自動走 Files API 整檔直傳（最長 8 小時），Gemini Platform 保留壓縮音訊直傳並支援 GCS 雲端路徑。
            </p>
          </div>
          <div className="flex flex-col sm:flex-row items-start sm:items-center gap-2 shrink-0">
            <span className="text-xs font-mono tabular-nums text-slate-400 whitespace-nowrap">
              最長 8 小時 · 支援 2 GB
            </span>
            {onOpenApiSettings && (
              <button
                type="button"
                id="uploader-header-api-key-btn"
                onClick={onOpenApiSettings}
                className={`flex items-center space-x-1.5 px-3 py-2 rounded-xl border text-xs font-medium whitespace-nowrap transition-colors ${
                  apiConfig?.apiKey
                    ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-300 hover:bg-emerald-900/50'
                    : 'bg-indigo-950/50 border-indigo-500/40 text-indigo-200 hover:bg-indigo-900/60'
                }`}
              >
                <Key className="w-3.5 h-3.5" />
                <span>{apiConfig?.apiKey ? '已自訂 API Key' : '設定自訂 API Key'}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Input Mode Selector */}
      <div className="flex p-1.5 bg-slate-900 rounded-xl border border-slate-800 gap-1">
        <button
          id="tab-mode-upload"
          onClick={() => setActiveMode('upload')}
          className={`flex-1 flex items-center justify-center space-x-2 py-2.5 px-3 rounded-lg text-sm font-medium whitespace-nowrap transition-colors ${
            activeMode === 'upload'
              ? 'bg-indigo-600 text-white'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <Upload className="w-4 h-4 shrink-0" />
          <span>上傳本機音檔</span>
        </button>

        <button
          id="tab-mode-record"
          onClick={() => setActiveMode('record')}
          className={`flex-1 flex items-center justify-center space-x-2 py-2.5 px-3 rounded-lg text-sm font-medium whitespace-nowrap transition-colors ${
            activeMode === 'record'
              ? 'bg-indigo-600 text-white'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <Mic className="w-4 h-4 shrink-0" />
          <span>即時錄音</span>
        </button>

        <button
          id="tab-mode-sample"
          onClick={() => setActiveMode('sample')}
          className={`flex-1 flex items-center justify-center space-x-2 py-2.5 px-3 rounded-lg text-sm font-medium whitespace-nowrap transition-colors ${
            activeMode === 'sample'
              ? 'bg-indigo-600 text-white'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <Zap className="w-4 h-4 shrink-0" />
          <span>範例音訊</span>
        </button>

        {isAgentPlatform && (
          <button
            id="tab-mode-gcs"
            onClick={() => setActiveMode('gcs')}
            className={`flex-1 flex items-center justify-center space-x-2 py-2.5 px-3 rounded-lg text-sm font-medium whitespace-nowrap transition-colors ${
              activeMode === 'gcs'
                ? 'bg-indigo-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Cloud className="w-4 h-4 shrink-0" />
            <span>GCS 雲端路徑</span>
          </button>
        )}
      </div>

      {/* Main Input Box */}
      <div className="bg-slate-900 rounded-2xl border border-slate-800 p-6 shadow-xl space-y-6">
        {activeMode === 'upload' && (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            onClick={() => fileInputRef.current?.click()}
            className={`border-2 border-dashed rounded-xl p-8 text-center cursor-pointer transition-all flex flex-col items-center justify-center ${
              isDragging
                ? 'border-indigo-400 bg-indigo-950/30'
                : 'border-slate-700 hover:border-indigo-500/60 bg-slate-950/40'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept="audio/*,video/mp4,video/quicktime,video/webm,video/x-m4v,.mp4,.mov,.m4v,.webm,.mp3,.wav,.m4a,.aac,.ogg,.flac"
              className="hidden"
              onChange={(e) => {
                if (e.target.files && e.target.files[0]) {
                  handleFileChange(e.target.files[0]);
                }
              }}
            />
            <div className="w-14 h-14 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400 mb-4">
              <Upload className="w-7 h-7" />
            </div>
            <h3 className="text-base font-semibold text-white">
              點擊選擇音訊或 MP4 視訊檔案，或將檔案拖曳至此處
            </h3>
            <p className="text-xs text-slate-400 mt-1 max-w-md leading-relaxed">
              支援 MP3、WAV、M4A、AAC、OGG、FLAC、WebM 以及 <strong className="text-indigo-300">MP4 / MOV 影片</strong>（系統將自動在瀏覽器中高速剝離出純音訊，省時省頻寬！）
            </p>
          </div>
        )}

        {activeMode === 'record' && (
          <div className="bg-slate-950/60 rounded-xl p-6 border border-slate-800 flex flex-col items-center justify-center text-center space-y-4">
            <div className="flex items-center space-x-2">
              <div className={`w-3 h-3 rounded-full ${isRecording ? 'bg-red-500 animate-pulse' : 'bg-slate-600'}`}></div>
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                {isRecording ? '即時錄音中...' : '準備開始錄音'}
              </span>
            </div>

            {/* Timer */}
            <div className="font-mono text-3xl font-bold text-white tracking-widest">
              {formatAudioTime(recordingSeconds)}
            </div>

            {/* Visualizer Canvas */}
            <div className="w-full max-w-md h-20 bg-slate-900 rounded-lg border border-slate-800 overflow-hidden flex items-center justify-center">
              {isRecording ? (
                <canvas ref={canvasRef} width={400} height={80} className="w-full h-full" />
              ) : (
                <span className="text-xs text-slate-500 flex items-center space-x-1">
                  <Radio className="w-3.5 h-3.5" />
                  <span>點擊下方按鈕啟動麥克風錄音</span>
                </span>
              )}
            </div>

            {/* Record Controls */}
            <div className="flex items-center space-x-3 pt-2">
              {!isRecording ? (
                <button
                  type="button"
                  onClick={startRecording}
                  className="flex items-center space-x-2 px-6 py-2.5 rounded-xl bg-red-600 hover:bg-red-500 text-white font-medium shadow-lg shadow-red-600/20 transition-all"
                >
                  <Mic className="w-4 h-4" />
                  <span>開始錄音</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={stopRecording}
                  className="flex items-center space-x-2 px-6 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-red-400 border border-red-500/30 font-medium shadow-lg transition-all"
                >
                  <Square className="w-4 h-4" />
                  <span>停止並完成錄音</span>
                </button>
              )}
            </div>
          </div>
        )}

        {activeMode === 'sample' && (
          <div className="space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
              <p className="text-xs text-slate-300 font-medium">
                點擊下方預設主題，即可快速體驗高精準語音轉錄、SRT 字幕產出與 AI 摘要：
              </p>
              {generatingSampleType && (
                <div className="flex items-center space-x-1.5 text-xs text-indigo-400 font-mono font-semibold shrink-0">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>正在生成範例音訊 ({sampleProgress}%)</span>
                </div>
              )}
            </div>

            {/* Dedicated Generation Progress Bar */}
            {(generatingSampleType !== null || (sampleProgress > 0 && currentSelectedSample !== null)) && (
              <div
                id="sample-generation-progress-box"
                className={`p-4 rounded-xl border transition-all duration-300 ${
                  sampleProgress === 100
                    ? 'bg-emerald-950/30 border-emerald-500/40 text-emerald-300'
                    : 'bg-indigo-950/40 border-indigo-500/40 text-indigo-200'
                }`}
              >
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center space-x-2">
                    {sampleProgress === 100 ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    ) : (
                      <Loader2 className="w-4 h-4 text-indigo-400 animate-spin shrink-0" />
                    )}
                    <span className="text-xs font-semibold text-white">
                      {sampleStatusText || (sampleProgress === 100 ? '範例音訊已就緒' : '正在準備範例音訊...')}
                    </span>
                  </div>
                  <span className="text-xs font-mono font-bold text-white bg-slate-900/80 px-2 py-0.5 rounded-md border border-slate-700/60">
                    {sampleProgress}%
                  </span>
                </div>

                {/* Progress bar line */}
                <div className="w-full bg-slate-900/90 rounded-full h-2.5 overflow-hidden p-0.5 border border-slate-700/50">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${
                      sampleProgress === 100
                        ? 'bg-gradient-to-r from-emerald-500 to-teal-400'
                        : 'bg-gradient-to-r from-indigo-500 via-cyan-400 to-blue-500'
                    }`}
                    style={{ width: `${sampleProgress}%` }}
                  />
                </div>
              </div>
            )}

            {/* Sample selection cards */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {/* Podcast */}
              <button
                type="button"
                id="sample-btn-podcast"
                disabled={generatingSampleType !== null}
                onClick={() => loadSampleAudio('podcast')}
                className={`p-4 rounded-xl text-left transition-all relative group border ${
                  currentSelectedSample === 'podcast'
                    ? 'bg-indigo-950/40 border-indigo-500 ring-1 ring-indigo-500/50 shadow-lg shadow-indigo-500/10'
                    : generatingSampleType === 'podcast'
                    ? 'bg-indigo-950/30 border-indigo-400/80 animate-pulse'
                    : 'bg-slate-950/60 border-slate-800 hover:border-indigo-500/50 hover:bg-indigo-950/20'
                } ${generatingSampleType && generatingSampleType !== 'podcast' ? 'opacity-50 cursor-not-allowed' : ''}`}
              >
                <div className="flex items-start justify-between mb-2">
                  <div className="w-8 h-8 rounded-lg bg-blue-500/10 text-blue-400 flex items-center justify-center group-hover:scale-105 transition-transform">
                    <FileAudio className="w-4 h-4" />
                  </div>
                  {currentSelectedSample === 'podcast' && sampleProgress === 100 && (
                    <span className="flex items-center space-x-1 text-[10px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 px-1.5 py-0.5 rounded-md">
                      <Check className="w-3 h-3" />
                      <span>已選取</span>
                    </span>
                  )}
                  {generatingSampleType === 'podcast' && (
                    <span className="flex items-center space-x-1 text-[10px] font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 px-1.5 py-0.5 rounded-md">
                      <Loader2 className="w-3 h-3 animate-spin" />
                      <span>生成中</span>
                    </span>
                  )}
                </div>
                <h4 className="text-sm font-semibold text-white">科技訪談 Podcast</h4>
                <p className="text-xs text-slate-400 mt-1">探討 AI 程式開發與語音技術</p>
              </button>

              {/* Meeting */}
              <button
                type="button"
                id="sample-btn-meeting"
                disabled={generatingSampleType !== null}
                onClick={() => loadSampleAudio('meeting')}
                className={`p-4 rounded-xl text-left transition-all relative group border ${
                  currentSelectedSample === 'meeting'
                    ? 'bg-indigo-950/40 border-indigo-500 ring-1 ring-indigo-500/50 shadow-lg shadow-indigo-500/10'
                    : generatingSampleType === 'meeting'
                    ? 'bg-indigo-950/30 border-indigo-400/80 animate-pulse'
                    : 'bg-slate-950/60 border-slate-800 hover:border-indigo-500/50 hover:bg-indigo-950/20'
                } ${generatingSampleType && generatingSampleType !== 'meeting' ? 'opacity-50 cursor-not-allowed' : ''}`}
              >
                <div className="flex items-start justify-between mb-2">
                  <div className="w-8 h-8 rounded-lg bg-emerald-500/10 text-emerald-400 flex items-center justify-center group-hover:scale-105 transition-transform">
                    <FileAudio className="w-4 h-4" />
                  </div>
                  {currentSelectedSample === 'meeting' && sampleProgress === 100 && (
                    <span className="flex items-center space-x-1 text-[10px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 px-1.5 py-0.5 rounded-md">
                      <Check className="w-3 h-3" />
                      <span>已選取</span>
                    </span>
                  )}
                  {generatingSampleType === 'meeting' && (
                    <span className="flex items-center space-x-1 text-[10px] font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 px-1.5 py-0.5 rounded-md">
                      <Loader2 className="w-3 h-3 animate-spin" />
                      <span>生成中</span>
                    </span>
                  )}
                </div>
                <h4 className="text-sm font-semibold text-white">商務會議進度討論</h4>
                <p className="text-xs text-slate-400 mt-1">專案排程與跨部門決策清單</p>
              </button>

              {/* Lecture */}
              <button
                type="button"
                id="sample-btn-lecture"
                disabled={generatingSampleType !== null}
                onClick={() => loadSampleAudio('lecture')}
                className={`p-4 rounded-xl text-left transition-all relative group border ${
                  currentSelectedSample === 'lecture'
                    ? 'bg-indigo-950/40 border-indigo-500 ring-1 ring-indigo-500/50 shadow-lg shadow-indigo-500/10'
                    : generatingSampleType === 'lecture'
                    ? 'bg-indigo-950/30 border-indigo-400/80 animate-pulse'
                    : 'bg-slate-950/60 border-slate-800 hover:border-indigo-500/50 hover:bg-indigo-950/20'
                } ${generatingSampleType && generatingSampleType !== 'lecture' ? 'opacity-50 cursor-not-allowed' : ''}`}
              >
                <div className="flex items-start justify-between mb-2">
                  <div className="w-8 h-8 rounded-lg bg-purple-500/10 text-purple-400 flex items-center justify-center group-hover:scale-105 transition-transform">
                    <FileAudio className="w-4 h-4" />
                  </div>
                  {currentSelectedSample === 'lecture' && sampleProgress === 100 && (
                    <span className="flex items-center space-x-1 text-[10px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 px-1.5 py-0.5 rounded-md">
                      <Check className="w-3 h-3" />
                      <span>已選取</span>
                    </span>
                  )}
                  {generatingSampleType === 'lecture' && (
                    <span className="flex items-center space-x-1 text-[10px] font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 px-1.5 py-0.5 rounded-md">
                      <Loader2 className="w-3 h-3 animate-spin" />
                      <span>生成中</span>
                    </span>
                  )}
                </div>
                <h4 className="text-sm font-semibold text-white">語言學習與字幕實務</h4>
                <p className="text-xs text-slate-400 mt-1">多語言翻譯與字幕對齊教學</p>
              </button>
            </div>
          </div>
        )}

        {activeMode === 'gcs' && isAgentPlatform && (
          <div className="p-5 rounded-xl bg-slate-950/60 border border-slate-800 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-white flex items-center space-x-2">
                  <Cloud className="w-4 h-4 text-cyan-400" />
                  <span>Google Cloud Storage（gs://）雲端音檔直連</span>
                </h3>
                <p className="text-xs text-slate-400 mt-1">
                  略過瀏覽器上傳與解碼，直接由 Gemini Platform 讀取 GCS Bucket 音檔（最長支援 8 小時 / 2 GB）。請確認您的 GCP 專案具備目標 Bucket 讀取權限。
                </p>
              </div>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  GCS 檔案路徑（必填）
                </label>
                <input
                  id="gcs-uri-input"
                  type="text"
                  value={gcsUri}
                  onChange={(e) => handleGcsUriChange(e.target.value)}
                  placeholder="gs://your-bucket-name/recordings/presentation.mp3"
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3.5 py-2.5 text-sm font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                />
                {gcsUri.trim() && !isGcsValid && (
                  <p className="text-xs text-rose-400 mt-1">
                    格式不正確，請以 gs:// 開頭並包含 Bucket 名稱與檔案路徑。
                  </p>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    音訊格式（自動依副檔名判斷）
                  </label>
                  <select
                    value={gcsMimeType}
                    onChange={(e) => setGcsMimeType(e.target.value)}
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-cyan-500"
                  >
                    <option value="audio/mp3">MP3 (audio/mp3)</option>
                    <option value="audio/mp4">M4A / MP4 (audio/mp4)</option>
                    <option value="audio/wav">WAV (audio/wav)</option>
                    <option value="audio/ogg">OGG (audio/ogg)</option>
                    <option value="audio/flac">FLAC (audio/flac)</option>
                    <option value="audio/aac">AAC (audio/aac)</option>
                    <option value="audio/webm">WebM (audio/webm)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    預估時長（分鐘，選填，用於逾時配置）
                  </label>
                  <input
                    type="number"
                    min="1"
                    max="480"
                    value={gcsEstimatedMinutes}
                    onChange={(e) => setGcsEstimatedMinutes(e.target.value)}
                    placeholder="例如：45"
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-sm font-mono tabular-nums text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                  />
                </div>
              </div>
            </div>

            {enableDiarization && (
              <p className="text-xs text-amber-300/90 border-t border-slate-800 pt-3">
                提醒：GCS 單次雲端直連模式下，若檔案超過 15 分鐘且開啟人聲標註，模型會自動忽略人聲標註以完成全片轉錄；若長檔必須區分多講者，建議改以本機檔案上傳觸發 14 分鐘跨段講者統整。
              </p>
            )}
          </div>
        )}

        {/* Selected Audio Preview & Duration Detection */}
        {selectedFile && activeMode !== 'gcs' && (
          <div className="bg-slate-950/80 rounded-xl p-4 border border-slate-800 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center space-x-3">
                <div className={`w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0 ${
                  isVideoFile(selectedFile)
                    ? 'bg-purple-600/20 text-purple-400 border border-purple-500/30'
                    : 'bg-indigo-600/20 text-indigo-400'
                }`}>
                  {isVideoFile(selectedFile) ? <FileVideo className="w-5 h-5" /> : <FileAudio className="w-5 h-5" />}
                </div>
                <div className="overflow-hidden">
                  <div className="flex items-center space-x-2">
                    <h4 className="text-sm font-semibold text-white truncate max-w-xs sm:max-w-md">
                      {fileName}
                    </h4>
                    {isVideoFile(selectedFile) && (
                      <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-purple-500/20 text-purple-300 border border-purple-500/30">
                        <Video className="w-3 h-3" />
                        <span>MP4 視訊 (自動剝離音訊)</span>
                      </span>
                    )}
                  </div>
                  <div className="flex items-center space-x-3 text-xs text-slate-400 mt-0.5">
                    <span>原始大小: {(selectedFile.size / (1024 * 1024)).toFixed(2)} MB</span>
                    <span>·</span>
                    <span>時長: {audioMetadata ? audioMetadata.durationFormatted : '計算中...'}</span>
                  </div>
                </div>
              </div>

              {audioPreviewUrl && audioPreviewUrl.trim() !== '' && (
                isVideoFile(selectedFile) ? (
                  <video controls src={audioPreviewUrl || undefined} className="h-16 max-w-xs rounded-lg bg-black border border-slate-800" />
                ) : (
                  <audio controls src={audioPreviewUrl || undefined} className="h-9 max-w-xs rounded-lg" />
                )
              )}
            </div>

            {/* MP4 Audio Extraction Notice */}
            {isVideoFile(selectedFile) && (
              <div className="p-3.5 rounded-xl bg-purple-950/30 border border-purple-500/30 text-purple-200 text-xs flex items-start space-x-3">
                <Sparkles className="w-5 h-5 text-purple-400 flex-shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-purple-300 flex items-center space-x-1.5">
                    <span>MP4 視訊純音軌抽取優化已啟用</span>
                  </div>
                  <p className="text-purple-200/90 mt-1 leading-relaxed">
                    開始轉錄後，瀏覽器將在記憶體中自動剝離 MP4 視訊畫面並提取出 16kHz 高保真純音軌進行 AI 語音識別。預計為您節省 <strong className="text-white">80%~95% 傳輸體積與 API 處理耗時</strong>！
                  </p>
                </div>
              </div>
            )}

            {/* Smart Audio Optimization & Chunking Details */}
            {audioMetadata?.isOver30Minutes && (
              <div className="p-3.5 rounded-xl bg-indigo-500/10 border border-indigo-500/30 text-indigo-200 text-xs flex items-start space-x-3">
                <Scissors className="w-5 h-5 text-indigo-400 flex-shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-indigo-300 flex items-center space-x-1.5">
                    <span>音訊分段優化（已套用每段 {chunkDurationMinutes} 分鐘設定）</span>
                  </div>
                  <p className="text-indigo-200/90 mt-1 leading-relaxed">
                    本檔案長度為 <strong className="text-white">{audioMetadata.durationFormatted}</strong>。系統將自動進行 16kHz 高保真降採樣並無損切割為{' '}
                    <strong className="text-white">{audioMetadata.suggestedChunkCount} 個最佳片段</strong> 進行連續高精度語音轉錄，並自動校準所有時間戳，產出無縫且完整的連續 SRT 字幕與 AI 摘要！
                  </p>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Speaker Diarization Control */}
        <div className="p-4 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2">
          <label className="flex items-start justify-between gap-4 cursor-pointer">
            <div className="flex items-start space-x-3">
              <div className="w-7 h-7 rounded-lg bg-indigo-500/10 text-indigo-400 flex items-center justify-center shrink-0 mt-0.5">
                <Users className="w-3.5 h-3.5" />
              </div>
              <div>
                <span className="text-xs font-bold text-white">啟用人聲標註（說話者分離，最多 8 人）</span>
                <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">
                  {enableDiarization
                    ? '已開啟人聲標註 · 檔案超過 15 分鐘時將自動切為 ≤14 分鐘靜音切點，並由 Gemini Helium 自動統整跨段講者編號。'
                    : '已解除 15 分鐘單段上限 · 關閉人聲標註時，AI Studio 可透過 Files API 單次整檔辨識最長 8 小時（2 GB）。'}
                </p>
              </div>
            </div>
            <input
              id="toggle-enable-diarization"
              type="checkbox"
              checked={enableDiarization}
              onChange={(e) => handleToggleDiarization(e.target.checked)}
              className="mt-1 rounded border-slate-700 text-indigo-600 focus:ring-indigo-500 w-4 h-4 cursor-pointer shrink-0"
            />
          </label>
        </div>

        {/* Audio Transport & Chunking Strategy (No 15-min Hard Cap) */}
        {activeMode !== 'gcs' && (
          <div className="p-4 rounded-xl bg-slate-950/70 border border-slate-800 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center space-x-2">
                <div className="w-7 h-7 rounded-lg bg-indigo-500/10 text-indigo-400 flex items-center justify-center">
                  <Scissors className="w-3.5 h-3.5" />
                </div>
                <div>
                  <span className="text-xs font-bold text-white">長音訊傳輸與分段模式</span>
                  <p className="text-[11px] text-slate-400">
                    預設智慧整檔模式不再限制 15 分鐘；有需要也可手動指定分段時長
                  </p>
                </div>
              </div>

              <span className="text-xs font-mono tabular-nums text-indigo-300 font-semibold whitespace-nowrap">
                {chunkDurationMinutes === 0 ? '目前：智慧整檔模式' : `目前：每段 ${chunkDurationMinutes} 分鐘`}
              </span>
            </div>

            {/* Quick preset buttons */}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {[
                { val: 0, label: '智慧整檔模式（推薦）' },
                { val: 5, label: '5 分鐘' },
                { val: 10, label: '10 分鐘' },
                { val: 14, label: '14 分鐘 (人聲標註)' },
                { val: 30, label: '30 分鐘' },
                { val: 60, label: '60 分鐘' },
              ].map((preset) => {
                const isActive = !isCustomInputMode && chunkDurationMinutes === preset.val;
                return (
                  <button
                    key={preset.val}
                    type="button"
                    onClick={() => {
                      setIsCustomInputMode(false);
                      setChunkDurationMinutes(preset.val);
                      localStorage.setItem('gemini_custom_chunk_minutes_v2', String(preset.val));
                    }}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium border whitespace-nowrap transition-colors ${
                      isActive
                        ? 'bg-indigo-600 border-indigo-500 text-white font-semibold'
                        : 'bg-slate-900 border-slate-700 text-slate-300 hover:border-slate-500 hover:bg-slate-800'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}

              <button
                type="button"
                onClick={() => {
                  setIsCustomInputMode(true);
                  if (chunkDurationMinutes === 0) {
                    setChunkDurationMinutes(14);
                    localStorage.setItem('gemini_custom_chunk_minutes_v2', '14');
                  }
                }}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium border whitespace-nowrap transition-colors ${
                  isCustomInputMode
                    ? 'bg-indigo-600 border-indigo-500 text-white font-semibold'
                    : 'bg-slate-900 border-slate-700 text-slate-300 hover:border-slate-500 hover:bg-slate-800'
                }`}
              >
                自訂分鐘數...
              </button>
            </div>

            {/* Custom Minute Input Field (0.5 ~ 60 min) */}
            {isCustomInputMode && (
              <div className="flex flex-col sm:flex-row sm:items-center gap-3 p-3 rounded-lg bg-slate-900 border border-slate-700">
                <div className="flex items-center space-x-2">
                  <span className="text-xs text-slate-300 font-medium whitespace-nowrap">自訂分段長度:</span>
                  <input
                    type="number"
                    min="0.5"
                    max="60"
                    step="0.5"
                    value={chunkDurationMinutes || 14}
                    onChange={(e) => {
                      const val = parseFloat(e.target.value);
                      if (!isNaN(val)) {
                        const safeVal = Math.max(0.5, Math.min(60, val));
                        setChunkDurationMinutes(safeVal);
                        localStorage.setItem('gemini_custom_chunk_minutes_v2', String(safeVal));
                      }
                    }}
                    className="w-24 bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-sm text-white font-mono tabular-nums focus:outline-none focus:border-indigo-500 text-center"
                  />
                  <span className="text-xs text-slate-400 whitespace-nowrap">分鐘 (0.5 ~ 60)</span>
                </div>

                <input
                  type="range"
                  min="0.5"
                  max="60"
                  step="0.5"
                  value={chunkDurationMinutes || 14}
                  onChange={(e) => {
                    const val = parseFloat(e.target.value);
                    setChunkDurationMinutes(val);
                    localStorage.setItem('gemini_custom_chunk_minutes_v2', String(val));
                  }}
                  className="flex-1 accent-indigo-500 cursor-pointer"
                />
              </div>
            )}

            {/* Real-time transport route summary */}
            {audioMetadata && audioMetadata.duration > 0 && selectedFile && (
              <div className="text-[11px] text-slate-400 flex items-center space-x-2 pt-2 border-t border-slate-800/80">
                <Clock className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                <span className="font-mono tabular-nums">
                  {audioMetadata.durationFormatted} · {(selectedFile.size / (1024 * 1024)).toFixed(2)} MB ·{' '}
                  {enableDiarization && audioMetadata.duration > 890 ? (
                    <span className="text-indigo-300 font-sans">
                      開啟人聲標註且超過 15 分鐘 → 自動切為 {Math.ceil(audioMetadata.duration / 840)} 段（≤14 分鐘）並由 AI 統整跨段講者
                    </span>
                  ) : chunkDurationMinutes === 0 ? (
                    !isAgentPlatform && selectedFile.size > 14 * 1024 * 1024 ? (
                      <span className="text-emerald-300 font-sans">
                        AI Studio 分片上傳 ＋ Gemini Files API 單次整檔辨識
                      </span>
                    ) : isAgentPlatform && selectedFile.size > 14 * 1024 * 1024 ? (
                      <span className="text-amber-300 font-sans">
                        Gemini Platform 超過 14 MB，背景自動分段轉錄（或改用「GCS 雲端路徑」單次直傳）
                      </span>
                    ) : isCompressedAudioFile(selectedFile, fileName) ? (
                      <span className="text-emerald-300 font-sans">
                        保留原始壓縮格式直傳（不轉 WAV、無 15 分鐘上限）
                      </span>
                    ) : (
                      <span className="text-emerald-300 font-sans">單一完整片段直接辨識</span>
                    )
                  ) : (
                    <span className="text-indigo-300 font-sans">
                      依每段 {chunkDurationMinutes} 分鐘設定，預計分為 {Math.max(1, Math.ceil(audioMetadata.duration / (chunkDurationMinutes * 60)))} 個片段
                    </span>
                  )}
                </span>
              </div>
            )}
          </div>
        )}

        {/* Pre-Transcription Custom Vocabulary / Glossary */}
        <div className="p-4 rounded-xl bg-slate-950/70 border border-slate-800/80 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center space-x-2">
              <div className="w-7 h-7 rounded-lg bg-cyan-500/10 text-cyan-400 flex items-center justify-center">
                <BookOpen className="w-3.5 h-3.5" />
              </div>
              <div>
                <span className="text-xs font-bold text-white">自訂詞彙／專有名詞詞庫 (轉譯前提示)</span>
                <p className="text-[11px] text-slate-400">
                  預先輸入專有名詞、人名、縮寫或「誤聽詞 =&gt; 正確詞」，讓語音轉錄更貼近實際內容（自動記憶）
                </p>
              </div>
            </div>

            <div className="flex items-center space-x-2 self-start sm:self-auto">
              <span className="text-xs font-mono px-2.5 py-1 rounded-lg bg-cyan-500/15 border border-cyan-500/30 text-cyan-300 font-bold">
                已載入 {customVocabularyList.length} 筆詞彙
              </span>
              {customVocabularyText.trim() && (
                <button
                  type="button"
                  onClick={() => handleVocabularyTextChange('')}
                  className="text-xs px-2 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-400 hover:text-rose-300 flex items-center space-x-1 transition-colors"
                  title="清空自訂詞庫"
                >
                  <X className="w-3 h-3" />
                  <span>清空</span>
                </button>
              )}
            </div>
          </div>

          <textarea
            id="custom-vocabulary-textarea"
            rows={3}
            value={customVocabularyText}
            onChange={(e) => handleVocabularyTextChange(e.target.value)}
            placeholder={'每行一個詞彙，或用逗號分隔。例如：\nGemini Helium, Gemini Platform, Kubernetes\n台積電, 聯發科\n輝達 => NVIDIA'}
            className="w-full bg-slate-900/90 border border-slate-700/80 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500/40 leading-relaxed resize-y"
          />

          {customVocabularyList.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {customVocabularyList.slice(0, 12).map((term, idx) => (
                <span
                  key={`${term}-${idx}`}
                  className="inline-flex items-center px-2 py-0.5 rounded-md bg-cyan-950/60 border border-cyan-500/30 text-[11px] text-cyan-200 font-medium"
                >
                  {term}
                </span>
              ))}
              {customVocabularyList.length > 12 && (
                <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-800 border border-slate-700 text-[11px] text-slate-300 font-mono">
                  +{customVocabularyList.length - 12} 筆
                </span>
              )}
            </div>
          )}
        </div>

        {/* Processing Configuration */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-slate-800">
          {/* Language Hint */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-slate-300 flex items-center space-x-1.5">
              <Languages className="w-3.5 h-3.5 text-indigo-400" />
              <span>音訊主語言提示 (Language Hint)</span>
            </label>
            <select
              value={languageHint}
              onChange={(e) => setLanguageHint(e.target.value)}
              className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-indigo-500"
            >
              <option value="zh-TW">繁體中文 (Traditional Chinese)</option>
              <option value="zh-CN">簡體中文 (Simplified Chinese)</option>
              <option value="en">英文 (English)</option>
              <option value="ja">日文 (Japanese)</option>
              <option value="ko">韓文 (Korean)</option>
              <option value="es">西班牙文 (Spanish)</option>
              <option value="fr">法文 (French)</option>
              <option value="de">德文 (German)</option>
            </select>
          </div>

          {/* Subtitle Translation */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="text-xs font-semibold text-slate-300 flex items-center space-x-1.5">
                <Sparkles className="w-3.5 h-3.5 text-cyan-400" />
                <span>同步產出多語言翻譯字幕</span>
              </label>
              <input
                type="checkbox"
                checked={enableTranslation}
                onChange={(e) => setEnableTranslation(e.target.checked)}
                className="rounded border-slate-700 text-indigo-600 focus:ring-indigo-500 w-4 h-4 cursor-pointer"
              />
            </div>
            <select
              disabled={!enableTranslation}
              value={targetTranslationLang}
              onChange={(e) => setTargetTranslationLang(e.target.value)}
              className={`w-full bg-slate-950 border rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-indigo-500 ${
                !enableTranslation ? 'opacity-50 border-slate-800' : 'border-slate-700'
              }`}
            >
              {SUPPORTED_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.flag} {lang.name} ({lang.nativeName})
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Feature Switches */}
        <div className="flex items-center justify-between p-3.5 rounded-xl bg-slate-950/60 border border-slate-800 text-xs">
          <div className="flex items-center space-x-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
            <span className="text-slate-300 font-medium">生成 AI 深度內容摘要、核心要點與章節時間軸</span>
          </div>
          <input
            type="checkbox"
            checked={generateSummary}
            onChange={(e) => setGenerateSummary(e.target.checked)}
            className="rounded border-slate-700 text-indigo-600 focus:ring-indigo-500 w-4 h-4 cursor-pointer"
          />
        </div>

        {/* Submit Action */}
        <div className="pt-2">
          <button
            id="btn-start-transcribe"
            type="button"
            disabled={
              (activeMode === 'gcs' ? !isGcsValid : !selectedFile) ||
              isProcessing ||
              isAnalyzingAudio
            }
            onClick={handleStart}
            className={`w-full py-3.5 px-6 rounded-xl font-semibold text-sm flex items-center justify-center space-x-2 transition-colors ${
              (activeMode === 'gcs' ? !isGcsValid : !selectedFile) || isProcessing || isAnalyzingAudio
                ? 'bg-slate-800 text-slate-500 cursor-not-allowed'
                : 'bg-indigo-600 hover:bg-indigo-500 text-white'
            }`}
          >
            <Sparkles className="w-4 h-4" />
            <span>
              {isProcessing
                ? '正在轉錄與生成字幕中...'
                : activeMode === 'gcs'
                ? '開始 GCS 雲端語音轉錄與字幕生成'
                : '開始 AI 語音轉錄、SRT 字幕與內容摘要'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
