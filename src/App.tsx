import React, { useState, useEffect } from 'react';
import { Navbar } from './components/Navbar';
import { Dashboard } from './components/Dashboard';
import { AudioUploader } from './components/AudioUploader';
import { ProcessingView, ProcessingStep } from './components/ProcessingView';
import { TranscriptDetailView } from './components/TranscriptDetailView';
import { ApiSettingsModal } from './components/ApiSettingsModal';
import { PlatformStatusBar } from './components/PlatformStatusBar';
import {
  TranscriptionProject,
  AudioChunkMeta,
  SUPPORTED_LANGUAGES,
  ApiConfig,
} from './types';
import {
  getAllProjects,
  saveProjectToDB,
  deleteProjectFromDB,
  deleteMultipleProjectsFromDB,
  clearAllProjectsFromDB,
  saveAudioBlob,
  getAudioBlob,
} from './utils/db';
import {
  sliceAudioFile,
  optimizeAudioFile,
  extractAudioFromVideo,
  isVideoFile,
  isCompressedAudioFile,
} from './utils/audioUtils';

const API_CONFIG_STORAGE_KEY = 'audioscribe_custom_api_config';

export default function App() {
  const [currentView, setCurrentView] = useState<'dashboard' | 'uploader' | 'detail'>('dashboard');
  const [projects, setProjects] = useState<TranscriptionProject[]>([]);
  const [selectedProject, setSelectedProject] = useState<TranscriptionProject | null>(null);
  const [activeAudioBlob, setActiveAudioBlob] = useState<Blob | null>(null);

  // Custom API Key & Model Type State (Separated for Google AI Studio and Agent Platform)
  const [apiConfig, setApiConfig] = useState<ApiConfig>({
    apiKey: '',
    geminiApiKey: '',
    agentPlatformKey: '',
    platform: 'gemini_api',
  });
  const [isApiSettingsOpen, setIsApiSettingsOpen] = useState<boolean>(false);

  // Processing state
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [processingFileName, setProcessingFileName] = useState<string>('');
  const [isChunkedProcessing, setIsChunkedProcessing] = useState<boolean>(false);
  const [chunkProgress, setChunkProgress] = useState<{ current: number; total: number } | undefined>(undefined);
  const [processingSteps, setProcessingSteps] = useState<ProcessingStep[]>([]);
  const [currentStepIndex, setCurrentStepIndex] = useState<number>(0);
  const [processingError, setProcessingError] = useState<string | null>(null);

  // Load projects & saved API config from storage on startup
  useEffect(() => {
    loadProjects();
    try {
      const savedConfig = localStorage.getItem(API_CONFIG_STORAGE_KEY);
      if (savedConfig) {
        const parsed = JSON.parse(savedConfig);
        setApiConfig({
          ...parsed,
          platform: parsed.platform || 'gemini_api',
          geminiApiKey: parsed.geminiApiKey || (parsed.platform === 'gemini_api' ? parsed.apiKey : ''),
          agentPlatformKey: parsed.agentPlatformKey || (parsed.platform === 'agent_platform' ? parsed.apiKey : ''),
        });
      }
    } catch (e) {
      console.warn('Failed to load saved API config from localStorage:', e);
    }
  }, []);

  const handleSaveApiConfig = (newConfig: ApiConfig) => {
    setApiConfig(newConfig);
    try {
      localStorage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify(newConfig));
    } catch (e) {
      console.warn('Failed to save API config to localStorage:', e);
    }
  };

  const handleClearApiConfig = () => {
    const emptyConfig: ApiConfig = {
      apiKey: '',
      geminiApiKey: '',
      agentPlatformKey: '',
      platform: 'gemini_api',
    };
    setApiConfig(emptyConfig);
    try {
      localStorage.removeItem(API_CONFIG_STORAGE_KEY);
    } catch (e) {
      console.warn('Failed to clear API config from localStorage:', e);
    }
  };

  // Helper to build headers with custom API key & platform routing if present
  const getRequestHeaders = () => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const activePlatform = apiConfig.platform || 'gemini_api';
    const activeKey =
      activePlatform === 'agent_platform'
        ? (apiConfig.agentPlatformKey || apiConfig.apiKey || '')
        : (apiConfig.geminiApiKey || apiConfig.apiKey || '');

    if (activeKey.trim()) {
      headers['x-gemini-api-key'] = activeKey.trim();
    }
    if (apiConfig.geminiApiKey?.trim()) {
      headers['x-ai-studio-key'] = apiConfig.geminiApiKey.trim();
    }
    if (apiConfig.agentPlatformKey?.trim()) {
      headers['x-agent-platform-key'] = apiConfig.agentPlatformKey.trim();
    }
    headers['x-platform-type'] = activePlatform;

    if (activePlatform === 'agent_platform') {
      if (apiConfig.gcpProjectId) {
        headers['x-gcp-project-id'] = apiConfig.gcpProjectId;
      }
      if (apiConfig.gcpLocation) {
        headers['x-gcp-location'] = apiConfig.gcpLocation;
      }
    }
    return headers;
  };

  // Helper to safely parse API responses without leaking raw HTML error pages
  const parseApiResponse = async (
    res: Response
  ): Promise<{ ok: boolean; data?: any; error?: string; isAuthError?: boolean; status?: number }> => {
    const text = await res.text();
    let parsedJson: any = null;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      // Not valid JSON
    }

    if (res.ok && parsedJson) {
      return { ok: true, data: parsedJson, status: res.status };
    }

    if (res.status === 413) {
      return {
        ok: false,
        status: 413,
        error: '單一音訊片段容量過大 (HTTP 413)，請將「音訊切割單位長度」調小（建議 3～5 分鐘）後再試。',
        isAuthError: false,
      };
    }

    const statusText = res.statusText ? ` ${res.statusText}` : '';
    const fallbackStatusMsg = `伺服器回應錯誤 (${res.status}${statusText})`;
    const rawError = parsedJson?.error || parsedJson?.message;
    const isHtml = text.trimStart().startsWith('<');
    const errorMessage =
      rawError ||
      (text && !isHtml ? text : fallbackStatusMsg) ||
      '請求失敗';

    const isAuthError =
      parsedJson?.isAuthError ||
      res.status === 403 ||
      res.status === 401 ||
      errorMessage.includes('API_KEY_SERVICE_BLOCKED') ||
      errorMessage.includes('PERMISSION_DENIED') ||
      errorMessage.includes('API key') ||
      errorMessage.includes('金鑰');

    return {
      ok: false,
      error: errorMessage,
      isAuthError,
      status: res.status,
    };
  };

  // Helper to safely execute and parse JSON API calls without throwing on HTML/text errors
  const safeApiPost = async (
    endpoint: string,
    body: any
  ): Promise<{ ok: boolean; data?: any; error?: string; isAuthError?: boolean; status?: number }> => {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(body),
      });
      return await parseApiResponse(res);
    } catch (err: any) {
      return {
        ok: false,
        error: err.message || '無法連線至後端伺服器，請稍後再試。',
        isAuthError: false,
      };
    }
  };

  // Helper to run AI Summary via async job queue (prevents 502/504 timeouts during upstream model cascade)
  const safeApiPostSummary = async (
    body: any,
    onStageUpdate?: (stage: string, elapsedSec?: number) => void
  ): Promise<{ ok: boolean; data?: any; error?: string; isAuthError?: boolean; status?: number }> => {
    try {
      const submitRes = await fetch('/api/summarize-job', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(body),
      });

      if (submitRes.status === 404) {
        return await safeApiPost('/api/summarize', body);
      }

      const submitParsed = await parseApiResponse(submitRes);
      if (!submitParsed.ok) {
        return submitParsed;
      }

      const jobId: string | undefined = submitParsed.data?.jobId;
      if (!jobId) {
        return submitParsed;
      }

      if (submitParsed.data?.stage) {
        onStageUpdate?.(submitParsed.data.stage, 0);
      }

      const startMs = Date.now();
      const maxWaitMs = 240_000;
      let consecutiveErrors = 0;

      while (Date.now() - startMs < maxWaitMs) {
        await new Promise((r) => setTimeout(r, 1500));
        try {
          const pollRes = await fetch(`/api/summarize-job/${encodeURIComponent(jobId)}`, {
            method: 'GET',
            cache: 'no-store',
          });

          if (pollRes.status === 404) {
            return await safeApiPost('/api/summarize', body);
          }

          if (pollRes.status === 502 || pollRes.status === 503 || pollRes.status === 504 || pollRes.status === 429) {
            consecutiveErrors++;
            if (consecutiveErrors <= 6) {
              await new Promise((r) => setTimeout(r, Math.min(4000, consecutiveErrors * 1000)));
              continue;
            }
            return { ok: false, status: pollRes.status, error: `查詢摘要進度暫時忙碌 (${pollRes.status})` };
          }

          const pollParsed = await parseApiResponse(pollRes);
          if (!pollParsed.ok) {
            consecutiveErrors++;
            if (consecutiveErrors <= 4 && !pollParsed.isAuthError) continue;
            return pollParsed;
          }

          consecutiveErrors = 0;
          const pollData = pollParsed.data;
          if (pollData?.status === 'processing') {
            if (pollData.stage) onStageUpdate?.(pollData.stage, pollData.elapsedSec);
            continue;
          }
          if (pollData?.status === 'completed') {
            return { ok: true, data: pollData.result, status: 200 };
          }
          if (pollData?.status === 'failed') {
            return {
              ok: false,
              error: pollData.error || 'AI 摘要生成失敗',
              isAuthError: Boolean(pollData.isAuthError),
              status: pollData.httpStatus || 500,
            };
          }
        } catch (pollErr: any) {
          consecutiveErrors++;
          if (consecutiveErrors <= 6) {
            await new Promise((r) => setTimeout(r, Math.min(4000, consecutiveErrors * 1000)));
            continue;
          }
          return { ok: false, error: pollErr?.message || '查詢摘要進度時網路中斷' };
        }
      }

      return { ok: false, status: 504, error: '摘要生成等待逾時，請稍後點擊「依最新字幕重新同步摘要」' };
    } catch (err: any) {
      return {
        ok: false,
        error: err.message || '無法連線至後端伺服器，請稍後再試。',
        isAuthError: false,
      };
    }
  };

  // Helper to run Batched Subtitle Translation via async job queue
  const safeApiPostTranslation = async (
    body: any,
    onStageUpdate?: (stage: string, elapsedSec?: number) => void
  ): Promise<{ ok: boolean; data?: any; error?: string; isAuthError?: boolean; status?: number }> => {
    try {
      const submitRes = await fetch('/api/translate-job', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(body),
      });

      if (submitRes.status === 404) {
        return await safeApiPost('/api/translate-subtitles', body);
      }

      const submitParsed = await parseApiResponse(submitRes);
      if (!submitParsed.ok) {
        return submitParsed;
      }

      const jobId: string | undefined = submitParsed.data?.jobId;
      if (!jobId) {
        return submitParsed;
      }

      if (submitParsed.data?.stage) {
        onStageUpdate?.(submitParsed.data.stage, 0);
      }

      const startMs = Date.now();
      const maxWaitMs = 600_000;
      let consecutiveErrors = 0;

      while (Date.now() - startMs < maxWaitMs) {
        await new Promise((r) => setTimeout(r, 1500));
        try {
          const pollRes = await fetch(`/api/translate-job/${encodeURIComponent(jobId)}`, {
            method: 'GET',
            cache: 'no-store',
          });

          if (pollRes.status === 404) {
            return await safeApiPost('/api/translate-subtitles', body);
          }

          if (pollRes.status === 502 || pollRes.status === 503 || pollRes.status === 504 || pollRes.status === 429) {
            consecutiveErrors++;
            if (consecutiveErrors <= 6) {
              await new Promise((r) => setTimeout(r, Math.min(4000, consecutiveErrors * 1000)));
              continue;
            }
            return { ok: false, status: pollRes.status, error: `查詢翻譯進度暫時忙碌 (${pollRes.status})` };
          }

          const pollParsed = await parseApiResponse(pollRes);
          if (!pollParsed.ok) {
            consecutiveErrors++;
            if (consecutiveErrors <= 4 && !pollParsed.isAuthError) continue;
            return pollParsed;
          }

          consecutiveErrors = 0;
          const pollData = pollParsed.data;
          if (pollData?.status === 'processing') {
            if (pollData.stage) onStageUpdate?.(pollData.stage, pollData.elapsedSec);
            continue;
          }
          if (pollData?.status === 'completed') {
            return { ok: true, data: pollData.result, status: 200 };
          }
          if (pollData?.status === 'failed') {
            return {
              ok: false,
              error: pollData.error || '字幕翻譯失敗',
              isAuthError: Boolean(pollData.isAuthError),
              status: pollData.httpStatus || 500,
            };
          }
        } catch (pollErr: any) {
          consecutiveErrors++;
          if (consecutiveErrors <= 6) {
            await new Promise((r) => setTimeout(r, Math.min(4000, consecutiveErrors * 1000)));
            continue;
          }
          return { ok: false, error: pollErr?.message || '查詢翻譯進度時網路中斷' };
        }
      }

      return { ok: false, status: 504, error: '字幕翻譯等待逾時，請稍後於翻譯分頁重試。' };
    } catch (err: any) {
      return {
        ok: false,
        error: err.message || '無法連線至後端伺服器，請稍後再試。',
        isAuthError: false,
      };
    }
  };

  // Helper to upload large audio files (>14 MB) in 8 MB chunks for server assembly & Gemini Files API
  const uploadLargeFileInChunks = async (
    file: Blob,
    fileName: string,
    mimeType: string,
    onProgress?: (percent: number, currentChunk: number, totalChunks: number) => void
  ): Promise<{ ok: boolean; uploadId?: string; error?: string }> => {
    const CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB chunks (well below Cloud Run 32 MB limit)
    const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_BYTES));
    const uploadId = `up_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

    for (let i = 0; i < totalChunks; i++) {
      const start = i * CHUNK_BYTES;
      const end = Math.min(file.size, start + CHUNK_BYTES);
      const chunkBlob = file.slice(start, end);

      const qs = new URLSearchParams({
        uploadId,
        chunkIndex: String(i),
        totalChunks: String(totalChunks),
        fileName,
        mimeType: mimeType || 'audio/mp3',
      });

      const headers = getRequestHeaders();
      headers['Content-Type'] = 'application/octet-stream';

      let ok = false;
      let lastErr = '';
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const res = await fetch(`/api/upload-chunk?${qs.toString()}`, {
            method: 'POST',
            headers,
            body: chunkBlob,
          });
          const parsed = await parseApiResponse(res);
          if (parsed.ok) {
            ok = true;
            break;
          }
          lastErr = parsed.error || `分片 ${i + 1} 上傳失敗`;
        } catch (err: any) {
          lastErr = err?.message || '網路錯誤';
        }
        if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 1200));
      }

      if (!ok) {
        return { ok: false, error: lastErr || `大檔分片 ${i + 1}/${totalChunks} 上傳失敗` };
      }

      const pct = Math.round(((i + 1) / totalChunks) * 100);
      onProgress?.(pct, i + 1, totalChunks);
    }

    return { ok: true, uploadId };
  };

  // Helper to submit JSON-based async transcribe jobs (Gemini Files API uploadId or Agent Platform GCS URI)
  const safeApiPostTranscribeJson = async (
    body: Record<string, any>,
    onStageUpdate?: (stage: string, elapsedSec?: number) => void
  ): Promise<{ ok: boolean; data?: any; error?: string; isAuthError?: boolean; status?: number }> => {
    try {
      const submitRes = await fetch('/api/transcribe-job', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(body),
      });
      const submitParsed = await parseApiResponse(submitRes);
      if (!submitParsed.ok) return submitParsed;

      const jobId: string | undefined = submitParsed.data?.jobId;
      if (!jobId) return submitParsed;
      if (submitParsed.data?.stage) onStageUpdate?.(submitParsed.data.stage, 0);

      const pollStartMs = Date.now();
      const maxPollWaitMs = 900_000; // 15 min wait ceiling for multi-hour Files API / GCS recordings
      let consecutivePollErrors = 0;

      while (Date.now() - pollStartMs < maxPollWaitMs) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        try {
          const pollRes = await fetch(`/api/transcribe-job/${encodeURIComponent(jobId)}`, {
            method: 'GET',
            cache: 'no-store',
          });
          if (pollRes.status === 502 || pollRes.status === 503 || pollRes.status === 504 || pollRes.status === 429) {
            consecutivePollErrors++;
            if (consecutivePollErrors <= 8) {
              await new Promise((r) => setTimeout(r, Math.min(4000, consecutivePollErrors * 1000)));
              continue;
            }
            return { ok: false, status: pollRes.status, error: `伺服器輪詢暫時忙碌 (${pollRes.status})` };
          }
          const pollParsed = await parseApiResponse(pollRes);
          if (!pollParsed.ok) {
            consecutivePollErrors++;
            if (consecutivePollErrors <= 4 && !pollParsed.isAuthError) continue;
            return pollParsed;
          }
          consecutivePollErrors = 0;
          const pollData = pollParsed.data;
          if (pollData?.status === 'processing') {
            if (pollData.stage) onStageUpdate?.(pollData.stage, pollData.elapsedSec);
            continue;
          }
          if (pollData?.status === 'completed') {
            return { ok: true, data: pollData.result, status: 200 };
          }
          if (pollData?.status === 'failed') {
            return {
              ok: false,
              error: pollData.error || '語音轉錄失敗',
              isAuthError: Boolean(pollData.isAuthError),
              status: pollData.httpStatus || 500,
            };
          }
        } catch (pollErr: any) {
          consecutivePollErrors++;
          if (consecutivePollErrors <= 8) {
            await new Promise((r) => setTimeout(r, Math.min(4000, consecutivePollErrors * 1000)));
            continue;
          }
          return { ok: false, error: pollErr?.message || '查詢轉錄進度時網路中斷' };
        }
      }
      return { ok: false, status: 504, error: '長音訊轉錄等待逾時，請改用分段模式重試。' };
    } catch (err: any) {
      return { ok: false, error: err?.message || '無法連線至後端伺服器' };
    }
  };

  // Helper to upload raw binary audio Blob via async job queue (eliminates Cloud Run / proxy 502/504 timeouts)
  const safeApiPostAudio = async (
    audioBlob: Blob,
    params: {
      mimeType: string;
      languageHint?: string;
      offsetSeconds?: number;
      audioDuration?: number;
      generateSummary?: boolean;
      enableDiarization?: boolean;
      fileName?: string;
      customVocabulary?: string[];
    },
    onStageUpdate?: (stage: string, elapsedSec?: number) => void
  ): Promise<{ ok: boolean; data?: any; error?: string; isAuthError?: boolean; status?: number }> => {
    const qs = new URLSearchParams();
    if (params.mimeType) qs.set('mimeType', params.mimeType);
    if (params.languageHint) qs.set('languageHint', params.languageHint);
    if (typeof params.offsetSeconds === 'number') qs.set('offsetSeconds', String(params.offsetSeconds));
    if (typeof params.audioDuration === 'number') qs.set('audioDuration', String(params.audioDuration));
    if (typeof params.generateSummary === 'boolean') qs.set('generateSummary', String(params.generateSummary));
    if (typeof params.enableDiarization === 'boolean') qs.set('enableDiarization', String(params.enableDiarization));
    if (params.fileName) qs.set('fileName', params.fileName);

    const buildUploadHeaders = () => {
      const headers = getRequestHeaders();
      headers['Content-Type'] = 'application/octet-stream';
      if (params.customVocabulary && params.customVocabulary.length > 0) {
        headers['x-custom-vocabulary'] = encodeURIComponent(params.customVocabulary.join('\n'));
      }
      return headers;
    };

    const runSyncFallback = async () => {
      try {
        onStageUpdate?.('正在進行語音辨識與逐字時間軸對齊...');
        const syncRes = await fetch(`/api/transcribe?${qs.toString()}`, {
          method: 'POST',
          headers: buildUploadHeaders(),
          body: audioBlob,
        });
        return await parseApiResponse(syncRes);
      } catch (err: any) {
        return {
          ok: false,
          error: err.message || '音訊上傳失敗或網路中斷，請稍後再試。',
          isAuthError: false,
        };
      }
    };

    try {
      const submitRes = await fetch(`/api/transcribe-job?${qs.toString()}`, {
        method: 'POST',
        headers: buildUploadHeaders(),
        body: audioBlob,
      });

      if (submitRes.status === 404) {
        return await runSyncFallback();
      }

      const submitParsed = await parseApiResponse(submitRes);
      if (!submitParsed.ok) {
        return submitParsed;
      }

      const jobId: string | undefined = submitParsed.data?.jobId;
      if (!jobId) {
        return submitParsed;
      }

      if (submitParsed.data?.stage) {
        onStageUpdate?.(submitParsed.data.stage, 0);
      }

      const pollStartMs = Date.now();
      const maxPollWaitMs = 360_000; // 6 minutes safety ceiling per chunk
      let consecutivePollErrors = 0;

      while (Date.now() - pollStartMs < maxPollWaitMs) {
        await new Promise((resolve) => setTimeout(resolve, 1500));

        try {
          const pollRes = await fetch(`/api/transcribe-job/${encodeURIComponent(jobId)}`, {
            method: 'GET',
            cache: 'no-store',
          });

          // If a multi-instance deployment routed the poll to another instance without this job, fallback cleanly
          if (pollRes.status === 404) {
            return await runSyncFallback();
          }

          if (pollRes.status === 502 || pollRes.status === 503 || pollRes.status === 504 || pollRes.status === 429) {
            consecutivePollErrors++;
            if (consecutivePollErrors <= 6) {
              await new Promise((resolve) => setTimeout(resolve, Math.min(4000, consecutivePollErrors * 1000)));
              continue;
            }
            return {
              ok: false,
              status: pollRes.status,
              error: `伺服器輪詢暫時忙碌 (${pollRes.status})，請稍後再試。`,
              isAuthError: false,
            };
          }

          const pollParsed = await parseApiResponse(pollRes);
          if (!pollParsed.ok) {
            consecutivePollErrors++;
            if (consecutivePollErrors <= 4 && !pollParsed.isAuthError) {
              continue;
            }
            return pollParsed;
          }

          consecutivePollErrors = 0;
          const pollData = pollParsed.data;

          if (pollData?.status === 'processing') {
            if (pollData.stage) {
              onStageUpdate?.(pollData.stage, pollData.elapsedSec);
            }
            continue;
          }

          if (pollData?.status === 'completed') {
            return {
              ok: true,
              data: pollData.result,
              status: 200,
            };
          }

          if (pollData?.status === 'failed') {
            return {
              ok: false,
              error: pollData.error || '語音轉錄失敗',
              isAuthError: Boolean(pollData.isAuthError),
              status: pollData.httpStatus || 500,
            };
          }
        } catch (pollErr: any) {
          consecutivePollErrors++;
          if (consecutivePollErrors <= 6) {
            await new Promise((resolve) => setTimeout(resolve, Math.min(4000, consecutivePollErrors * 1000)));
            continue;
          }
          return {
            ok: false,
            error: pollErr?.message || '查詢轉錄進度時網路中斷，請稍後再試。',
            isAuthError: false,
          };
        }
      }

      return {
        ok: false,
        status: 504,
        error: '單一音訊片段轉錄等待逾時，請調小「音訊切割單位長度」後再試。',
        isAuthError: false,
      };
    } catch (err: any) {
      return {
        ok: false,
        error: err.message || '音訊上傳失敗或網路中斷，請稍後再試。',
        isAuthError: false,
      };
    }
  };

  const loadProjects = async () => {
    try {
      const list = await getAllProjects();
      setProjects(list);
    } catch (err) {
      console.error('Error loading projects:', err);
    }
  };

  // Open a project in Studio Detail View
  const handleOpenProject = async (project: TranscriptionProject) => {
    setSelectedProject(project);
    try {
      const blob = await getAudioBlob(project.id);
      setActiveAudioBlob(blob);
    } catch {
      setActiveAudioBlob(null);
    }
    setCurrentView('detail');
  };

  // Delete single project
  const handleDeleteProject = async (id: string) => {
    await deleteProjectFromDB(id);
    await loadProjects();
    if (selectedProject?.id === id) {
      setSelectedProject(null);
      setCurrentView('dashboard');
    }
  };

  // Batch delete multiple projects
  const handleDeleteMultipleProjects = async (ids: string[]) => {
    if (!ids || ids.length === 0) return;
    await deleteMultipleProjectsFromDB(ids);
    await loadProjects();
    if (selectedProject && ids.includes(selectedProject.id)) {
      setSelectedProject(null);
      setCurrentView('dashboard');
    }
  };

  // Clear all projects
  const handleClearAllProjects = async () => {
    await clearAllProjectsFromDB();
    await loadProjects();
    setSelectedProject(null);
    setCurrentView('dashboard');
  };

  // Update existing project
  const handleUpdateProject = async (updated: TranscriptionProject) => {
    setSelectedProject(updated);
    await saveProjectToDB(updated);
    await loadProjects();
  };

  // ---------------- TRANSCRIPTION PIPELINE ----------------

  const handleStartProcessing = async (config: {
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
  }) => {
    const {
      audioFile,
      gcsUri,
      fileName,
      mimeType,
      duration,
      languageHint,
      targetTranslationLang,
      generateSummary,
      enableDiarization,
      chunkDurationMinutes = 0,
      customVocabulary,
    } = config;

    const isAgentPlatform = apiConfig.platform === 'agent_platform';
    const isGcsMode = Boolean(gcsUri);
    const isVideo = !isGcsMode && Boolean(audioFile && (isVideoFile(audioFile) || isVideoFile(fileName)));
    const isCompressed = !isGcsMode && !isVideo && Boolean(audioFile && isCompressedAudioFile(audioFile, fileName));
    const INLINE_LIMIT_BYTES = 14 * 1024 * 1024;

    // Determine effective transport strategy
    const forcedDiarizationChunking = !isGcsMode && enableDiarization && duration > 890;
    const isSmartFullMode = !chunkDurationMinutes || chunkDurationMinutes <= 0;
    const effectiveChunkMin = forcedDiarizationChunking
      ? Math.min(14, isSmartFullMode ? 14 : chunkDurationMinutes)
      : isSmartFullMode
      ? 14
      : Math.min(14, chunkDurationMinutes);
    const chunkDurationSec = Math.max(30, Math.round(effectiveChunkMin * 60));

    // When do we use Files API vs Chunking vs Inline Compressed?
    const useFilesApiFullFile =
      !isGcsMode &&
      !isAgentPlatform &&
      !forcedDiarizationChunking &&
      isSmartFullMode &&
      Boolean(audioFile && (audioFile.size > INLINE_LIMIT_BYTES || isVideo));

    const shouldChunk =
      !isGcsMode &&
      !useFilesApiFullFile &&
      (forcedDiarizationChunking ||
        (!isSmartFullMode && duration > chunkDurationMinutes * 60) ||
        Boolean(audioFile && isAgentPlatform && audioFile.size > INLINE_LIMIT_BYTES));

    setIsProcessing(true);
    setProcessingFileName(fileName);
    setIsChunkedProcessing(shouldChunk);
    setProcessingError(null);
    setCurrentStepIndex(0);

    // Build initial steps dynamically for the chosen route
    const initialSteps: ProcessingStep[] = [
      {
        id: 'inspect',
        label: isGcsMode ? 'GCS 雲端路徑檢查' : '檔案長度偵測與傳輸路由分析',
        status: 'in_progress',
        detail: isGcsMode
          ? `目標路徑：${gcsUri}`
          : `長度約 ${Math.round(duration)} 秒${isVideo ? '（視訊檔）' : ''}${
              forcedDiarizationChunking
                ? ' · 開啟人聲標註且 >15 分鐘，將自動切為 ≤14 分鐘並統整跨段講者'
                : useFilesApiFullFile
                ? ' · 智慧整檔模式（Gemini Files API 直傳）'
                : shouldChunk
                ? ` · 分段模式（每段 ${effectiveChunkMin} 分鐘）`
                : isCompressed
                ? ' · 保留原始壓縮格式直傳'
                : ' · 單段直接辨識'
            }`,
      },
      ...(isVideo
        ? [
            {
              id: 'extract_audio',
              label: 'MP4 視訊純音軌抽取（排除畫面減少 90% 體積）',
              status: 'waiting' as const,
              detail: 'Web Audio 正在解碼並分離視訊與純音訊軌道',
            },
          ]
        : []),
      ...(useFilesApiFullFile
        ? [
            {
              id: 'upload_files_api',
              label: '大檔分片上傳至伺服器並提交 Gemini Files API',
              status: 'waiting' as const,
              detail: '以 8 MB 安全分片組裝後轉交 Gemini Files API（支援最高 2 GB / 8 小時）',
            },
          ]
        : []),
      ...(shouldChunk
        ? [
            {
              id: 'slice',
              label: forcedDiarizationChunking
                ? `靜音切點分段（≤${effectiveChunkMin} 分鐘，符合人聲標註上限）`
                : `音訊智能分段切割（每段 ${effectiveChunkMin} 分鐘）`,
              status: 'waiting' as const,
              detail: '尋找靜音谷底進行無損分段，避免切斷單字',
            },
          ]
        : []),
      {
        id: 'transcribe',
        label: 'Gemini Transcribe 1 語音辨識與逐字時間軸對齊',
        status: 'waiting',
        detail: enableDiarization
          ? '原生逐字時間戳 ＋ 人聲標註（說話者分離）'
          : '原生逐字時間戳直接組裝 SRT 字幕（必要時自動切換 3.5 + VAD 備援）',
      },
      ...(shouldChunk && enableDiarization
        ? [
            {
              id: 'reconcile_speakers',
              label: 'AI 跨段講者編號統整（Gemini Helium）',
              status: 'waiting' as const,
              detail: '比對各段語境與交界對話，確保全片講者編號一致',
            },
          ]
        : []),
      {
        id: 'summary',
        label: 'AI 核心摘要、重點與主題章節萃取',
        status: 'waiting',
        detail: '產出純文字執行摘要、核心要點與帶時間戳主題章節',
      },
      ...(targetTranslationLang
        ? [
            {
              id: 'translate',
              label: `多語言字幕翻譯 (${SUPPORTED_LANGUAGES.find((l) => l.code === targetTranslationLang)?.name || targetTranslationLang})`,
              status: 'waiting' as const,
              detail: '1:1 錨點鎖定翻譯與時間軸精準對齊',
            },
          ]
        : []),
    ];

    setProcessingSteps(initialSteps);

    const updateStep = (
      stepId: string,
      status: 'waiting' | 'in_progress' | 'completed' | 'error',
      detail?: string
    ) => {
      setProcessingSteps((prev) =>
        prev.map((s) => (s.id === stepId ? { ...s, status, detail: detail || s.detail } : s))
      );
    };

    try {
      // Step 1: Complete Inspect
      updateStep('inspect', 'completed');
      let stepIdx = 1;
      setCurrentStepIndex(stepIdx);

      let workingAudioFile: File | Blob | undefined = audioFile;
      let workingDuration = duration;
      let workingMimeType = mimeType;

      // Video Extraction Step
      if (isVideo && workingAudioFile) {
        updateStep('extract_audio', 'in_progress', '正在從視訊檔案中分離純音軌並封裝為 16kHz WAV...');
        const extracted = await extractAudioFromVideo(workingAudioFile, (_pct, msg) => {
          updateStep('extract_audio', 'in_progress', msg);
        });
        workingAudioFile = extracted.audioBlob;
        workingDuration = extracted.duration;
        workingMimeType = 'audio/wav';
        updateStep(
          'extract_audio',
          'completed',
          `成功抽取音訊！純音訊時長 ${Math.round(workingDuration)} 秒，已完全排除影像畫面`
        );
        stepIdx++;
        setCurrentStepIndex(stepIdx);
      }

      const projectId = `proj_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      let allSegments: any[] = [];
      let combinedTranscript = '';
      let finalSummary: any = null;
      let chunksMeta: AudioChunkMeta[] = [];
      let usedEngine: string | undefined;
      let transportModeUsed: TranscriptionProject['transportMode'] = isGcsMode
        ? 'gcs_uri'
        : useFilesApiFullFile
        ? 'files_api'
        : shouldChunk
        ? 'chunked_wav'
        : isCompressed
        ? 'inline_compressed'
        : 'chunked_wav';

      if (isGcsMode && gcsUri) {
        // ---------------- ROUTE 1: Gemini Platform GCS URI Direct Transcription ----------------
        updateStep('transcribe', 'in_progress', `正在透過 Gemini Platform 直接讀取 ${gcsUri}...`);
        const apiResult = await safeApiPostTranscribeJson(
          {
            gcsUri,
            mimeType: workingMimeType,
            languageHint,
            audioDuration: workingDuration,
            generateSummary: false,
            enableDiarization,
            fileName,
            customVocabulary,
          },
          (stage, elapsedSec) => {
            const timeHint = typeof elapsedSec === 'number' && elapsedSec > 0 ? ` (${elapsedSec}s)` : '';
            updateStep('transcribe', 'in_progress', `${stage}${timeHint}`);
          }
        );

        if (!apiResult.ok) {
          if (apiResult.isAuthError) setIsApiSettingsOpen(true);
          throw new Error(apiResult.error || 'GCS 雲端路徑轉錄失敗');
        }

        const data = apiResult.data;
        usedEngine = data.engineUsed;
        transportModeUsed = 'gcs_uri';
        combinedTranscript = data.fullTranscript || '';
        allSegments = data.segments || [];
        finalSummary = data.summary;
        if (allSegments.length > 0 && workingDuration <= 0) {
          workingDuration = Math.ceil(allSegments[allSegments.length - 1].end || 0);
        }
        updateStep('transcribe', 'completed', `GCS 雲端整檔轉錄完成，產出 ${allSegments.length} 條 SRT 字幕句`);
      } else if (useFilesApiFullFile && workingAudioFile) {
        // ---------------- ROUTE 2: Google AI Studio Chunked Upload -> Gemini Files API Single Call ----------------
        updateStep('upload_files_api', 'in_progress', '正在以 8 MB 分片上傳至伺服器...');
        const upRes = await uploadLargeFileInChunks(
          workingAudioFile,
          fileName,
          workingMimeType || workingAudioFile.type || 'audio/mp3',
          (pct, cur, total) => {
            updateStep('upload_files_api', 'in_progress', `分片上傳至伺服器：${cur}/${total} 片 (${pct}%)`);
          }
        );
        if (!upRes.ok || !upRes.uploadId) {
          throw new Error(upRes.error || '大檔分片上傳失敗');
        }
        updateStep('upload_files_api', 'completed', '大檔組裝完成，已移交 Gemini Files API');
        stepIdx++;
        setCurrentStepIndex(stepIdx);

        updateStep('transcribe', 'in_progress', '正在透過 Gemini Files API 進行整檔原生逐字辨識...');
        const apiResult = await safeApiPostTranscribeJson(
          {
            uploadedFileId: upRes.uploadId,
            mimeType: workingMimeType || workingAudioFile.type || 'audio/mp3',
            languageHint,
            audioDuration: workingDuration,
            generateSummary: false,
            enableDiarization,
            fileName,
            customVocabulary,
          },
          (stage, elapsedSec) => {
            const timeHint = typeof elapsedSec === 'number' && elapsedSec > 0 ? ` (${elapsedSec}s)` : '';
            updateStep('transcribe', 'in_progress', `${stage}${timeHint}`);
          }
        );

        if (!apiResult.ok) {
          if (apiResult.isAuthError) setIsApiSettingsOpen(true);
          throw new Error(apiResult.error || 'Files API 整檔轉錄失敗');
        }

        const data = apiResult.data;
        usedEngine = data.engineUsed;
        transportModeUsed = data.transportMode || 'files_api';
        combinedTranscript = data.fullTranscript || '';
        allSegments = data.segments || [];
        finalSummary = data.summary;
        updateStep(
          'transcribe',
          'completed',
          `Files API 單次整檔轉錄完成（${data.nativeWordCount ? `${data.nativeWordCount} 詞，` : ''}共 ${allSegments.length} 條字幕）`
        );
      } else if (shouldChunk && workingAudioFile) {
        // ---------------- ROUTE 3: Silence-Aligned Chunking (+ AI Cross-Segment Speaker Reconciliation) ----------------
        updateStep('slice', 'in_progress', `正在尋找靜音切點並分段切割（每段 ≤${effectiveChunkMin} 分鐘）...`);
        const slices = await sliceAudioFile(workingAudioFile, chunkDurationSec, (pct, cur, total) => {
          setChunkProgress({ current: cur, total });
          updateStep('slice', 'in_progress', `正在切割片段 ${cur} / ${total} (${pct}%)`);
        });

        updateStep('slice', 'completed', `成功完成 ${slices.length} 個靜音切點片段（每段 ≤${effectiveChunkMin} 分鐘）`);
        stepIdx++;
        setCurrentStepIndex(stepIdx);

        updateStep('transcribe', 'in_progress', `正在轉錄片段 1 / ${slices.length}...`);

        let globalSegmentId = 1;
        const chunkSegmentGroups: Array<{
          chunkIndex: number;
          startSec: number;
          endSec: number;
          segments: any[];
        }> = [];

        for (let i = 0; i < slices.length; i++) {
          const slice = slices[i];
          setChunkProgress({ current: i + 1, total: slices.length });
          updateStep(
            'transcribe',
            'in_progress',
            `正在上傳並轉錄片段 ${i + 1} / ${slices.length} (時間戳: ${Math.round(slice.startSec)}s ~ ${Math.round(slice.endSec)}s)...`
          );

          if (i > 0) {
            await new Promise((resolve) => setTimeout(resolve, 800));
          }

          let apiResult: any = null;
          let chunkAttempt = 0;
          const maxChunkAttempts = 3;

          while (chunkAttempt < maxChunkAttempts) {
            chunkAttempt++;
            apiResult = await safeApiPostAudio(
              slice.blob,
              {
                mimeType: 'audio/wav',
                languageHint,
                offsetSeconds: slice.startSec,
                audioDuration: slice.duration,
                generateSummary: false,
                enableDiarization,
                fileName,
                customVocabulary,
              },
              (stage, elapsedSec) => {
                const timeHint = typeof elapsedSec === 'number' && elapsedSec > 0 ? ` (${elapsedSec}s)` : '';
                updateStep('transcribe', 'in_progress', `片段 ${i + 1} / ${slices.length}：${stage}${timeHint}`);
              }
            );

            if (apiResult.ok) break;
            if (apiResult.isAuthError) {
              setIsApiSettingsOpen(true);
              throw new Error(`片段 ${i + 1} 授權未通過: ${apiResult.error || '請確認 API 金鑰是否有效且具備存取權限'}`);
            }
            if (apiResult.status === 413) {
              throw new Error(`片段 ${i + 1} 轉錄失敗: ${apiResult.error}`);
            }
            if (chunkAttempt < maxChunkAttempts) {
              const waitTime = chunkAttempt * 2000;
              updateStep(
                'transcribe',
                'in_progress',
                `片段 ${i + 1} 暫時忙碌，將於 ${waitTime / 1000} 秒後自動重試 (第 ${chunkAttempt}/${maxChunkAttempts} 次)...`
              );
              await new Promise((resolve) => setTimeout(resolve, waitTime));
            }
          }

          if (!apiResult || !apiResult.ok) {
            throw new Error(`片段 ${i + 1} 轉錄失敗: ${apiResult?.error || '伺服器無回應'}`);
          }

          const data = apiResult.data;
          if (data.engineUsed) usedEngine = data.engineUsed;
          combinedTranscript += (combinedTranscript ? '\n\n' : '') + (data.fullTranscript || '');

          const remappedSegments = (data.segments || []).map((seg: any) => ({
            ...seg,
            id: globalSegmentId++,
            _chunkIndex: i,
          }));

          allSegments.push(...remappedSegments);
          chunkSegmentGroups.push({
            chunkIndex: i,
            startSec: slice.startSec,
            endSec: slice.endSec,
            segments: remappedSegments,
          });

          chunksMeta.push({
            chunkIndex: i,
            totalChunks: slices.length,
            startSeconds: slice.startSec,
            endSeconds: slice.endSec,
            durationSeconds: slice.duration,
            status: 'completed',
          });

          if (!finalSummary && data.summary) {
            finalSummary = data.summary;
          }
        }

        const engineSummaryText =
          usedEngine === 'gemini-transcribe-1'
            ? 'Gemini Transcribe 1 原生逐字時間戳'
            : usedEngine === 'gemini-3.5-transcribe-vad'
            ? '備援引擎 Gemini 3.5 Transcribe + VAD 短窗'
            : 'Gemini 語音引擎';
        updateStep('transcribe', 'completed', `全體 ${slices.length} 個片段轉錄完成（${engineSummaryText}，共 ${allSegments.length} 條字幕）`);

        // Cross-segment AI Speaker Reconciliation when diarization is enabled across >1 chunks
        if (enableDiarization && chunkSegmentGroups.length > 1) {
          stepIdx++;
          setCurrentStepIndex(stepIdx);
          updateStep('reconcile_speakers', 'in_progress', 'Gemini Helium 正在比對跨段講者語境與交界對話...');
          const recRes = await safeApiPost('/api/reconcile-speakers', {
            chunks: chunkSegmentGroups.map((g) => ({
              chunkIndex: g.chunkIndex,
              startSec: g.startSec,
              endSec: g.endSec,
              segments: g.segments.map((s) => ({
                id: s.id,
                start: s.start,
                end: s.end,
                speaker: s.speaker,
                text: s.text,
              })),
            })),
            languageHint,
          });

          if (recRes.ok && Array.isArray(recRes.data?.mappings) && recRes.data.mappings.length > 0) {
            const mapLookup = new Map<string, string>();
            for (const m of recRes.data.mappings) {
              mapLookup.set(`${m.chunkIndex}::${String(m.rawSpeaker || '').trim()}`, String(m.unifiedSpeaker || '').trim());
            }
            const uniqueUnified = new Set<string>();
            allSegments = allSegments.map((seg) => {
              const key = `${seg._chunkIndex}::${String(seg.speaker || '').trim()}`;
              const unified = mapLookup.get(key) || seg.speaker;
              if (unified) uniqueUnified.add(unified);
              const { _chunkIndex, ...cleanSeg } = seg;
              return { ...cleanSeg, speaker: unified };
            });
            updateStep(
              'reconcile_speakers',
              'completed',
              `跨段講者統整完成（共識別 ${uniqueUnified.size} 位一致講者，模型：${recRes.data.modelUsed || 'gemini-helium'}）`
            );
          } else {
            allSegments = allSegments.map(({ _chunkIndex, ...cleanSeg }) => cleanSeg);
            updateStep('reconcile_speakers', 'completed', '已保留各段原始講者標籤');
          }
        } else {
          allSegments = allSegments.map(({ _chunkIndex, ...cleanSeg }) => cleanSeg);
        }
      } else if (workingAudioFile) {
        // ---------------- ROUTE 4: Direct Inline (Preserve Compressed Audio OR Adaptive WAV <= 14 MB) ----------------
        updateStep('transcribe', 'in_progress', 'Gemini Transcribe 1 正在進行語音轉錄與逐字時間戳對齊...');
        let payloadBlob: Blob = workingAudioFile;
        let payloadMime: string = workingMimeType || workingAudioFile.type || 'audio/mp3';

        if (isCompressed && workingAudioFile.size <= INLINE_LIMIT_BYTES) {
          // Keep original compact MP3/M4A/AAC/OGG/WebM without 10x WAV expansion!
          transportModeUsed = 'inline_compressed';
        } else {
          const optimized = await optimizeAudioFile(workingAudioFile);
          payloadBlob = optimized.blob;
          payloadMime = optimized.mimeType;
        }

        let apiResult: any = null;
        let singleAttempt = 0;
        const maxSingleAttempts = 3;

        while (singleAttempt < maxSingleAttempts) {
          singleAttempt++;
          apiResult = await safeApiPostAudio(
            payloadBlob,
            {
              mimeType: payloadMime,
              languageHint,
              offsetSeconds: 0,
              audioDuration: workingDuration,
              generateSummary: false,
              enableDiarization,
              fileName,
              customVocabulary,
            },
            (stage, elapsedSec) => {
              const timeHint = typeof elapsedSec === 'number' && elapsedSec > 0 ? ` (${elapsedSec}s)` : '';
              updateStep('transcribe', 'in_progress', `${stage}${timeHint}`);
            }
          );

          if (apiResult.ok) break;
          if (apiResult.isAuthError) {
            setIsApiSettingsOpen(true);
            throw new Error(apiResult.error || 'API 授權未通過');
          }
          if (apiResult.status === 413) {
            throw new Error(apiResult.error || '音訊檔案超過上限');
          }
          if (singleAttempt < maxSingleAttempts) {
            const waitTime = singleAttempt * 2000;
            updateStep(
              'transcribe',
              'in_progress',
              `伺服器暫時忙碌，將於 ${waitTime / 1000} 秒後自動重試 (第 ${singleAttempt}/${maxSingleAttempts} 次)...`
            );
            await new Promise((resolve) => setTimeout(resolve, waitTime));
          }
        }

        if (!apiResult || !apiResult.ok) {
          throw new Error(apiResult?.error || '語音轉錄失敗');
        }

        const data = apiResult.data;
        usedEngine = data.engineUsed;
        transportModeUsed = data.transportMode || transportModeUsed;
        combinedTranscript = data.fullTranscript || '';
        allSegments = data.segments || [];
        finalSummary = data.summary;

        const singleEngineLabel =
          usedEngine === 'gemini-transcribe-1'
            ? `Gemini Transcribe 1 原生逐字對齊${data.nativeWordCount ? `（${data.nativeWordCount} 詞）` : ''}`
            : usedEngine === 'gemini-3.5-transcribe-vad'
            ? '備援引擎 Gemini 3.5 Transcribe + VAD 短窗對齊'
            : 'Gemini 語音引擎';
        updateStep('transcribe', 'completed', `轉錄完成（${singleEngineLabel}），產出 ${allSegments.length} 條 SRT 字幕句`);
      }

      // Step: Summary (always runs over the COMPLETE assembled timeline via async /api/summarize-job)
      stepIdx++;
      setCurrentStepIndex(stepIdx);
      if (generateSummary && (allSegments.length > 0 || combinedTranscript)) {
        updateStep('summary', 'in_progress', 'Gemini Helium 正在通篇分析核心論點、行動建議與時間軸章節...');
        const sumResult = await safeApiPostSummary(
          {
            transcript: combinedTranscript,
            segments: allSegments,
            customVocabulary,
            language: 'zh-TW',
            fileName,
          },
          (stage, elapsedSec) => {
            const timeHint = typeof elapsedSec === 'number' && elapsedSec > 0 ? ` (${elapsedSec}s)` : '';
            updateStep('summary', 'in_progress', `${stage}${timeHint}`);
          }
        );
        if (sumResult.ok && sumResult.data?.summary) {
          finalSummary = sumResult.data.summary;
          const modelLabel = sumResult.data.modelUsed ? `（${sumResult.data.modelUsed}）` : '';
          updateStep('summary', 'completed', `AI 深度內容摘要與時間軸章節生成完成${modelLabel}`);
        } else {
          finalSummary = null;
          updateStep(
            'summary',
            'completed',
            `摘要模型暫時忙碌（${sumResult.error || '請稍後於專案頁點選「依最新字幕重新同步摘要」'}）`
          );
        }
      } else {
        updateStep('summary', 'completed', generateSummary ? '無可分析的語音文字內容' : '已依設定略過 AI 摘要');
      }

      // Step: Translation if requested (batched async job queue)
      const translationsMap: Record<string, any> = {};
      if (targetTranslationLang) {
        stepIdx++;
        setCurrentStepIndex(stepIdx);
        const langObj = SUPPORTED_LANGUAGES.find((l) => l.code === targetTranslationLang);
        const langName = langObj?.name || targetTranslationLang;
        updateStep('translate', 'in_progress', `正在分批翻譯為 ${langName}（共 ${allSegments.length} 句）...`);

        try {
          const transResult = await safeApiPostTranslation(
            {
              segments: allSegments,
              targetLanguage: targetTranslationLang,
              targetLanguageName: langName,
              customVocabulary,
              fileName,
            },
            (stage, elapsedSec) => {
              const timeHint = typeof elapsedSec === 'number' && elapsedSec > 0 ? ` (${elapsedSec}s)` : '';
              updateStep('translate', 'in_progress', `${stage}${timeHint}`);
            }
          );

          if (transResult.ok && transResult.data) {
            translationsMap[targetTranslationLang] = transResult.data;
            const modelLabel = transResult.data.modelUsed ? `（${transResult.data.modelUsed}）` : '';
            updateStep('translate', 'completed', `已產出 ${langName} 字幕翻譯${modelLabel}`);
          } else {
            updateStep(
              'translate',
              'completed',
              `翻譯暫時未完成（${transResult.error || '可於專案翻譯分頁點擊重新翻譯'}）`
            );
          }
        } catch (transErr) {
          console.warn('Initial translation warning:', transErr);
          updateStep('translate', 'completed', '初始翻譯暫時略過，可於專案翻譯分頁重新觸發');
        }
      }

      // Save Project
      const newProject: TranscriptionProject = {
        id: projectId,
        title: fileName.replace(/\.[^/.]+$/, ''),
        fileName,
        fileSize: workingAudioFile ? workingAudioFile.size : 0,
        mimeType: workingAudioFile?.type || workingMimeType || 'audio/mp3',
        duration: workingDuration,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'completed',
        isChunked: shouldChunk || chunksMeta.length > 1,
        chunkDurationMinutes: shouldChunk ? effectiveChunkMin : undefined,
        chunksMeta: shouldChunk ? chunksMeta : undefined,
        sourceLanguage: languageHint,
        transcriptionEngine: usedEngine,
        customVocabulary: customVocabulary && customVocabulary.length > 0 ? customVocabulary : undefined,
        diarizationEnabled: enableDiarization,
        sourceGcsUri: gcsUri,
        transportMode: transportModeUsed,
        fullTranscript: combinedTranscript,
        segments: allSegments,
        summary: finalSummary,
        translations: translationsMap,
      };

      let savedVideoKey: string | undefined;
      if (isVideo && audioFile && audioFile.size <= 350 * 1024 * 1024) {
        try {
          const vKey = `video_${projectId}`;
          await saveAudioBlob(vKey, audioFile);
          savedVideoKey = vKey;
        } catch {
          // Non-fatal: user can still pick the original video file manually in Dubbing Studio
        }
      }

      const projectWithVideo: TranscriptionProject = savedVideoKey
        ? { ...newProject, sourceVideoKey: savedVideoKey }
        : newProject;

      // Save to IndexedDB
      await saveProjectToDB(projectWithVideo);
      if (workingAudioFile) {
        await saveAudioBlob(projectId, workingAudioFile);
      }
      await loadProjects();

      // Open detail view
      setSelectedProject(projectWithVideo);
      setActiveAudioBlob(workingAudioFile || null);
      setIsProcessing(false);
      setCurrentView('detail');
    } catch (error: any) {
      console.error('Processing pipeline error:', error);
      const errMsg = error.message || '轉錄流程失敗，請檢查音訊或稍後重試。';
      setProcessingError(errMsg);
      if (
        errMsg.includes('API_KEY_SERVICE_BLOCKED') ||
        errMsg.includes('PERMISSION_DENIED') ||
        errMsg.includes('API key') ||
        errMsg.includes('403') ||
        errMsg.includes('401')
      ) {
        setIsApiSettingsOpen(true);
      }
      setIsProcessing(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans selection:bg-indigo-500/30 selection:text-indigo-200">
      {/* Top Navigation */}
      <Navbar
        currentTab={currentView}
        onNavigate={(tab) => setCurrentView(tab)}
        totalProjectsCount={projects.length}
        apiConfig={apiConfig}
        onOpenApiSettings={() => setIsApiSettingsOpen(true)}
      />

      {/* Main Content Area */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {/* Real-time Platform & Endpoint Health Status Bar */}
        {!isProcessing && (
          <PlatformStatusBar
            apiConfig={apiConfig}
            onOpenSettings={() => setIsApiSettingsOpen(true)}
            onUpdateConfig={handleSaveApiConfig}
          />
        )}

        {isProcessing ? (
          <ProcessingView
            fileName={processingFileName}
            isChunked={isChunkedProcessing}
            chunkProgress={chunkProgress}
            steps={processingSteps}
            currentStepIndex={currentStepIndex}
            error={processingError}
            onRetry={() => setIsProcessing(false)}
            onCancel={() => setIsProcessing(false)}
            onOpenApiSettings={() => setIsApiSettingsOpen(true)}
          />
        ) : currentView === 'dashboard' ? (
          <Dashboard
            projects={projects}
            onOpenProject={handleOpenProject}
            onDeleteProject={handleDeleteProject}
            onDeleteMultipleProjects={handleDeleteMultipleProjects}
            onClearAllProjects={handleClearAllProjects}
            onNewTranscription={() => setCurrentView('uploader')}
          />
        ) : currentView === 'uploader' ? (
          <AudioUploader
            onStartProcessing={handleStartProcessing}
            isProcessing={isProcessing}
            apiConfig={apiConfig}
            onOpenApiSettings={() => setIsApiSettingsOpen(true)}
          />
        ) : currentView === 'detail' && selectedProject ? (
          <TranscriptDetailView
            project={selectedProject}
            audioBlob={activeAudioBlob}
            apiConfig={apiConfig}
            onBack={() => setCurrentView('dashboard')}
            onUpdateProject={handleUpdateProject}
            onRetranscribe={
              activeAudioBlob || selectedProject.sourceGcsUri
                ? () => {
                    handleStartProcessing({
                      audioFile: activeAudioBlob || undefined,
                      gcsUri: !activeAudioBlob ? selectedProject.sourceGcsUri : undefined,
                      fileName: selectedProject.fileName,
                      mimeType: activeAudioBlob?.type || selectedProject.mimeType || 'audio/wav',
                      duration: selectedProject.duration,
                      isOver30Minutes: selectedProject.duration > 1800,
                      languageHint: selectedProject.sourceLanguage || 'zh-TW',
                      generateSummary: true,
                      enableDiarization: Boolean(selectedProject.diarizationEnabled),
                      chunkDurationMinutes: selectedProject.chunkDurationMinutes || 0,
                      customVocabulary: selectedProject.customVocabulary,
                    });
                  }
                : undefined
            }
          />
        ) : (
          <Dashboard
            projects={projects}
            onOpenProject={handleOpenProject}
            onDeleteProject={handleDeleteProject}
            onDeleteMultipleProjects={handleDeleteMultipleProjects}
            onClearAllProjects={handleClearAllProjects}
            onNewTranscription={() => setCurrentView('uploader')}
          />
        )}
      </main>

      {/* API Key & Model Settings Modal */}
      <ApiSettingsModal
        isOpen={isApiSettingsOpen}
        onClose={() => setIsApiSettingsOpen(false)}
        apiConfig={apiConfig}
        onSaveConfig={handleSaveApiConfig}
        onClearConfig={handleClearApiConfig}
      />

      {/* Footer */}
      <footer className="border-t border-slate-900 bg-slate-950/80 py-6 text-center text-xs text-slate-500">
        <p>
          AudioScribe & Subtitle Studio · Powered by Gemini Transcribe 1 (Backup: Gemini 3.5 Transcribe + VAD) & Gemini Helium · SRT / VTT / TXT 完整報告匯出
        </p>
      </footer>
    </div>
  );
}
