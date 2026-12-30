import express from 'express';
import path from 'path';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';
import { createServer as createViteServer } from 'vite';
import dotenv from 'dotenv';
import * as OpenCC from 'opencc-js';

dotenv.config();

// Dedicated module-scope v1beta audio client for Voices API and Gemini 3.8 TTS
const defaultAudioAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || '',
  apiVersion: 'v1beta',
  httpOptions: {
    headers: { 'User-Agent': 'aistudio-build' },
  },
});

function getAudioV1BetaClient(platformConfig: PlatformConfig): GoogleGenAI {
  if (platformConfig.platform === 'agent_platform') {
    // Gemini Platform (formerly Vertex AI): uses vertexai: true with apiVersion: 'v1beta1'
    return createGenAIClient(platformConfig).client;
  }
  const customKey = (platformConfig.geminiApiKey || platformConfig.apiKey || '').trim();
  if (!customKey || customKey === (process.env.GEMINI_API_KEY || '').trim()) {
    return defaultAudioAi;
  }
  return new GoogleGenAI({
    apiKey: customKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: { 'User-Agent': 'aistudio-build' },
    },
  });
}

// ---------------- Chunked Large-File Upload Temp Storage (for AI Studio Files API) ----------------
const UPLOAD_TMP_DIR = path.join(os.tmpdir(), 'audioscribe_chunk_uploads');
const UPLOAD_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;
const GCS_URI_REGEX = /^gs:\/\/[a-z0-9][a-z0-9._-]{1,220}\/.+$/i;

interface PendingChunkUpload {
  uploadId: string;
  fileName: string;
  mimeType: string;
  totalChunks: number;
  receivedChunks: Set<number>;
  assembledPath?: string;
  assembledSize?: number;
  ready: boolean;
  createdAt: number;
  updatedAt: number;
}

const pendingUploads = new Map<string, PendingChunkUpload>();

async function ensureUploadTmpDir(): Promise<void> {
  await fsp.mkdir(UPLOAD_TMP_DIR, { recursive: true });
}

function sanitizeUploadId(raw?: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return UPLOAD_ID_REGEX.test(trimmed) ? trimmed : null;
}

async function cleanupPendingUpload(uploadId: string): Promise<void> {
  const safeId = sanitizeUploadId(uploadId);
  if (!safeId) return;
  const record = pendingUploads.get(safeId);
  pendingUploads.delete(safeId);
  try {
    if (record?.assembledPath) {
      await fsp.unlink(record.assembledPath).catch(() => {});
    }
    const maxParts = record?.totalChunks || 0;
    for (let i = 0; i < maxParts; i++) {
      await fsp.unlink(path.join(UPLOAD_TMP_DIR, `${safeId}.part_${i}`)).catch(() => {});
    }
    await fsp.unlink(path.join(UPLOAD_TMP_DIR, `${safeId}.assembled`)).catch(() => {});
  } catch {
    // Ignore cleanup errors
  }
}

function cleanupExpiredUploads(): void {
  const now = Date.now();
  const ttlMs = 25 * 60 * 1000;
  for (const [id, rec] of pendingUploads.entries()) {
    if (now - rec.updatedAt > ttlMs) {
      void cleanupPendingUpload(id);
    }
  }
}

// Deterministic Simplified-to-Traditional Chinese converter (Taiwan Standard)
const s2tw = OpenCC.Converter({ from: 'cn', to: 'tw' });

function isTraditionalChineseHint(hint?: string): boolean {
  if (!hint) return false;
  const h = String(hint).toLowerCase().trim();
  return (
    h === 'zh-tw' ||
    h === 'zh-hk' ||
    h === 'zh-mo' ||
    h.includes('traditional') ||
    h.includes('繁體') ||
    h.includes('正體') ||
    h.includes('台灣') ||
    h.includes('臺灣')
  );
}

function convertSummaryToTrad(sum: any): any {
  if (!sum || typeof sum !== 'object') return sum;
  return {
    ...sum,
    executiveSummary: sum.executiveSummary ? s2tw(sum.executiveSummary) : sum.executiveSummary,
    keyPoints: Array.isArray(sum.keyPoints) ? sum.keyPoints.map((k: string) => s2tw(String(k || ''))) : sum.keyPoints,
    actionItems: Array.isArray(sum.actionItems) ? sum.actionItems.map((a: string) => s2tw(String(a || ''))) : sum.actionItems,
    chapters: Array.isArray(sum.chapters)
      ? sum.chapters.map((c: any) => ({
          ...c,
          title: c.title ? s2tw(String(c.title || '')) : c.title,
          description: c.description ? s2tw(String(c.description || '')) : c.description,
        }))
      : sum.chapters,
    keywords: Array.isArray(sum.keywords) ? sum.keywords.map((kw: string) => s2tw(String(kw || ''))) : sum.keywords,
    toneAndSentiment: sum.toneAndSentiment ? s2tw(String(sum.toneAndSentiment || '')) : sum.toneAndSentiment,
    targetAudience: sum.targetAudience ? s2tw(String(sum.targetAudience || '')) : sum.targetAudience,
  };
}

const app = express();
const PORT = 3000;

// Increase JSON & binary payload limits for audio files
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));
app.use(express.raw({ type: 'application/octet-stream', limit: '30mb' }));

// Strict allowlist of official Google Cloud Vertex AI locations
const ALLOWED_GCP_LOCATIONS = new Set([
  'global',
  'us-central1',
  'us-west1',
  'us-east1',
  'us-east4',
  'asia-east1',
  'asia-northeast1',
  'asia-southeast1',
  'asia-south1',
  'europe-west1',
  'europe-west4',
]);

// Official GCP project ID format: 6-30 chars, lowercase letters, digits, hyphens; starts with letter, ends with letter/digit
const GCP_PROJECT_ID_REGEX = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

function validateGcpLocation(rawLocation?: string): string {
  const loc = (rawLocation || 'global').trim().toLowerCase();
  if (!ALLOWED_GCP_LOCATIONS.has(loc)) {
    const err: any = new Error(
      `不支援的 GCP 部署區域「${rawLocation}」，請選擇官方支援的標準區域（例如 global、us-central1、asia-east1）。`
    );
    err.status = 400;
    throw err;
  }
  return loc;
}

function validateGcpProjectId(rawProjectId?: string): string | undefined {
  if (!rawProjectId || !rawProjectId.trim()) return undefined;
  const projectId = rawProjectId.trim();
  if (!GCP_PROJECT_ID_REGEX.test(projectId)) {
    const err: any = new Error(
      'GCP 專案 ID 格式不正確（僅限 6～30 字元小寫英文字母、數字與連字號，且須以小寫字母開頭）。'
    );
    err.status = 400;
    throw err;
  }
  return projectId;
}

// Interface for Platform Options (strictly official Google endpoints only; caller-controlled proxy URLs are not permitted)
interface PlatformConfig {
  apiKey?: string;
  geminiApiKey?: string;
  agentPlatformKey?: string;
  platform?: 'auto' | 'gemini_api' | 'agent_platform';
  gcpProjectId?: string;
  gcpLocation?: string;
}

// Extract Platform Config from request headers
function getPlatformConfigFromReq(req: express.Request): PlatformConfig {
  const geminiApiKey = (req.headers['x-gemini-api-key'] || req.headers['x-ai-studio-key'] || '') as string;
  const agentPlatformKey = (req.headers['x-agent-platform-key'] || '') as string;
  const genericApiKey = (req.headers['x-api-key'] || '') as string;
  const platform = (req.headers['x-platform-type'] || 'gemini_api') as 'auto' | 'gemini_api' | 'agent_platform';
  const gcpProjectId = (req.headers['x-gcp-project-id'] || '') as string;
  const gcpLocation = (req.headers['x-gcp-location'] || 'global') as string;

  // Resolve appropriate active key based on platform
  let activeKey = '';
  if (platform === 'agent_platform') {
    activeKey = agentPlatformKey || genericApiKey || geminiApiKey;
  } else {
    // gemini_api or auto default to AI Studio
    activeKey = geminiApiKey || genericApiKey;
  }

  return {
    apiKey: activeKey.trim() || undefined,
    geminiApiKey: geminiApiKey.trim() || undefined,
    agentPlatformKey: agentPlatformKey.trim() || undefined,
    platform: platform || 'gemini_api',
    gcpProjectId: gcpProjectId.trim() || undefined,
    gcpLocation: gcpLocation.trim() || 'global',
  };
}

// Factory to create GoogleGenAI client strictly targeting official Google API endpoints
function createGenAIClient(config: PlatformConfig): { client: GoogleGenAI; platform: 'gemini_api' | 'agent_platform'; endpointUrl: string } {
  const { apiKey, geminiApiKey, agentPlatformKey, platform = 'gemini_api', gcpProjectId, gcpLocation = 'global' } = config;

  // Determine active platform
  let activePlatform: 'gemini_api' | 'agent_platform' = 'gemini_api';
  if (platform === 'agent_platform') {
    activePlatform = 'agent_platform';
  } else if (platform === 'gemini_api') {
    activePlatform = 'gemini_api';
  } else if (platform === 'auto') {
    activePlatform = gcpProjectId ? 'agent_platform' : 'gemini_api';
  }

  const resolvedKey =
    (activePlatform === 'agent_platform'
      ? (agentPlatformKey || apiKey)
      : (geminiApiKey || apiKey)) ||
    process.env.GEMINI_API_KEY ||
    '';

  let endpointUrl = '';
  let client: GoogleGenAI;

  if (activePlatform === 'agent_platform') {
    const validatedProjectId = validateGcpProjectId(gcpProjectId);
    if (validatedProjectId) {
      const loc = validateGcpLocation(gcpLocation);
      const isGlobal = loc === 'global';
      endpointUrl = isGlobal ? 'https://aiplatform.googleapis.com' : `https://${loc}-aiplatform.googleapis.com`;
      client = new GoogleGenAI({
        vertexai: true,
        project: validatedProjectId,
        location: loc,
        apiKey: resolvedKey,
        apiVersion: 'v1beta1',
        httpOptions: {
          headers: { 'User-Agent': 'aistudio-build' },
        },
      });
    } else {
      // Agent Platform / Vertex AI Express Mode: API key only (no project ID or location required)
      endpointUrl = 'https://aiplatform.googleapis.com';
      client = new GoogleGenAI({
        vertexai: true,
        apiKey: resolvedKey,
        apiVersion: 'v1beta1',
        httpOptions: {
          headers: { 'User-Agent': 'aistudio-build' },
        },
      });
    }
  } else {
    // Google AI Studio: STRICTLY https://generativelanguage.googleapis.com/v1beta
    // Per user mandate: 選擇AI studio 的時候就只能使用 https://generativelanguage.googleapis.com/v1beta 端點
    endpointUrl = 'https://generativelanguage.googleapis.com/v1beta';
    client = new GoogleGenAI({
      apiKey: resolvedKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
  }

  return { client, platform: activePlatform, endpointUrl };
}

// Helper to call ai.models.generateContent with exponential backoff on 429 / 503 / transient rate limit errors
// and automatic fallback model/client switching on high-demand, 404 or endpoint/model errors
// Waterfall model cascade for text processing, proofreading, and general tasks:
// 1. Gemini Helium (預設首選)
// 2. Gemini 3.8 Flash (若 Helium 額度滿/異常，優先降級)
// 3. Gemini 3.7 Flash (進一步降級)
// 4. Gemini 3.5 Flash (第四層降級)
// 5. Gemini 3.5 Flash Lite (超低延遲保底降級，<2s)
const FLASH_CASCADE_MODELS = [
  'gemini-helium',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
] as const;

async function generateContentWithRetry(
  ai: GoogleGenAI,
  params: any,
  maxRetries = 5,
  fallbackApiKey?: string,
  onModelAttempt?: (model: string, attempt: number, reason?: string) => void
): Promise<any> {
  let attempt = 0;
  let currentModel = params.model || 'gemini-helium';

  // Construct candidate models sequence:
  // gemini-helium -> gemini-3.8-flash -> gemini-3.7-flash -> gemini-3.5-flash -> gemini-3.5-flash-lite
  let candidateModels: string[];
  if (currentModel.includes('transcribe')) {
    candidateModels = [currentModel, ...FLASH_CASCADE_MODELS];
  } else {
    candidateModels = [...FLASH_CASCADE_MODELS];
    if (!candidateModels.includes(currentModel)) {
      candidateModels = [currentModel, ...candidateModels];
    }
  }

  let modelIdx = candidateModels.indexOf(currentModel);
  if (modelIdx < 0) modelIdx = 0;
  currentModel = candidateModels[modelIdx];
  const effectiveMaxRetries = Math.max(maxRetries, candidateModels.length);

  let currentAi = ai;

  while (attempt <= effectiveMaxRetries) {
    try {
      onModelAttempt?.(currentModel, attempt + 1);
      const isFlashLite = currentModel.includes('flash-lite');
      const perCallTimeoutMs = currentModel.includes('transcribe')
        ? 45_000
        : isFlashLite
        ? 30_000
        : 22_000;

      // Apply ThinkingLevel.MINIMAL for flash-lite so fallback completes in ~1-3s
      const adjustedParams =
        isFlashLite && params?.config?.thinkingConfig
          ? {
              ...params,
              config: {
                ...params.config,
                thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
              },
            }
          : params;

      const response = await withTimeout(
        currentAi.models.generateContent({
          ...adjustedParams,
          model: currentModel,
        }),
        perCallTimeoutMs,
        currentModel
      );
      (response as any)._usedModel = currentModel;
      return response;
    } catch (err: any) {
      attempt++;
      const errMsg = err?.message || String(err || '');
      const status = err?.status || err?.code;
      const isBillingError =
        status === 402 ||
        errMsg.includes('402') ||
        errMsg.toLowerCase().includes('payment_required') ||
        errMsg.toLowerCase().includes('prepayment credits') ||
        errMsg.toLowerCase().includes('credits are depleted');
      if (isBillingError) {
        throw err;
      }
      const isRateLimit =
        status === 429 ||
        status === 'RESOURCE_EXHAUSTED' ||
        errMsg.includes('429') ||
        errMsg.includes('Resource exhausted') ||
        errMsg.includes('RESOURCE_EXHAUSTED') ||
        errMsg.includes('quota') ||
        errMsg.includes('Quota exceeded');
      const isTransient =
        status === 503 ||
        status === 504 ||
        status === 'UNAVAILABLE' ||
        status === 'DEADLINE_EXCEEDED' ||
        errMsg.includes('503') ||
        errMsg.includes('504') ||
        errMsg.includes('UNAVAILABLE') ||
        errMsg.includes('DEADLINE_EXCEEDED') ||
        errMsg.includes('timed out') ||
        errMsg.includes('timeout') ||
        errMsg.includes('high demand') ||
        errMsg.includes('overloaded') ||
        errMsg.includes('temporarily') ||
        errMsg.includes('500');
      const isModelOrAuthIssue =
        status === 404 ||
        status === 403 ||
        errMsg.includes('404') ||
        errMsg.includes('Not Found') ||
        errMsg.includes('not found') ||
        errMsg.includes('not supported') ||
        errMsg.includes('PERMISSION_DENIED') ||
        errMsg.includes('API_KEY_SERVICE_BLOCKED');

      // If client threw 404/403 (e.g. endpoint path or model mismatch), fallback to standard Google AI Studio v1beta client
      if (isModelOrAuthIssue) {
        try {
          currentAi = new GoogleGenAI({
            apiKey: fallbackApiKey || process.env.GEMINI_API_KEY || '',
            apiVersion: 'v1beta',
            httpOptions: {
              headers: { 'User-Agent': 'aistudio-build' },
            },
          });
        } catch {
          // keep existing
        }
      }

      // Try next model in the waterfall cascade:
      // gemini-4-hydrogen -> gemini-3.8-flash -> gemini-3.7-flash -> gemini-3.5-flash -> gemini-3.5-flash-lite
      if ((isTransient || isModelOrAuthIssue || isRateLimit) && modelIdx + 1 < candidateModels.length) {
        modelIdx++;
        const prevModel = currentModel;
        currentModel = candidateModels[modelIdx];
        const delayMs = isRateLimit ? 500 : 200;
        const reasonText = status ? String(status) : 'high demand';
        console.info(
          `[GenAI Cascade] ${prevModel} (${reasonText}) -> switching to ${currentModel} (step ${attempt}/${effectiveMaxRetries})`
        );
        onModelAttempt?.(currentModel, attempt + 1, `${prevModel} 上游忙碌，切換至 ${currentModel}`);
        await new Promise((r) => setTimeout(r, delayMs));
      } else if ((isRateLimit || isTransient) && attempt <= Math.min(effectiveMaxRetries, modelIdx + 2)) {
        // When already on the last fallback model, allow up to 2 clean backoff retries
        // without spamming the same endpoint 5 times in a row.
        const delayMs = isRateLimit
          ? 6000 + Math.round(Math.random() * 1000)
          : Math.min(5000, Math.round(2000 * Math.pow(1.6, Math.max(0, attempt - candidateModels.length)) + Math.random() * 500));
        const reasonText = status ? String(status) : isRateLimit ? '429' : '503';
        console.info(
          `[GenAI Retry] ${currentModel} (${reasonText}), waiting ${delayMs}ms before retry (${attempt}/${effectiveMaxRetries})`
        );
        onModelAttempt?.(
          currentModel,
          attempt + 1,
          `${currentModel} 上游暫時繁忙 (${reasonText})，${(delayMs / 1000).toFixed(1)} 秒後自動重試`
        );
        await new Promise((r) => setTimeout(r, delayMs));
      } else {
        throw err;
      }
    }
  }
}

// Model resolver by platform
function getPlatformModels(platform: 'gemini_api' | 'agent_platform') {
  if (platform === 'agent_platform') {
    return {
      primaryTranscribe: 'gemini-transcribe-1',
      transcribe: 'gemini-3.5-transcribe-preview',
      fallback: 'gemini-helium',
      general: 'gemini-helium',
      cascadeFallback1: 'gemini-3.8-flash',
      cascadeFallback2: 'gemini-3.7-flash',
      cascadeFallback3: 'gemini-3.5-flash',
      modelName: 'Gemini Transcribe 1 (備援: Gemini 3.5 Transcribe Preview + VAD) + Gemini Helium',
      maxAudioDurationMinutes: 15,
      supportedDataTypes: 'Inputs: audio Output: text + word timestamps',
      locations: 'global',
      isVertex: true,
    };
  }
  return {
    primaryTranscribe: 'gemini-transcribe-1',
    transcribe: 'gemini-3.5-transcribe',
    fallback: 'gemini-helium',
    general: 'gemini-helium',
    cascadeFallback1: 'gemini-3.8-flash',
    cascadeFallback2: 'gemini-3.7-flash',
    cascadeFallback3: 'gemini-3.5-flash',
    modelName: 'Gemini Transcribe 1 (備援: Gemini 3.5 Transcribe + VAD) + Gemini Helium',
    maxAudioDurationMinutes: 15,
    supportedDataTypes: 'Inputs: audio Output: text + word timestamps',
    locations: 'global',
    isVertex: false,
  };
}

// Legacy helper compatibility
function getCustomApiKey(req: express.Request): string | undefined {
  const headerKey = req.headers['x-gemini-api-key'] || req.headers['x-api-key'];
  if (headerKey && typeof headerKey === 'string' && headerKey.trim()) {
    return headerKey.trim();
  }
  return undefined;
}

// Helper to format API errors into user-friendly responses
function formatApiError(err: any): {
  message: string;
  isAuthError: boolean;
  isBillingError?: boolean;
  status: number;
  code?: string;
} {
  const errMsg = err?.message || String(err || '');
  const status = typeof err?.status === 'number' ? err.status : 500;

  if (
    status === 402 ||
    errMsg.includes('402') ||
    errMsg.toLowerCase().includes('payment_required') ||
    errMsg.toLowerCase().includes('prepayment credits') ||
    errMsg.toLowerCase().includes('credits are depleted')
  ) {
    return {
      message:
        '目前使用的 Google AI Studio 金鑰預付額度已用盡 (402 Payment Required)。請前往 AI Studio 計費頁面儲值，或點擊右上角「設定 API Key」切換其他具備額度的金鑰（或改用 Gemini Platform 金鑰）。',
      isAuthError: false,
      isBillingError: true,
      code: 'PAYMENT_REQUIRED',
      status: 402,
    };
  }

  if (
    errMsg.includes('API_KEY_SERVICE_BLOCKED') ||
    errMsg.includes('GenerativeService.GenerateContent are blocked') ||
    errMsg.includes('PERMISSION_DENIED')
  ) {
    return {
      message:
        'API 金鑰存取權限受阻 (API_KEY_SERVICE_BLOCKED)。當前金鑰未開啟 Generative Language API 存取權限。請點擊右上角「設定 API Key」輸入有效的 Google AI Studio 金鑰。',
      isAuthError: true,
      code: 'API_KEY_SERVICE_BLOCKED',
      status: 403,
    };
  }

  if (errMsg.includes('API_KEY_INVALID') || errMsg.includes('API key not valid')) {
    return {
      message: 'API Key 無效或未提供。請點擊右上角「設定 API Key」輸入正確的 Google AI Studio API Key。',
      isAuthError: true,
      code: 'API_KEY_INVALID',
      status: 401,
    };
  }

  if (errMsg.includes('RESOURCE_EXHAUSTED') || errMsg.includes('quota') || status === 429) {
    return {
      message: '已達 API 速率或配額限制 (429 Quota Exceeded)。請稍後再試，或於右上角「設定 API Key」輸入您個人的 API Key。',
      isAuthError: false,
      code: 'RESOURCE_EXHAUSTED',
      status: 429,
    };
  }

  if (
    errMsg.includes('503') ||
    errMsg.includes('UNAVAILABLE') ||
    errMsg.includes('high demand') ||
    errMsg.includes('overloaded') ||
    status === 503
  ) {
    return {
      message: 'AI 服務目前流量較大 (503 Service Unavailable)。系統已自動啟動備援機制，請再次嘗試！',
      isAuthError: false,
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
    };
  }

  if (
    errMsg.includes('413') ||
    errMsg.includes('Request Entity Too Large') ||
    errMsg.includes('too large') ||
    status === 413
  ) {
    return {
      message: '音訊請求大小超出雲端 API 單次上限 (413 Request Entity Too Large)。系統前端已自動啟用 16kHz 高保真降採樣與 3 分鐘安全切片機制，請直接重新點擊轉錄！',
      isAuthError: false,
      code: 'REQUEST_ENTITY_TOO_LARGE',
      status: 413,
    };
  }

  if (
    errMsg.includes('404') ||
    errMsg.includes('Not Found') ||
    errMsg.includes('NOT_FOUND') ||
    status === 404
  ) {
    return {
      message: '目標模型或端點暫時無法存取 (404 Not Found)。系統已自動啟動標準模型備援機制，請再次嘗試！',
      isAuthError: false,
      code: 'NOT_FOUND',
      status: 404,
    };
  }

  // Strip HTML error tags if returned by reverse proxy/gateway
  let cleanMsg = errMsg;
  if (cleanMsg.includes('<html') || cleanMsg.includes('<!DOCTYPE')) {
    cleanMsg = cleanMsg.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  }

  return {
    message: cleanMsg || '處理過程中發生未知錯誤，請確認音訊格式與 API 設定後重試。',
    isAuthError: false,
    status: typeof status === 'number' && status >= 400 && status < 600 ? status : 500,
  };
}
function formatSecondsToSrt(secs: number): string {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.floor(secs % 60);
  const ms = Math.floor((secs % 1) * 1000);
  const pad = (n: number, size = 2) => String(n).padStart(size, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

// ---------------- SAMPLE BENCHMARK DATASETS ----------------
const SAMPLE_PRESETS: Record<string, {
  fullTranscript: string;
  duration: number;
  segments: Array<{ id: number; start: number; end: number; startTimeStr: string; endTimeStr: string; text: string; speaker?: string }>;
  summary: {
    executiveSummary: string;
    keyPoints: string[];
    actionItems: string[];
    chapters: Array<{ title: string; timestamp: number; timestampStr: string; description: string }>;
    keywords: string[];
    toneAndSentiment: string;
    targetAudience: string;
  };
  translations: Record<string, Array<{ id: number; text: string }>>;
}> = {
  podcast: {
    fullTranscript: '大家好，歡迎收聽本週的科技前沿趨勢訪談。今天我們特別邀請到人工智慧架構專家，一起探討大語言模型如何顛覆語音辨識、即時字幕生成以及跨語言在地化翻譯的產業生態。透過精準的時間戳對齊，創作者能在數秒內產出符合專業標準的 SRT 與 VTT 字幕，大幅縮短後期剪輯與影音後製的繁瑣時間。',
    duration: 28,
    segments: [
      {
        id: 1,
        start: 0,
        end: 4.2,
        startTimeStr: '00:00:00,000',
        endTimeStr: '00:00:04,200',
        text: '大家好，歡迎收聽本週的科技前沿趨勢訪談。',
        speaker: '主持人',
      },
      {
        id: 2,
        start: 4.2,
        end: 13.5,
        startTimeStr: '00:00:04,200',
        endTimeStr: '00:00:13,500',
        text: '今天我們特別邀請到人工智慧架構專家，一起探討大語言模型如何顛覆語音辨識、即時字幕生成以及跨語言在地化翻譯的產業生態。',
        speaker: '主持人',
      },
      {
        id: 3,
        start: 13.5,
        end: 21.8,
        startTimeStr: '00:00:13,500',
        endTimeStr: '00:00:21,800',
        text: '透過精準的時間戳對齊，創作者能在數秒內產出符合專業標準的 SRT 與 VTT 字幕，',
        speaker: '專家來賓',
      },
      {
        id: 4,
        start: 21.8,
        end: 28.0,
        startTimeStr: '00:00:21,800',
        endTimeStr: '00:00:28,000',
        text: '大幅縮短後期剪輯與影音後製的繁瑣時間。',
        speaker: '專家來賓',
      },
    ],
    summary: {
      executiveSummary: '本集科技前沿趨勢訪談聚焦探討大語言模型（LLM）在語音轉錄與字幕自動化領域的革新應用，展示如何透過精準時間戳對齊大幅提升影音後製效率與多語言國際化傳播效益。',
      keyPoints: [
        '大語言模型顯著提升了語音轉錄的精準度與語境理解力。',
        'AI 自動切分並對齊時間戳，可在數秒內產出標準 SRT/VTT 雙語字幕。',
        '自動化字幕處理大幅縮短影音創作者的後期剪輯與在地化翻譯時間。',
      ],
      actionItems: [
        '整合語音轉錄管線至現有影音後製與多媒體發佈流程。',
        '匯出繁體中文與多語言 SRT 字幕並進行播放器同步校對。',
      ],
      chapters: [
        { title: '節目開場與訪談主題介紹', timestamp: 0, timestampStr: '00:00:00', description: '介紹本集科技前沿訪談主題與專家嘉賓' },
        { title: 'AI 在語音辨識與字幕生成的顛覆性發展', timestamp: 4, timestampStr: '00:00:04', description: '探討大模型對語音識別與即時字幕產出的變革' },
        { title: '影音後製流程優化與效益分析', timestamp: 14, timestampStr: '00:00:14', description: '說明精準時間戳對齊如何縮短後期製作時間' },
      ],
      keywords: ['語音轉錄', 'AI字幕', '時間戳對齊', '多語言翻譯', '影音後製', 'SRT字幕'],
      toneAndSentiment: '專業前瞻、流暢清晰、富有啟發性',
      targetAudience: '影音創作者、軟體工程師、數位行銷與在地化團隊',
    },
    translations: {
      en: [
        { id: 1, text: 'Hello everyone, and welcome to this week’s Tech Frontier Trends Interview.' },
        { id: 2, text: 'Today we have specially invited an AI architecture expert to discuss how large language models are disrupting speech recognition, real-time subtitle generation, and cross-language localization.' },
        { id: 3, text: 'With precise timestamp alignment, creators can produce professional-standard SRT and VTT subtitles within seconds,' },
        { id: 4, text: 'dramatically reducing the tedious hours spent on post-production editing.' },
      ],
      ja: [
        { id: 1, text: '皆さんこんにちは。今週の「テクノロジー最前線トレンド対談」へようこそ。' },
        { id: 2, text: '本日はAIアーキテクチャの専門家をお招きし、大規模言語モデルが音声認識、リアルタイム字幕生成、多言語ローカライズに与える変革について議論します。' },
        { id: 3, text: '高精度なタイムスタンプ同期により、クリエイターはわずか数秒でプロ基準のSRT/VTT字幕を作成でき、' },
        { id: 4, text: '動画編集やポストプロダクションにかかる膨大な時間を大幅に短縮できます。' },
      ],
      ko: [
        { id: 1, text: '여러분 안녕하세요. 이번 주 테크 프론티어 트렌드 인터뷰에 오신 것을 환영합니다.' },
        { id: 2, text: '오늘 우리는 AI 아키텍처 전문가를 모시고 거대 언어 모델이 음성 인식, 실시간 자막 생성 및 다국어 현지화에 가져온 혁신에 대해 이야기합니다.' },
        { id: 3, text: '정밀한 타임스탬프 동기화를 통해 크리에이터는 몇 초 만에 표준 SRT 및 VTT 자막을 제작할 수 있으며,' },
        { id: 4, text: '영상 후반 작업 및 편집 시간을 획기적으로 단축할 수 있습니다.' },
      ],
      es: [
        { id: 1, text: 'Hola a todos y bienvenidos a la entrevista de tendencias de vanguardia tecnológica de esta semana.' },
        { id: 2, text: 'Hoy hemos invitado a un experto en arquitectura de IA para explorar cómo los grandes modelos de lenguaje están transformando el reconocimiento de voz, la generación de subtítulos en tiempo real y la localización.' },
        { id: 3, text: 'Con una alineación precisa de marcas de tiempo, los creadores pueden generar subtítulos SRT y VTT de estándar profesional en segundos,' },
        { id: 4, text: 'reduciendo drásticamente el tiempo tedioso dedicado a la edición y postproducción de video.' },
      ],
    },
  },
  meeting: {
    fullTranscript: '各位同仁早安，現在開始進行本週的跨國產品開發與季度進度會議。首先回顧上週完成的語音辨識模組升級，我們成功將三十分鐘以上長音檔的自動切割與時間偏移植校準最佳化，轉錄準確率提升了百分之十五。接下來請各組負責人匯報前端儀表板與多語言翻譯導出功能的整合測試進度。',
    duration: 26,
    segments: [
      {
        id: 1,
        start: 0,
        end: 4.8,
        startTimeStr: '00:00:00,000',
        endTimeStr: '00:00:04,800',
        text: '各位同仁早安，現在開始進行本週的跨國產品開發與季度進度會議。',
        speaker: '專案經理',
      },
      {
        id: 2,
        start: 4.8,
        end: 14.2,
        startTimeStr: '00:00:04,800',
        endTimeStr: '00:00:14,200',
        text: '首先回顧上週完成的語音辨識模組升級，我們成功將三十分鐘以上長音檔的自動切割與時間偏移植校準最佳化，',
        speaker: '技術主管',
      },
      {
        id: 3,
        start: 14.2,
        end: 18.5,
        startTimeStr: '00:00:14,200',
        endTimeStr: '00:00:18,500',
        text: '轉錄準確率提升了百分之十五。',
        speaker: '技術主管',
      },
      {
        id: 4,
        start: 18.5,
        end: 26.5,
        startTimeStr: '00:00:18,500',
        endTimeStr: '00:00:26,500',
        text: '接下來請各組負責人匯報前端儀表板與多語言翻譯導出功能的整合測試進度。',
        speaker: '專案經理',
      },
    ],
    summary: {
      executiveSummary: '跨國產品開發團隊週會，重點回顧長音檔自動切片技術升級與轉錄精確率提升 15% 的里程碑，並部署下一階段前端儀表板與多語言字幕匯出功能之整合測試。',
      keyPoints: [
        '完成長音檔（30 分鐘以上）自動分段與時間偏移校準模組。',
        '核心語音轉錄準確率提升 15%。',
        '啟動前端儀表板與多語言匯出格式的端到端整合測試。',
      ],
      actionItems: [
        '各組負責人於本日提交前端與匯出功能的測試反饋。',
        '確認多語字幕下載與 SRT 校驗無誤後準備上線預覽。',
      ],
      chapters: [
        { title: '會議開場與議程確認', timestamp: 0, timestampStr: '00:00:00', description: '團隊開場與說明本次季度進度重點' },
        { title: '語音轉錄模組升級成效回顧', timestamp: 5, timestampStr: '00:00:05', description: '回顧長音檔切片演算法與準確率提升數據' },
        { title: '跨模組整合測試與後續排程', timestamp: 18, timestampStr: '00:00:18', description: '指派前端儀表板與多語言匯出測試任務' },
      ],
      keywords: ['跨國週會', '長音檔切割', '轉錄準確率', '整合測試', '多語言導出', '專案排程'],
      toneAndSentiment: '嚴謹高效、商務專業、目標明確',
      targetAudience: '產品經理、技術團隊主管、跨國專案成員',
    },
    translations: {
      en: [
        { id: 1, text: 'Good morning colleagues, we will now begin this week’s global product development and quarterly progress meeting.' },
        { id: 2, text: 'First, reviewing last week’s speech recognition module upgrade: we successfully optimized automatic slicing and timestamp calibration for audio over 30 minutes,' },
        { id: 3, text: 'improving transcription accuracy by 15%.' },
        { id: 4, text: 'Next, team leads please report on the integration testing progress for the frontend dashboard and multilingual subtitle export.' },
      ],
      ja: [
        { id: 1, text: '皆さんおはようございます。今週のグローバル製品開発および四半期進捗会議を開始します。' },
        { id: 2, text: 'まず先週完了した音声認識モジュールのアップグレードを振り返ります。30分以上の長尺音源における自動分割とタイムスタンプ補正を最適化し、' },
        { id: 3, text: '転記精度を15%向上させました。' },
        { id: 4, text: '続いて各チームリーダーより、フロントエンドダッシュボードと多言語字幕エクスポートの統合テスト進捗を報告してください。' },
      ],
      ko: [
        { id: 1, text: '동료 여러분 좋은 아침입니다. 이번 주 글로벌 제품 개발 및 분기 진행 회의를 시작하겠습니다.' },
        { id: 2, text: '먼저 지난주 완료된 음성 인식 모듈 업그레이드를 검토하겠습니다. 30분 이상의 긴 오디오에 대한 자동 분할 및 타임스탬프 보정을 최적화하여,' },
        { id: 3, text: '전사 정확도를 15% 향상시켰습니다.' },
        { id: 4, text: '다음으로 각 팀 리더는 프론트엔드 대시보드 및 다국어 자막 내보내기 기능의 통합 테스트 진행 상황을 보고해 주십시오.' },
      ],
    },
  },
  lecture: {
    fullTranscript: '各位同學大家好，今天我們要進行的是人工智慧多語言字幕與語音轉錄實務教學。在現代影音串流時代，標準 SRT 字幕檔扮演著關鍵角色。我們將深入講解時間戳格式計算、雙語字幕對照排版，以及如何利用自然語言處理技術自動提煉出內容核心摘要、關鍵要點與待辦行動清單。',
    duration: 27,
    segments: [
      {
        id: 1,
        start: 0,
        end: 4.5,
        startTimeStr: '00:00:00,000',
        endTimeStr: '00:00:04,500',
        text: '各位同學大家好，今天我們要進行的是人工智慧多語言字幕與語音轉錄實務教學。',
        speaker: '講師',
      },
      {
        id: 2,
        start: 4.5,
        end: 11.2,
        startTimeStr: '00:00:04,500',
        endTimeStr: '00:00:11,200',
        text: '在現代影音串流時代，標準 SRT 字幕檔扮演著關鍵角色。',
        speaker: '講師',
      },
      {
        id: 3,
        start: 11.2,
        end: 18.8,
        startTimeStr: '00:00:11,200',
        endTimeStr: '00:00:18,800',
        text: '我們將深入講解時間戳格式計算、雙語字幕對照排版，',
        speaker: '講師',
      },
      {
        id: 4,
        start: 18.8,
        end: 27.0,
        startTimeStr: '00:00:18,800',
        endTimeStr: '00:00:27,000',
        text: '以及如何利用自然語言處理技術自動提煉出內容核心摘要、關鍵要點與待辦行動清單。',
        speaker: '講師',
      },
    ],
    summary: {
      executiveSummary: '本課程系統化教學 AI 語音轉錄與 SRT 字幕標準規範，包含時間戳計算原理、雙語對照排版技術，以及透過 NLP 自動提煉課程摘要與行動待辦之完整實務。',
      keyPoints: [
        'SRT 標準時間戳格式（時:分:秒,毫秒）的計算與對齊邏輯。',
        '雙語字幕對照排版技巧與字元長度限制注意事項。',
        '運用 AI 自然語言理解技術自動萃取學習重點與結構化摘要。',
      ],
      actionItems: [
        '完成課堂範例音訊之 SRT 與 VTT 字幕匯出練習。',
        '嘗試編輯字幕時間戳並比對雙語翻譯對齊效果。',
      ],
      chapters: [
        { title: '課程導讀與字幕重要性', timestamp: 0, timestampStr: '00:00:00', description: '介紹課程目標與標準 SRT 字幕的應用場景' },
        { title: '時間戳計算與雙語排版核心技巧', timestamp: 5, timestampStr: '00:00:05', description: '詳解字幕時間戳換算與多語言對照原則' },
        { title: 'AI 內容摘要與重點提煉', timestamp: 18, timestampStr: '00:00:18', description: '說明如何由字幕文字自動產出結構化知識摘要' },
      ],
      keywords: ['字幕教學', 'SRT格式', '雙語排版', 'NLP摘要', '時間戳計算', '數位學習'],
      toneAndSentiment: '循序漸進、生動清晰、教學引導',
      targetAudience: '學生、外語學習者、影音剪輯師、數位課程講師',
    },
    translations: {
      en: [
        { id: 1, text: 'Hello class, today we will conduct practical training on AI multilingual subtitling and speech transcription.' },
        { id: 2, text: 'In the modern video streaming era, standard SRT subtitle files play a pivotal role.' },
        { id: 3, text: 'We will thoroughly explain timestamp calculation, bilingual subtitle layout,' },
        { id: 4, text: 'and how to utilize NLP techniques to automatically extract core summaries, key takeaways, and action items.' },
      ],
      ja: [
        { id: 1, text: '受講生の皆さんこんにちは。本日はAI多言語字幕と音声転記の実務演習を行います。' },
        { id: 2, text: '現代の動画配信時代において、標準SRT字幕ファイルは極めて重要な役割を果たしています。' },
        { id: 3, text: 'タイムスタンプの計算方法やバイリンガル字幕のレイアウト配置、' },
        { id: 4, text: 'そしてNLP技術を活用して重要サマリー、要点、アクションリストを自動抽出する方法を詳しく学びます。' },
      ],
      ko: [
        { id: 1, text: '수강생 여러분 안녕하세요. 오늘 우리는 AI 다국어 자막 및 음성 전사 실무 교육을 진행하겠습니다.' },
        { id: 2, text: '현대 동영상 스트리밍 시대에 표준 SRT 자막 파일은 매우 중요한 역할을 담당하고 있습니다.' },
        { id: 3, text: '우리는 타임스탬프 계산 원리와 이중 언어 자막 레이아웃을 깊이 있게 다루고,' },
        { id: 4, text: '자연어 처리 기술을 활용하여 핵심 요약, 주요 포인트 및 작업 목록을 자동 추출하는 방법을 학습합니다.' },
      ],
    },
  },
};

function matchSamplePreset(fileName?: string, sampleType?: string): typeof SAMPLE_PRESETS[string] | null {
  if (sampleType && SAMPLE_PRESETS[sampleType]) {
    return SAMPLE_PRESETS[sampleType];
  }
  const fn = String(fileName || '').toLowerCase();
  if (fn.includes('podcast') || fn.includes('ai與軟體開發未來趨勢訪談') || fn.includes('科技趨勢訪談') || fn.includes('訪談')) {
    return SAMPLE_PRESETS.podcast;
  }
  if (fn.includes('meeting') || fn.includes('跨國產品發表會工作進度會議') || fn.includes('商務會議進度') || fn.includes('會議')) {
    return SAMPLE_PRESETS.meeting;
  }
  if (fn.includes('lecture') || fn.includes('人工智慧多語言翻譯與字幕實務教學') || fn.includes('語言學習與字幕實務') || fn.includes('教學') || fn.includes('課程')) {
    return SAMPLE_PRESETS.lecture;
  }
  return null;
}

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

interface ParsedPcm16Wav {
  buffer: Buffer;
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataOffset: number;
  dataSize: number;
  bytesPerFrame: number;
  totalFrames: number;
  durationSec: number;
}

interface SpeechRegion {
  start: number;
  end: number;
}

interface VadAlignmentWindow {
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  /** Speech regions relative to this window's startSec (0.00 .. durationSec) */
  relRegions: SpeechRegion[];
}

/**
 * Parse a standard RIFF/WAVE PCM16 buffer into exact sample geometry (<1ms).
 */
function parsePcm16Wav(wavBuffer: Buffer): ParsedPcm16Wav | null {
  try {
    if (!wavBuffer || wavBuffer.length < 44) return null;
    if (wavBuffer.toString('ascii', 0, 4) !== 'RIFF' || wavBuffer.toString('ascii', 8, 12) !== 'WAVE') {
      return null;
    }

    let offset = 12;
    let audioFormat = 1;
    let numChannels = 1;
    let sampleRate = 16000;
    let bitsPerSample = 16;
    let dataOffset = -1;
    let dataSize = 0;

    while (offset + 8 <= wavBuffer.length) {
      const chunkId = wavBuffer.toString('ascii', offset, offset + 4);
      const chunkSize = wavBuffer.readUInt32LE(offset + 4);
      const chunkDataStart = offset + 8;

      if (chunkId === 'fmt ' && chunkSize >= 16 && chunkDataStart + 16 <= wavBuffer.length) {
        audioFormat = wavBuffer.readUInt16LE(chunkDataStart);
        numChannels = wavBuffer.readUInt16LE(chunkDataStart + 2);
        sampleRate = wavBuffer.readUInt32LE(chunkDataStart + 4);
        bitsPerSample = wavBuffer.readUInt16LE(chunkDataStart + 14);
      } else if (chunkId === 'data') {
        dataOffset = chunkDataStart;
        dataSize = Math.min(chunkSize, wavBuffer.length - chunkDataStart);
        break;
      }

      if (chunkSize === 0 && chunkId !== 'data') break;
      offset = chunkDataStart + chunkSize + (chunkSize % 2);
    }

    if (
      audioFormat !== 1 ||
      bitsPerSample !== 16 ||
      sampleRate <= 0 ||
      numChannels <= 0 ||
      dataOffset < 0 ||
      dataSize <= 0
    ) {
      return null;
    }

    const bytesPerFrame = numChannels * 2;
    const totalFrames = Math.floor(dataSize / bytesPerFrame);
    const durationSec = totalFrames / sampleRate;
    if (durationSec <= 0.15) return null;

    return {
      buffer: wavBuffer,
      numChannels,
      sampleRate,
      bitsPerSample,
      dataOffset,
      dataSize,
      bytesPerFrame,
      totalFrames,
      durationSec,
    };
  } catch {
    return null;
  }
}

/**
 * Losslessly slice a sub-clip [startSec, endSec] from a parsed PCM16 WAV with sample-exact boundaries (<0.5ms).
 */
function slicePcm16Wav(
  wav: ParsedPcm16Wav,
  startSec: number,
  endSec: number
): { buffer: Buffer; actualStartSec: number; actualEndSec: number; durationSec: number } {
  const startFrame = Math.max(0, Math.min(wav.totalFrames, Math.floor(startSec * wav.sampleRate)));
  const endFrame = Math.max(startFrame, Math.min(wav.totalFrames, Math.ceil(endSec * wav.sampleRate)));
  const frameCount = endFrame - startFrame;
  const pcmByteLength = frameCount * wav.bytesPerFrame;

  const out = Buffer.allocUnsafe(44 + pcmByteLength);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + pcmByteLength, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(wav.numChannels, 22);
  out.writeUInt32LE(wav.sampleRate, 24);
  out.writeUInt32LE(wav.sampleRate * wav.bytesPerFrame, 28);
  out.writeUInt16LE(wav.bytesPerFrame, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(pcmByteLength, 40);

  const srcStart = wav.dataOffset + startFrame * wav.bytesPerFrame;
  wav.buffer.copy(out, 44, srcStart, srcStart + pcmByteLength);

  const actualStartSec = startFrame / wav.sampleRate;
  const actualEndSec = endFrame / wav.sampleRate;
  return {
    buffer: out,
    actualStartSec,
    actualEndSec,
    durationSec: actualEndSec - actualStartSec,
  };
}

/**
 * Adaptive PCM16 Waveform Voice Activity Detection (VAD) + Short-Window Packager.
 * 1. Measures 25ms RMS energy across the entire PCM16 waveform with dynamic noise-floor & dual-threshold hysteresis.
 * 2. Detects every genuine speech region and skips leading, trailing, and mid-audio silence pauses.
 * 3. Splits long uninterrupted speech at quietest breath dips and packages active speech into
 *    short sample-locked windows (<= 32s, splitting whenever a silent gap >= 1.8s occurs) so
 *    timeline drift can NEVER accumulate across the audio.
 */
function detectVadAlignmentWindows(
  wav: ParsedPcm16Wav,
  maxWindowSec = 32,
  hardPauseSplitSec = 1.8
): { windows: VadAlignmentWindow[]; allRegions: SpeechRegion[]; isSilentAudio: boolean } {
  const frameSec = 0.025; // 25ms frames (40 fps)
  const samplesPerFrame = Math.max(1, Math.floor(wav.sampleRate * frameSec));
  const numFrames = Math.ceil(wav.totalFrames / samplesPerFrame);
  const rms = new Float32Array(numFrames);
  const stride = wav.sampleRate >= 32000 ? 2 : 1;

  for (let w = 0; w < numFrames; w++) {
    const startSample = w * samplesPerFrame;
    const endSample = Math.min(wav.totalFrames, startSample + samplesPerFrame);
    let sumSq = 0;
    let count = 0;
    for (let f = startSample; f < endSample; f += stride) {
      const bytePos = wav.dataOffset + f * wav.bytesPerFrame;
      let sampleSum = 0;
      for (let ch = 0; ch < wav.numChannels; ch++) {
        sampleSum += wav.buffer.readInt16LE(bytePos + ch * 2) / 32768;
      }
      const mono = sampleSum / wav.numChannels;
      sumSq += mono * mono;
      count++;
    }
    rms[w] = count > 0 ? Math.sqrt(sumSq / count) : 0;
  }

  // Estimate noise floor (15th percentile) & speech level (92nd percentile)
  const sorted = Float32Array.from(rms).sort();
  const noiseFloor = sorted[Math.floor(sorted.length * 0.15)] || 0;
  const speechRef = sorted[Math.floor(sorted.length * 0.92)] || 0;
  const peakRms = sorted[sorted.length - 1] || 0;

  if (peakRms < 0.004 || speechRef < 0.003) {
    return { windows: [], allRegions: [], isSilentAudio: true };
  }

  const dynamicRange = Math.max(0, speechRef - noiseFloor);
  let onsetThreshold: number;
  let offsetThreshold: number;

  if (dynamicRange < 0.005) {
    // Near-constant background level (e.g. loud continuous music bed)
    onsetThreshold = Math.max(0.01, speechRef * 0.45);
    offsetThreshold = Math.max(0.006, speechRef * 0.30);
  } else {
    onsetThreshold = Math.max(0.010, Math.min(0.075, noiseFloor + dynamicRange * 0.14));
    offsetThreshold = Math.max(0.006, Math.min(0.050, noiseFloor + dynamicRange * 0.07));
  }

  // Dual-threshold hysteresis VAD state machine
  const minOnsetFrames = 3; // 75ms sustained onset
  const minSilenceFrames = 13; // 325ms silence ends a speech region
  const rawRegions: SpeechRegion[] = [];

  let inSpeech = false;
  let regionStartFrame = 0;
  let consecutiveActive = 0;
  let consecutiveSilent = 0;

  for (let w = 0; w < numFrames; w++) {
    const val = rms[w];
    if (!inSpeech) {
      if (val >= onsetThreshold) {
        consecutiveActive++;
        if (consecutiveActive >= minOnsetFrames) {
          inSpeech = true;
          regionStartFrame = w - minOnsetFrames + 1;
          consecutiveSilent = 0;
        }
      } else {
        consecutiveActive = 0;
      }
    } else {
      if (val >= offsetThreshold) {
        consecutiveSilent = 0;
      } else {
        consecutiveSilent++;
        if (consecutiveSilent >= minSilenceFrames) {
          const regionEndFrame = w - consecutiveSilent + 1;
          const start = regionStartFrame * frameSec;
          const end = Math.min(wav.durationSec, regionEndFrame * frameSec);
          if (end - start >= 0.18) {
            rawRegions.push({ start, end });
          }
          inSpeech = false;
          consecutiveActive = 0;
          consecutiveSilent = 0;
        }
      }
    }
  }

  if (inSpeech) {
    const start = regionStartFrame * frameSec;
    const end = wav.durationSec;
    if (end - start >= 0.18) {
      rawRegions.push({ start, end });
    }
  }

  if (rawRegions.length === 0) {
    // Fallback to whole audio if signal was continuous/soft
    const fullRegion: SpeechRegion = { start: 0, end: Number(wav.durationSec.toFixed(2)) };
    rawRegions.push(fullRegion);
  }

  // Add subtle acoustic lead-in / lead-out padding and merge tiny residual gaps < 0.22s
  const leadIn = 0.08;
  const leadOut = 0.12;
  const paddedRegions: SpeechRegion[] = [];
  for (const r of rawRegions) {
    const s = Math.max(0, Number((r.start - leadIn).toFixed(2)));
    const e = Math.min(wav.durationSec, Number((r.end + leadOut).toFixed(2)));
    const prev = paddedRegions[paddedRegions.length - 1];
    if (prev && s - prev.end < 0.22) {
      prev.end = Math.max(prev.end, e);
    } else {
      paddedRegions.push({ start: s, end: e });
    }
  }

  // Sub-split any continuous speech region > 28s at the quietest 125ms breath dip
  const findQuietestDip = (fromSec: number, toSec: number): number => {
    const fStart = Math.max(2, Math.floor(fromSec / frameSec));
    const fEnd = Math.min(numFrames - 3, Math.floor(toSec / frameSec));
    if (fEnd <= fStart) return Number(((fromSec + toSec) / 2).toFixed(2));
    let bestEnergy = Infinity;
    let bestFrame = Math.floor((fStart + fEnd) / 2);
    for (let f = fStart; f <= fEnd; f++) {
      // 5-frame (125ms) local energy average
      const e5 = (rms[f - 2] + rms[f - 1] + rms[f] + rms[f + 1] + rms[f + 2]) / 5;
      if (e5 < bestEnergy) {
        bestEnergy = e5;
        bestFrame = f;
      }
    }
    return Number((bestFrame * frameSec).toFixed(2));
  };

  const normalizedRegions: SpeechRegion[] = [];
  for (const r of paddedRegions) {
    let cur = r.start;
    while (r.end - cur > 28) {
      const dip = findQuietestDip(cur + 18, Math.min(r.end - 4, cur + 28));
      if (dip <= cur + 2 || dip >= r.end - 1) break;
      normalizedRegions.push({ start: Number(cur.toFixed(2)), end: dip });
      cur = dip;
    }
    normalizedRegions.push({ start: Number(cur.toFixed(2)), end: Number(r.end.toFixed(2)) });
  }

  // Package speech regions into short sample-locked windows (<= maxWindowSec),
  // ALWAYS starting a new window after any mid-audio silence >= hardPauseSplitSec
  const windows: VadAlignmentWindow[] = [];
  let winRegions: SpeechRegion[] = [];

  const flushWindow = () => {
    if (winRegions.length === 0) return;
    const winStart = winRegions[0].start;
    const winEnd = winRegions[winRegions.length - 1].end;
    const dur = Math.max(0.2, Number((winEnd - winStart).toFixed(2)));
    windows.push({
      index: windows.length,
      startSec: winStart,
      endSec: winEnd,
      durationSec: dur,
      relRegions: winRegions.map((rg) => ({
        start: Math.max(0, Number((rg.start - winStart).toFixed(2))),
        end: Math.min(dur, Number((rg.end - winStart).toFixed(2))),
      })),
    });
    winRegions = [];
  };

  for (const reg of normalizedRegions) {
    if (winRegions.length === 0) {
      winRegions.push(reg);
      continue;
    }
    const winStart = winRegions[0].start;
    const prevReg = winRegions[winRegions.length - 1];
    const gap = reg.start - prevReg.end;
    const projectedDur = reg.end - winStart;

    if (gap >= hardPauseSplitSec || projectedDur > maxWindowSec) {
      flushWindow();
      winRegions.push(reg);
    } else {
      winRegions.push(reg);
    }
  }
  flushWindow();

  return { windows, allRegions: normalizedRegions, isSilentAudio: false };
}

/**
 * Deterministically snap window-relative subtitle timestamps onto active VAD speech regions
 * so no subtitle sits inside a silent gap and all boundaries remain strictly chronological.
 */
function snapSegmentsToVadRegions(
  rawSegments: Array<{ start: number; end: number; text: string; speaker?: string }>,
  relRegions: SpeechRegion[],
  winDur: number
): Array<{ start: number; end: number; text: string; speaker?: string }> {
  if (!rawSegments.length) return [];
  if (!relRegions.length) {
    return rawSegments.map((s) => ({
      ...s,
      start: Math.max(0, Math.min(winDur - 0.2, s.start)),
      end: Math.max(Math.min(winDur, s.start + 0.3), Math.min(winDur, s.end)),
    }));
  }

  const findRegionContaining = (t: number): number => {
    for (let i = 0; i < relRegions.length; i++) {
      if (t >= relRegions[i].start - 0.05 && t <= relRegions[i].end + 0.05) return i;
    }
    return -1;
  };

  const snapped = rawSegments.map((seg) => {
    let s = Number.isFinite(seg.start) ? Math.max(0, Math.min(winDur, seg.start)) : 0;
    let e = Number.isFinite(seg.end) ? Math.max(s + 0.25, Math.min(winDur, seg.end)) : Math.min(winDur, s + 2.5);
    const origDur = Math.max(0.3, e - s);

    // If start falls inside a silent gap between two active regions, snap to the appropriate active boundary
    if (findRegionContaining(s) === -1) {
      for (let r = 0; r < relRegions.length - 1; r++) {
        const gapStart = relRegions[r].end;
        const gapEnd = relRegions[r + 1].start;
        if (s > gapStart && s < gapEnd) {
          if (e <= gapEnd + 0.2) {
            // Segment belongs to the end of region r
            e = gapStart;
            s = Math.max(relRegions[r].start, Number((e - origDur).toFixed(2)));
          } else {
            // Segment starts at the beginning of region r+1
            s = gapEnd;
            e = Math.max(s + 0.3, Math.min(winDur, e));
          }
          break;
        }
      }
      if (s < relRegions[0].start) s = relRegions[0].start;
      const lastReg = relRegions[relRegions.length - 1];
      if (s > lastReg.end) s = Math.max(lastReg.start, lastReg.end - 0.4);
    }

    // If end falls inside a silent gap, trim trailing silence cleanly
    if (findRegionContaining(e) === -1) {
      for (let r = 0; r < relRegions.length - 1; r++) {
        const gapStart = relRegions[r].end;
        const gapEnd = relRegions[r + 1].start;
        if (e > gapStart && e < gapEnd) {
          if (s < gapStart) {
            e = Math.max(s + 0.25, gapStart);
          } else {
            s = gapEnd;
            e = Math.min(relRegions[r + 1].end, Math.max(s + 0.3, s + origDur));
          }
          break;
        }
      }
      const lastReg = relRegions[relRegions.length - 1];
      if (e > lastReg.end) e = Math.max(s + 0.25, lastReg.end);
    }

    return {
      ...seg,
      start: Number(Math.max(0, Math.min(winDur - 0.2, s)).toFixed(2)),
      end: Number(Math.max(Math.min(winDur, s + 0.25), Math.min(winDur, e)).toFixed(2)),
    };
  });

  // Since the window was trimmed precisely to relRegions[0].start === 0,
  // anchor Segment #1 if the model placed an unnecessary phantom delay at the start of the window
  if (snapped.length > 0 && relRegions[0].start <= 0.05 && snapped[0].start > 0.65 && snapped[0].start < relRegions[0].end - 0.3) {
    snapped[0].start = 0;
  }

  // Enforce strict monotonic, non-overlapping order
  for (let i = 1; i < snapped.length; i++) {
    if (snapped[i].start < snapped[i - 1].end) {
      if (snapped[i].start < snapped[i - 1].start + 0.2) {
        snapped[i].start = Number(Math.min(winDur - 0.25, snapped[i - 1].end).toFixed(2));
      } else {
        // Trim previous end slightly at midpoint to prevent overlap
        snapped[i - 1].end = Number(Math.max(snapped[i - 1].start + 0.2, snapped[i].start).toFixed(2));
      }
    }
    if (snapped[i].end <= snapped[i].start + 0.2) {
      snapped[i].end = Number(Math.min(winDur, snapped[i].start + 0.45).toFixed(2));
    }
  }

  return snapped;
}

/**
 * Fallback sentence distribution strictly across active VAD speech regions (skipping all silence gaps).
 */
function distributeSentencesAcrossVadRegions(
  text: string,
  relRegions: SpeechRegion[],
  winDur: number
): Array<{ start: number; end: number; text: string }> {
  const sentences = text
    .split(/(?<=[。！？.!?\n])/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sentences.length === 0) return [];

  const activeRegions = relRegions.length > 0 ? relRegions : [{ start: 0, end: winDur }];
  const totalSpeechSec = activeRegions.reduce((acc, r) => acc + Math.max(0.1, r.end - r.start), 0) || 1;
  const totalChars = sentences.reduce((acc, s) => acc + Math.max(1, s.length), 0) || 1;

  // Map a cumulative speech-time coordinate [0, totalSpeechSec] -> actual window clock time
  const speechTimeToWindowSec = (st: number): number => {
    let remaining = Math.max(0, Math.min(totalSpeechSec, st));
    for (const r of activeRegions) {
      const len = Math.max(0.1, r.end - r.start);
      if (remaining <= len) {
        return Number((r.start + remaining).toFixed(2));
      }
      remaining -= len;
    }
    return Number(activeRegions[activeRegions.length - 1].end.toFixed(2));
  };

  let cursorSpeech = 0;
  return sentences.map((st) => {
    const share = (Math.max(1, st.length) / totalChars) * totalSpeechSec;
    const start = speechTimeToWindowSec(cursorSpeech);
    cursorSpeech += share;
    const end = Math.max(Number((start + 0.3).toFixed(2)), speechTimeToWindowSec(cursorSpeech));
    return { start, end: Math.min(winDur, end), text: st };
  });
}

function formatSecondsToClock(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

interface NativeWordToken {
  text: string;
  start: number;
  end: number;
  speaker?: string;
  languageCode?: string;
  blockIndex: number;
  startIndex?: number;
  endIndex?: number;
}

/**
 * Parse Protobuf Duration strings (e.g. "5.120s"), numeric seconds, { seconds, nanos }, or HH:MM:SS.mmm into seconds.
 */
function parseOffsetSeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^-?\d+(\.\d+)?s$/i.test(trimmed)) {
      const n = parseFloat(trimmed.slice(0, -1));
      return Number.isFinite(n) ? Math.max(0, n) : null;
    }
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      const n = parseFloat(trimmed);
      return Number.isFinite(n) ? Math.max(0, n) : null;
    }
    if (trimmed.includes(':')) {
      const parts = trimmed.replace(',', '.').split(':').map((p) => parseFloat(p));
      if (parts.every((p) => Number.isFinite(p))) {
        if (parts.length === 3) return Math.max(0, parts[0] * 3600 + parts[1] * 60 + parts[2]);
        if (parts.length === 2) return Math.max(0, parts[0] * 60 + parts[1]);
      }
    }
    return null;
  }
  if (value && typeof value === 'object') {
    const obj = value as { seconds?: number | string; nanos?: number };
    const secs = typeof obj.seconds === 'string' ? parseFloat(obj.seconds) : Number(obj.seconds ?? NaN);
    const nanos = Number(obj.nanos ?? 0);
    if (Number.isFinite(secs)) {
      return Math.max(0, secs + (Number.isFinite(nanos) ? nanos / 1e9 : 0));
    }
  }
  return null;
}

/**
 * Normalize app language hint into BCP-47 language_codes for gemini-transcribe-1.
 */
function resolveTranscribeLanguageCodes(languageHint?: string): string[] {
  if (!languageHint) return [];
  const raw = languageHint.trim();
  if (!raw || raw.toLowerCase() === 'auto') return [];
  const lower = raw.toLowerCase();
  const map: Record<string, string> = {
    'zh-tw': 'zh-TW',
    'zh-hk': 'zh-HK',
    'zh-cn': 'zh-CN',
    'en': 'en',
    'en-us': 'en-US',
    'en-gb': 'en-GB',
    'ja': 'ja',
    'ja-jp': 'ja-JP',
    'ko': 'ko',
    'ko-kr': 'ko-KR',
    'es': 'es',
    'fr': 'fr',
    'de': 'de',
    'vi': 'vi',
    'id': 'id',
  };
  return [map[lower] || raw];
}

/**
 * Extract native custom_vocabulary terms and deterministic "A => B" replacement pairs.
 */
function parseCustomVocabularyEntries(entries: string[]): {
  nativeTerms: string[];
  replacements: Array<{ from: string; to: string }>;
} {
  const termSet = new Set<string>();
  const replacements: Array<{ from: string; to: string }> = [];

  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const arrowParts = entry.split(/\s*(?:=>|->|→)\s*/);
    if (arrowParts.length >= 2) {
      const from = arrowParts[0].trim();
      const to = arrowParts[arrowParts.length - 1].trim();
      if (from && to && from !== to) {
        replacements.push({ from, to });
      }
      if (to) termSet.add(to);
    } else {
      termSet.add(entry);
    }
  }

  return {
    nativeTerms: Array.from(termSet).slice(0, 1000),
    replacements,
  };
}

function applyVocabReplacements(text: string, replacements: Array<{ from: string; to: string }>): string {
  if (!text || replacements.length === 0) return text;
  let out = text;
  for (const { from, to } of replacements) {
    if (!from) continue;
    const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const isAsciiWord = /^[A-Za-z0-9_]+$/.test(from);
    const regex = isAsciiWord ? new RegExp(`\\b${escaped}\\b`, 'gi') : new RegExp(escaped, 'g');
    out = out.replace(regex, to);
  }
  return out;
}

function formatSpeakerLabel(rawSpeaker: string | undefined, isTradChinese: boolean): string | undefined {
  if (!rawSpeaker) return undefined;
  const cleaned = rawSpeaker.trim();
  if (!cleaned) return undefined;
  const match = cleaned.match(/(\d+)/);
  if (match) {
    const num = parseInt(match[1], 10);
    const displayNum = Number.isFinite(num) ? (num === 0 ? 1 : num) : 1;
    return isTradChinese ? `發言者 ${displayNum}` : `Speaker ${displayNum}`;
  }
  return cleaned;
}

/**
 * Extract full transcript and native word-level timestamps from a gemini-transcribe-1 Interaction response.
 */
function extractWordsFromInteraction(interaction: any): {
  fullText: string;
  blockTexts: string[];
  words: NativeWordToken[];
} {
  const blockTexts: string[] = [];
  const words: NativeWordToken[] = [];

  const collectFromContentList = (contentList: any[]) => {
    if (!Array.isArray(contentList)) return;
    for (const item of contentList) {
      if (!item || typeof item !== 'object') continue;
      if (item.type !== 'text' && typeof item.text !== 'string' && !Array.isArray(item.annotations)) continue;

      const blockText = typeof item.text === 'string' ? item.text : '';
      const blockIndex = blockTexts.length;
      blockTexts.push(blockText);
      const blockUtf8 = blockText ? Buffer.from(blockText, 'utf8') : null;

      const annotations = Array.isArray(item.annotations) ? item.annotations : [];
      for (const ann of annotations) {
        if (!ann || typeof ann !== 'object') continue;
        if (ann.type && ann.type !== 'word_info') continue;

        const startSec = parseOffsetSeconds(ann.start_offset ?? ann.startOffset);
        const endSec = parseOffsetSeconds(ann.end_offset ?? ann.endOffset);
        if (startSec === null && endSec === null) continue;

        const startIdx = typeof ann.start_index === 'number' ? ann.start_index : undefined;
        const endIdx = typeof ann.end_index === 'number' ? ann.end_index : undefined;

        let wordText = typeof ann.text === 'string' ? ann.text : typeof ann.word === 'string' ? ann.word : '';
        if (!wordText && blockUtf8 && startIdx !== undefined && endIdx !== undefined && endIdx > startIdx) {
          wordText = blockUtf8.subarray(startIdx, Math.min(blockUtf8.length, endIdx)).toString('utf8');
        }
        wordText = wordText.trim();
        if (!wordText) continue;

        const s = startSec !== null ? startSec : Math.max(0, (endSec ?? 0) - 0.1);
        const e = endSec !== null ? Math.max(s, endSec) : s + 0.1;

        words.push({
          text: wordText,
          start: s,
          end: e,
          speaker: typeof ann.speaker === 'string' ? ann.speaker : typeof ann.speaker_tag === 'string' ? ann.speaker_tag : undefined,
          languageCode: typeof ann.language_code === 'string' ? ann.language_code : undefined,
          blockIndex,
          startIndex: startIdx,
          endIndex: endIdx,
        });
      }
    }
  };

  if (Array.isArray(interaction?.steps)) {
    for (const step of interaction.steps) {
      if (step?.type === 'model_output' || Array.isArray(step?.content)) {
        collectFromContentList(step.content);
      }
    }
  }
  if (words.length === 0 && Array.isArray(interaction?.outputs)) {
    collectFromContentList(interaction.outputs);
  }

  words.sort((a, b) => a.start - b.start || a.end - b.end);

  const outputText =
    (typeof interaction?.output_text === 'string' && interaction.output_text.trim()) ||
    blockTexts.filter(Boolean).join('\n').trim() ||
    words.map((w) => w.text).join(' ').trim();

  return { fullText: outputText, blockTexts, words };
}

const CJK_CHAR_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const SENTENCE_END_RE = /[。！？.!?…]+["”’」』》】\])]*$/;
const CLAUSE_BREAK_RE = /[，、；：,;:]$/;
const NO_SPACE_BEFORE_RE = /^[，。！？、：；,.!?;:)\]」』》】”’%…]/;
const NO_SPACE_AFTER_RE = /[(\[「『《【“‘/]$/;

function joinWordTokensSmart(tokens: NativeWordToken[]): string {
  let out = '';
  for (const tok of tokens) {
    const w = tok.text.trim();
    if (!w) continue;
    if (!out) {
      out = w;
      continue;
    }
    const prevChar = out[out.length - 1];
    const nextChar = w[0];
    if (NO_SPACE_BEFORE_RE.test(w) || NO_SPACE_AFTER_RE.test(out)) {
      out += w;
    } else if (CJK_CHAR_RE.test(prevChar) && CJK_CHAR_RE.test(nextChar)) {
      out += w;
    } else {
      out += ' ' + w;
    }
  }
  return out.trim();
}

/**
 * Compute visual reading width (CJK characters count as ~2 units, Latin chars as 1 unit)
 * so both Chinese and English subtitles wrap into readable 1-2 line SRT cues.
 */
function visualCueUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += CJK_CHAR_RE.test(ch) ? 2 : 1;
  }
  return units;
}

/**
 * Assemble broadcast-grade SRT subtitle segments directly from native gemini-transcribe-1 word timestamps.
 * Every cue's start/end is locked to exact word_info offsets (zero cumulative drift).
 */
function assembleSrtSegmentsFromWords(
  words: NativeWordToken[],
  blockTexts: string[],
  timeOffset: number,
  isTradChinese: boolean,
  vocabReplacements: Array<{ from: string; to: string }>
): Array<{ start: number; end: number; text: string; speaker?: string }> {
  if (!words.length) return [];

  const blockBuffers = blockTexts.map((t) => Buffer.from(t || '', 'utf8'));
  const segments: Array<{ start: number; end: number; text: string; speaker?: string }> = [];

  const extractCueText = (group: NativeWordToken[], nextWord?: NativeWordToken): string => {
    const first = group[0];
    const last = group[group.length - 1];

    // If all words come from the same text block with valid UTF-8 byte indices, slice verbatim from blockText
    // so punctuation, spacing, and formatting match the model's output_text exactly.
    if (
      first.blockIndex === last.blockIndex &&
      first.startIndex !== undefined &&
      last.endIndex !== undefined &&
      last.endIndex > first.startIndex &&
      blockBuffers[first.blockIndex] &&
      blockBuffers[first.blockIndex].length >= last.endIndex
    ) {
      const buf = blockBuffers[first.blockIndex];
      let endByte = last.endIndex;

      // Include immediately attached trailing punctuation between last word and next word
      const maxProbeByte =
        nextWord && nextWord.blockIndex === first.blockIndex && nextWord.startIndex !== undefined
          ? Math.min(buf.length, nextWord.startIndex)
          : Math.min(buf.length, last.endIndex + 12);
      if (maxProbeByte > endByte) {
        const between = buf.subarray(endByte, maxProbeByte).toString('utf8');
        const punctMatch = between.match(/^([，。！？、：；,.!?;:…]+["”’」』》】\])]*)/);
        if (punctMatch) {
          endByte += Buffer.byteLength(punctMatch[1], 'utf8');
        }
      }

      const sliced = buf.subarray(first.startIndex, endByte).toString('utf8').replace(/\s+/g, ' ').trim();
      if (sliced) {
        return applyVocabReplacements(sliced, vocabReplacements);
      }
    }

    return applyVocabReplacements(joinWordTokensSmart(group), vocabReplacements);
  };

  let currentGroup: NativeWordToken[] = [];
  let currentUnits = 0;

  const flushGroup = (nextWord?: NativeWordToken) => {
    if (currentGroup.length === 0) return;
    const text = extractCueText(currentGroup, nextWord);
    if (text) {
      const rawStart = timeOffset + currentGroup[0].start;
      const rawEnd = timeOffset + currentGroup[currentGroup.length - 1].end;
      const start = Number(Math.max(timeOffset, rawStart).toFixed(3));
      const end = Number(Math.max(start + 0.15, rawEnd).toFixed(3));
      const speaker = formatSpeakerLabel(currentGroup[0].speaker, isTradChinese);
      segments.push({ start, end, text, speaker });
    }
    currentGroup = [];
    currentUnits = 0;
  };

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const nextWord = i + 1 < words.length ? words[i + 1] : undefined;

    if (currentGroup.length > 0) {
      const first = currentGroup[0];
      const prev = currentGroup[currentGroup.length - 1];
      const gap = Math.max(0, word.start - prev.end);
      const currentDur = Math.max(0, prev.end - first.start);
      const speakerChanged = Boolean(word.speaker && prev.speaker && word.speaker !== prev.speaker);

      if (
        speakerChanged ||
        gap >= 0.65 ||
        (gap >= 0.42 && (currentDur >= 2.2 || currentUnits >= 28)) ||
        (currentDur >= 5.2 && currentUnits >= 20) ||
        currentDur >= 6.5 ||
        currentUnits + visualCueUnits(word.text) > 54
      ) {
        flushGroup(word);
      }
    }

    currentGroup.push(word);
    currentUnits += visualCueUnits(word.text) + (CJK_CHAR_RE.test(word.text) ? 0 : 1);

    // Inspect text including any immediately trailing punctuation in the source block
    const cuePreview = extractCueText(currentGroup, nextWord);
    const cueDur = Math.max(0, word.end - currentGroup[0].start);
    const nextGap = nextWord ? Math.max(0, nextWord.start - word.end) : 1.0;

    if (SENTENCE_END_RE.test(cuePreview) && (cueDur >= 0.85 || currentUnits >= 10 || nextGap >= 0.25)) {
      flushGroup(nextWord);
    } else if (CLAUSE_BREAK_RE.test(cuePreview) && (cueDur >= 2.6 || currentUnits >= 30 || nextGap >= 0.35)) {
      flushGroup(nextWord);
    }
  }

  flushGroup();
  return segments;
}

interface TranscribeJobInput {
  isBinaryUpload: boolean;
  rawAudioBuffer: Buffer | null;
  audioBase64?: string;
  uploadedFileId?: string;
  gcsUri?: string;
  enableDiarization: boolean;
  mimeType: string;
  languageHint?: string;
  offsetSeconds: number;
  generateSummary: boolean;
  audioDuration: number;
  fileName?: string;
  sampleType?: string;
  customVocabularyRaw?: string | string[];
  customKey?: string;
  platformConfig: PlatformConfig;
}

interface TranscribePipelineResult {
  ok: boolean;
  status: number;
  data?: any;
  error?: string;
  code?: string;
  isAuthError?: boolean;
}

interface AsyncTranscribeJob {
  id: string;
  status: 'processing' | 'completed' | 'failed';
  stage: string;
  createdAt: number;
  updatedAt: number;
  result?: any;
  error?: string;
  code?: string;
  isAuthError?: boolean;
  httpStatus?: number;
}

const transcribeJobs = new Map<string, AsyncTranscribeJob>();

function cleanupExpiredTranscribeJobs() {
  const now = Date.now();
  const ttlMs = 30 * 60 * 1000;
  for (const [id, job] of transcribeJobs.entries()) {
    if (now - job.updatedAt > ttlMs) {
      transcribeJobs.delete(id);
    }
  }
  // Cap map size to avoid unbounded memory growth
  if (transcribeJobs.size > 60) {
    const oldest = Array.from(transcribeJobs.entries()).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (let i = 0; i < oldest.length - 40; i++) {
      transcribeJobs.delete(oldest[i][0]);
    }
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err: any = new Error(`${label} exceeded ${Math.round(timeoutMs / 1000)}s timeout`);
      err.status = 504;
      err.code = 'UPSTREAM_TIMEOUT';
      reject(err);
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function parseTranscribeRequest(req: express.Request): TranscribeJobInput {
  const isBinaryUpload = Buffer.isBuffer(req.body);
  let audioBase64: string | undefined;
  let rawAudioBuffer: Buffer | null = null;
  let uploadedFileId: string | undefined;
  let gcsUri: string | undefined;
  let enableDiarization = true;
  let mimeType = 'audio/mp3';
  let languageHint: string | undefined;
  let offsetSeconds = 0;
  let generateSummary = true;
  let audioDuration = 0;
  let fileName: string | undefined;
  let sampleType: string | undefined;
  let customVocabularyRaw: string | string[] | undefined;

  if (isBinaryUpload) {
    const q = req.query;
    rawAudioBuffer = req.body as Buffer;
    mimeType = typeof q.mimeType === 'string' && q.mimeType ? q.mimeType : 'audio/wav';
    languageHint = typeof q.languageHint === 'string' && q.languageHint ? q.languageHint : undefined;
    offsetSeconds = Number(q.offsetSeconds) || 0;
    generateSummary = q.generateSummary !== 'false';
    enableDiarization = q.enableDiarization !== 'false';
    audioDuration = Number(q.audioDuration) || 0;
    fileName = typeof q.fileName === 'string' && q.fileName ? q.fileName : undefined;
    sampleType = typeof q.sampleType === 'string' && q.sampleType ? q.sampleType : undefined;
    if (typeof q.customVocabulary === 'string' && q.customVocabulary.trim()) {
      customVocabularyRaw = q.customVocabulary;
    } else if (typeof req.headers['x-custom-vocabulary'] === 'string' && req.headers['x-custom-vocabulary'].trim()) {
      try {
        customVocabularyRaw = decodeURIComponent(req.headers['x-custom-vocabulary']);
      } catch {
        customVocabularyRaw = req.headers['x-custom-vocabulary'];
      }
    }
  } else {
    const body = req.body || {};
    ({
      audioBase64,
      uploadedFileId,
      gcsUri,
      mimeType = 'audio/mp3',
      languageHint,
      offsetSeconds = 0,
      generateSummary = true,
      audioDuration = 0,
      fileName,
      sampleType,
      customVocabulary: customVocabularyRaw,
    } = body);
    if (typeof body.enableDiarization === 'boolean') {
      enableDiarization = body.enableDiarization;
    } else if (typeof body.enableDiarization === 'string') {
      enableDiarization = body.enableDiarization !== 'false';
    }
  }

  return {
    isBinaryUpload,
    rawAudioBuffer,
    audioBase64,
    uploadedFileId: typeof uploadedFileId === 'string' ? uploadedFileId.trim() || undefined : undefined,
    gcsUri: typeof gcsUri === 'string' ? gcsUri.trim() || undefined : undefined,
    enableDiarization,
    mimeType,
    languageHint,
    offsetSeconds,
    generateSummary,
    audioDuration,
    fileName,
    sampleType,
    customVocabularyRaw,
    customKey: getCustomApiKey(req),
    platformConfig: getPlatformConfigFromReq(req),
  };
}

/**
 * Core transcription pipeline shared by both async job queue (/api/transcribe-job) and sync /api/transcribe.
 *    - PRIMARY ENGINE: gemini-transcribe-1 via v1beta Interactions API (native word-level timestamps,
 *      speaker diarization <=15m, and up to 1,000 custom vocabulary terms -> direct SRT assembly with zero drift).
 *    - BACKUP ENGINE: Sample-accurate PCM16 Waveform VAD short-window lossless slicing + gemini-3.5-transcribe
 *      + per-window multimodal audio-grounded alignment (gemini-4-hydrogen -> 3.8 -> 3.7 -> 3.5).
 */
async function executeTranscriptionPipeline(
  input: TranscribeJobInput,
  onStage?: (stage: string) => void
): Promise<TranscribePipelineResult> {
  try {
    const reportStage = (stage: string) => {
      if (onStage) onStage(stage);
    };

    const {
      isBinaryUpload,
      mimeType,
      languageHint,
      offsetSeconds,
      generateSummary,
      audioDuration,
      fileName,
      sampleType,
      customVocabularyRaw,
      customKey,
      platformConfig,
    } = input;

    // Parse custom vocabulary list (supports array or newline/comma-separated text)
    const customVocabList: string[] = Array.isArray(customVocabularyRaw)
      ? customVocabularyRaw.map((v) => String(v || '').trim()).filter(Boolean)
      : typeof customVocabularyRaw === 'string'
      ? customVocabularyRaw
          .split(/[\n,，、;；]+/)
          .map((v) => v.trim())
          .filter(Boolean)
      : [];

    const vocabDirective =
      customVocabList.length > 0
        ? `\n\nCUSTOM VOCABULARY & DOMAIN GLOSSARY (CRITICAL ACCURACY HINT):
The speaker frequently uses the following proper nouns, brand names, people, technical terms, or preferred spellings. When audio sounds similar to any of these terms, you MUST prioritize these exact spellings (if written as "A => B", replace misheard A with exact term B):
${customVocabList.map((term) => `- ${term}`).join('\n')}`
        : '';

    const sampleMatch = matchSamplePreset(fileName, sampleType);
    const safeUploadId = sanitizeUploadId(input.uploadedFileId);
    const pendingUpload = safeUploadId ? pendingUploads.get(safeUploadId) : undefined;
    const validGcsUri = input.gcsUri && GCS_URI_REGEX.test(input.gcsUri) ? input.gcsUri : undefined;

    if (input.gcsUri && !validGcsUri) {
      return {
        ok: false,
        status: 400,
        error: 'GCS 雲端路徑格式不正確，請確認格式為 gs://bucket-name/path/to/audio.mp3',
      };
    }

    const hasInlineAudio = Boolean(
      (isBinaryUpload && input.rawAudioBuffer && input.rawAudioBuffer.length > 0) || input.audioBase64
    );
    const hasUploadedTempFile = Boolean(pendingUpload?.ready && pendingUpload.assembledPath);
    const hasAudio = hasInlineAudio || hasUploadedTempFile || Boolean(validGcsUri);

    if (!hasAudio && !sampleMatch) {
      return { ok: false, status: 400, error: 'Missing audio payload.' };
    }

    const timeOffset = Number(offsetSeconds) || 0;
    const estimatedDuration = Number(audioDuration) > 0 ? Number(audioDuration) : (sampleMatch?.duration || 60);

    // If using sample preset and no custom key is specified, serve benchmark preset directly
    if (sampleMatch && !customKey) {
      return {
        ok: true,
        status: 200,
        data: {
          fullTranscript: sampleMatch.fullTranscript,
          segments: sampleMatch.segments,
          summary: sampleMatch.summary,
          duration: sampleMatch.duration,
          offsetSeconds: timeOffset,
          isSampleBenchmark: true,
        },
      };
    }

    // Clean base64 string if data URL prefix exists
    let cleanBase64 = isBinaryUpload
      ? (input.rawAudioBuffer ? input.rawAudioBuffer.toString('base64') : '')
      : String(input.audioBase64 || '');
    if (!isBinaryUpload && cleanBase64) {
      if (cleanBase64.includes(',')) {
        cleanBase64 = cleanBase64.split(',')[1];
      }
      cleanBase64 = cleanBase64.replace(/\s+/g, '');
    }

    // Normalize mimeType
    let normalizedMime = mimeType || pendingUpload?.mimeType || 'audio/mp3';
    if (normalizedMime.includes('webm')) normalizedMime = 'audio/webm';
    else if (normalizedMime.includes('wav')) normalizedMime = 'audio/wav';
    else if (normalizedMime.includes('ogg')) normalizedMime = 'audio/ogg';
    else if (normalizedMime.includes('aac')) normalizedMime = 'audio/aac';
    else if (normalizedMime.includes('flac')) normalizedMime = 'audio/flac';
    else if (normalizedMime.includes('m4a') || normalizedMime.includes('mp4')) normalizedMime = 'audio/mp4';
    else if (normalizedMime.includes('mpeg') || normalizedMime.includes('mp3')) normalizedMime = 'audio/mp3';

    const rawAudioBuffer: Buffer | null = isBinaryUpload
      ? input.rawAudioBuffer
      : cleanBase64
      ? Buffer.from(cleanBase64, 'base64')
      : null;

    const parsedWav = normalizedMime === 'audio/wav' && rawAudioBuffer ? parsePcm16Wav(rawAudioBuffer) : null;
    const effectiveDuration = parsedWav ? Number(parsedWav.durationSec.toFixed(2)) : estimatedDuration;

    const { client: ai, platform: activePlatform } = createGenAIClient(platformConfig);
    const models = getPlatformModels(activePlatform);
    const isTradChinese = isTraditionalChineseHint(languageHint);
    let transportMode: 'files_api' | 'gcs_uri' | 'inline_compressed' | 'chunked_wav' = validGcsUri
      ? 'gcs_uri'
      : hasUploadedTempFile
      ? 'files_api'
      : normalizedMime === 'audio/wav'
      ? 'chunked_wav'
      : 'inline_compressed';

    // Build shared verbatim transcription prompt
    let transcriptionPrompt = '';
    if (isTradChinese) {
      transcriptionPrompt = `Please transcribe this audio recording accurately verbatim.
CRITICAL LANGUAGE AND SCRIPT DIRECTIVE:
1. Target language: Traditional Chinese (繁體中文 / 臺灣正體，zh-TW).
2. SCRIPT REQUIREMENT: You MUST transcribe and output all Chinese words EXCLUSIVELY in Traditional Chinese characters (正體繁體字).
3. STRICTLY PROHIBITED: Do NOT output Simplified Chinese characters under any circumstances (禁止輸出簡體字。例如請將「这个、发、会、电脑、软件、视频、质量、数据」寫為「這個、發、會、電腦、軟體、影片、品質、數據」等正體繁體字).
4. Use standard Traditional Chinese full-width punctuation (，。！？：；「」『』).
5. If this clip contains ONLY silence, tone, or non-speech background noise with zero spoken words, return an empty string.${vocabDirective}
Output ONLY the verbatim spoken text.`;
    } else if (languageHint) {
      transcriptionPrompt = `Please transcribe this audio recording accurately verbatim.
Include all spoken words, sentences, punctuation, and natural phrasing. The expected primary language is ${languageHint}.
If this clip contains ONLY silence or non-speech noise with zero spoken words, return an empty string.${vocabDirective}
Output ONLY the verbatim spoken text.`;
    } else {
      transcriptionPrompt = `Please transcribe this audio recording accurately verbatim.
Include all spoken words, sentences, punctuation, and natural phrasing. Preserve original language, punctuation, and speaker nuances.
If this clip contains ONLY silence or non-speech noise with zero spoken words, return an empty string.${vocabDirective}
Output ONLY the verbatim spoken text.`;
    }

    // Helper: Transcribe one audio clip with platform-aware model + fallbacks
    const transcribeClip = async (
      clipAudioPart: { inlineData: { mimeType: string; data: string } }
    ): Promise<{ text: string; error?: any }> => {
      let clipText = '';
      let lastErr: any = null;

      try {
        const resp = await generateContentWithRetry(
          ai,
          {
            model: models.transcribe,
            contents: [clipAudioPart, transcriptionPrompt],
          },
          4,
          platformConfig.apiKey
        );
        clipText = resp.text?.trim() || '';
      } catch (err: any) {
        lastErr = err;
        console.info(`[Transcribe] Model ${models.transcribe} reached fallback: ${err?.status || err?.code || 'attempted'}`);
      }

      if (!clipText && models.fallback !== models.transcribe) {
        try {
          const fallbackPromptText = isTradChinese
            ? `Transcribe all human speech in this audio clip verbatim strictly in TRADITIONAL CHINESE (繁體中文 / 臺灣正體，zh-TW). Never use Simplified Chinese characters.${vocabDirective}\nIf there is NO human speech at all, output strictly "NO_SPEECH".`
            : `Transcribe all human speech in this audio clip verbatim. ${languageHint ? `Language: ${languageHint}.` : ''}${vocabDirective}\nIf there is NO human speech at all, output strictly "NO_SPEECH".`;

          const fbResp = await generateContentWithRetry(
            ai,
            {
              model: models.fallback,
              contents: [clipAudioPart, fallbackPromptText],
              config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } },
            },
            3,
            platformConfig.apiKey
          );
          const candidate = fbResp.text?.trim() || '';
          clipText = candidate === 'NO_SPEECH' ? '' : candidate;
        } catch (fbErr: any) {
          lastErr = fbErr;
        }
      }

      if (!clipText && activePlatform === 'agent_platform' && lastErr) {
        try {
          const standardAi = new GoogleGenAI({
            apiKey: platformConfig.geminiApiKey || platformConfig.apiKey || process.env.GEMINI_API_KEY || '',
            apiVersion: 'v1beta',
            httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
          });
          const stdResp = await generateContentWithRetry(
            standardAi,
            {
              model: 'gemini-3.5-transcribe',
              contents: [clipAudioPart, transcriptionPrompt],
            },
            2
          );
          clipText = stdResp.text?.trim() || '';
        } catch (stdErr: any) {
          lastErr = stdErr;
        }
      }

      return { text: clipText, error: clipText ? undefined : lastErr };
    };

    const segmentOnlySchema = {
      type: Type.OBJECT,
      properties: {
        segments: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              start: { type: Type.NUMBER, description: 'Clip-relative start time in seconds (0 to clip duration)' },
              end: { type: Type.NUMBER, description: 'Clip-relative end time in seconds (0 to clip duration)' },
              text: { type: Type.STRING, description: 'Exact spoken subtitle text' },
              speaker: { type: Type.STRING, description: 'Optional speaker label' },
            },
            required: ['start', 'end', 'text'],
          },
        },
      },
      required: ['segments'],
    };

    // Helper: Align a short clip's verbatim transcript to its exact spoken timestamps using multimodal audio + VAD regions
    const alignClipWithAudio = async (
      clipAudioPart: { inlineData: { mimeType: string; data: string } },
      clipTranscript: string,
      clipDur: number,
      relRegions: SpeechRegion[]
    ): Promise<Array<{ start: number; end: number; text: string; speaker?: string }>> => {
      const regionsListing =
        relRegions.length > 0
          ? relRegions
              .map((r, i) => `  - Voice Region #${i + 1}: ${r.start.toFixed(2)}s to ${r.end.toFixed(2)}s (duration ${(r.end - r.start).toFixed(2)}s)`)
              .join('\n')
          : `  - Active Clip: 0.00s to ${clipDur.toFixed(2)}s`;

      const alignPrompt = `LISTEN CAREFULLY to this short ${clipDur.toFixed(2)}-second audio clip and align the verbatim transcript below to the EXACT spoken timestamps in the audio.

Verbatim transcript for this clip:
"""
${clipTranscript}
"""

MEASURED ACOUSTIC VOICE REGIONS (CLIP-RELATIVE 0.00s to ${clipDur.toFixed(2)}s):
${regionsListing}

STRICT VOICE-SYNCHRONIZATION RULES:
1. All \`start\` and \`end\` timestamps MUST be clip-relative seconds in [0.00, ${clipDur.toFixed(2)}] matching the EXACT moment each phrase is spoken in the attached audio.
2. Every subtitle segment MUST lie strictly inside the measured Voice Regions above—NEVER place spoken text inside silent gaps between Voice Regions.
3. Break long speech regions into concise, natural subtitle cues (1-2 lines, typically 2.0 to 5.5 seconds each) in exact chronological order, covering 100% of the verbatim transcript with ZERO overlaps.
4. Keep wording faithful to the verbatim transcript.${isTradChinese ? '\n5. CRITICAL: All subtitle text MUST be written strictly in Traditional Chinese (正體繁體中文, zh-TW). Never output Simplified Chinese.' : ''}${vocabDirective}

Return ONLY valid JSON: { "segments": [{ "start": number, "end": number, "text": string, "speaker": string }] }`;

      try {
        const alignResp = await generateContentWithRetry(
          ai,
          {
            model: models.general,
            contents: [clipAudioPart, alignPrompt],
            config: {
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              responseMimeType: 'application/json',
              responseSchema: segmentOnlySchema,
            },
          },
          2,
          platformConfig.apiKey
        );
        const parsed = JSON.parse(alignResp.text?.trim() || '{}');
        if (Array.isArray(parsed.segments) && parsed.segments.length > 0) {
          return snapSegmentsToVadRegions(parsed.segments, relRegions, clipDur);
        }
      } catch (alignErr: any) {
        console.info(`[VAD-Align] Multimodal short-window alignment fallback: ${alignErr?.status || alignErr?.code || 'attempted'}`);
      }

      // Deterministic waveform-locked fallback: distribute sentences strictly across active VAD speech regions
      return distributeSentencesAcrossVadRegions(clipTranscript, relRegions, clipDur);
    };

    let fullTranscript = '';
    const collectedGlobalSegments: Array<{ start: number; end: number; text: string; speaker?: string }> = [];
    let fatalApiError: any = null;
    let vadWindowCount = 0;
    let engineUsed: 'gemini-transcribe-1' | 'gemini-3.5-transcribe-vad' | 'gemini-3.5-transcribe' = 'gemini-transcribe-1';
    let nativeWordCount = 0;
    let fallbackReason: string | undefined;

    const { nativeTerms: nativeVocabTerms, replacements: vocabReplacements } = parseCustomVocabularyEntries(customVocabList);
    const transcribeLanguageCodes = resolveTranscribeLanguageCodes(languageHint);

    // ---------------- PRIMARY ENGINE: gemini-transcribe-1 (Interactions API, native word-level timestamps) ----------------
    // Supports:
    //   1. Google AI Studio Files API (up to 2 GB / 8 hours single call, auto-cleaned after completion)
    //   2. Agent Platform GCS URI (gs://bucket/path, up to 2 GB / 8 hours single call)
    //   3. Direct inline compressed audio (MP3/M4A/AAC/OGG/WebM) or WAV
    let primarySucceeded = false;
    let diarizationApplied = false;
    const canTryPrimaryInteractions = typeof (ai as any)?.interactions?.create === 'function';

    let uploadedGeminiFile: { name: string; uri: string; mimeType?: string } | null = null;
    try {
      // Upload assembled large temp file to Gemini Files API when running on Google AI Studio
      if (hasUploadedTempFile && pendingUpload?.assembledPath) {
        if (activePlatform === 'gemini_api' && typeof (ai as any)?.files?.upload === 'function') {
          reportStage('正在將大檔上傳至 Gemini Files API（支援最高 2 GB / 8 小時）...');
          const uploaded = await withTimeout<any>(
            (ai as any).files.upload({
              file: pendingUpload.assembledPath,
              config: {
                mimeType: normalizedMime,
                displayName: (fileName || pendingUpload.fileName || 'audio').slice(0, 120),
              },
            }),
            240_000,
            'Gemini Files API upload'
          );

          // Wait for ACTIVE state if file is still processing
          let fileState = uploaded?.state;
          let activeFileObj = uploaded;
          let pollCount = 0;
          while (fileState === 'PROCESSING' && pollCount < 40 && uploaded?.name) {
            reportStage(`Gemini Files API 處理中 (${pollCount * 3}s)...`);
            await new Promise((r) => setTimeout(r, 3000));
            activeFileObj = await (ai as any).files.get({ name: uploaded.name });
            fileState = activeFileObj?.state;
            pollCount++;
          }
          if (fileState === 'FAILED') {
            throw new Error('Gemini Files API 檔案處理失敗，請確認音訊格式是否完整。');
          }
          if (!activeFileObj?.uri || !activeFileObj?.name) {
            throw new Error('Gemini Files API 未回傳有效的檔案 URI。');
          }
          uploadedGeminiFile = {
            name: activeFileObj.name,
            uri: activeFileObj.uri,
            mimeType: activeFileObj.mimeType || normalizedMime,
          };
          transportMode = 'files_api';
          console.info(`[Gemini Files API] Uploaded ${pendingUpload.assembledSize || 0} bytes -> ${uploadedGeminiFile.name}`);
        } else {
          // Gemini Platform does not support Gemini Files API: read temp file if small enough for inline
          const stat = await fsp.stat(pendingUpload.assembledPath);
          if (stat.size <= 19 * 1024 * 1024) {
            const buf = await fsp.readFile(pendingUpload.assembledPath);
            cleanBase64 = buf.toString('base64');
            transportMode = 'inline_compressed';
          } else {
            return {
              ok: false,
              status: 400,
              error:
                'Gemini Platform 不支援 Gemini Files API，單檔超過 19 MB 時請切換至 Google AI Studio、使用「GCS 雲端路徑（gs://...）」，或改以自動分段轉錄。',
            };
          }
        }
      }

      const audioInputBlock = validGcsUri
        ? { type: 'audio', uri: validGcsUri, mime_type: normalizedMime }
        : uploadedGeminiFile
        ? { type: 'audio', uri: uploadedGeminiFile.uri, mime_type: uploadedGeminiFile.mimeType || normalizedMime }
        : cleanBase64
        ? { type: 'audio', data: cleanBase64, mime_type: normalizedMime }
        : null;

      if (canTryPrimaryInteractions && audioInputBlock) {
        const dynamicTimeoutMs = Math.max(
          120_000,
          Math.min(600_000, Math.round(effectiveDuration * 250) + 120_000)
        );

        const runGeminiTranscribe1 = async (useDiarization: boolean) => {
          const modeConfig: Record<string, any> = {
            type: 'verbatim',
            timestamp_granularities: ['word'],
          };
          if (useDiarization) {
            modeConfig.diarization_mode = 'speaker';
          }

          const transcriptionConfig: Record<string, any> = {
            mode: modeConfig,
          };
          if (transcribeLanguageCodes.length > 0) {
            transcriptionConfig.language_codes = transcribeLanguageCodes;
          }
          if (nativeVocabTerms.length > 0) {
            transcriptionConfig.custom_vocabulary = nativeVocabTerms;
          }

          return await withTimeout(
            (ai as any).interactions.create({
              model: models.primaryTranscribe || 'gemini-transcribe-1',
              input: [audioInputBlock],
              generation_config: {
                transcription_config: transcriptionConfig,
              },
              store: false,
            }),
            dynamicTimeoutMs,
            'gemini-transcribe-1'
          );
        };

        // Respect explicit user toggle; also respect Gemini Transcribe 1's 15-minute diarization ceiling
        const wantDiarization = Boolean(input.enableDiarization) && effectiveDuration <= 895;
        let allowDiarization = wantDiarization;
        const maxPrimaryAttempts = 3;

        for (let attempt = 1; attempt <= maxPrimaryAttempts; attempt++) {
          try {
            const transportLabel =
              transportMode === 'files_api'
                ? 'Files API 整檔直傳'
                : transportMode === 'gcs_uri'
                ? 'GCS 雲端路徑直傳'
                : transportMode === 'inline_compressed'
                ? '壓縮音訊直傳'
                : '高保真音訊';
            reportStage(
              attempt === 1
                ? `Gemini Transcribe 1（${transportLabel}）正在執行原生逐字時間軸辨識${allowDiarization ? '（含人聲標註）' : ''}...`
                : `Gemini Transcribe 1 自動重試中（第 ${attempt}/${maxPrimaryAttempts} 次）...`
            );
            console.info(
              `[Gemini-Transcribe-1] Primary request (${transportMode}): ${effectiveDuration.toFixed(2)}s (offset ${timeOffset.toFixed(2)}s, lang=${transcribeLanguageCodes.join(',') || 'auto'}, vocab=${nativeVocabTerms.length}, diarization=${allowDiarization}, timeout=${Math.round(dynamicTimeoutMs / 1000)}s)`
            );
            const interaction = await runGeminiTranscribe1(allowDiarization);
            reportStage('正在解析原生逐字時間戳並組裝 SRT 字幕...');
            const extracted = extractWordsFromInteraction(interaction);
            nativeWordCount = extracted.words.length;

            if (extracted.words.length > 0) {
              const assembled = assembleSrtSegmentsFromWords(
                extracted.words,
                extracted.blockTexts,
                timeOffset,
                isTradChinese,
                vocabReplacements
              );
              if (assembled.length > 0) {
                collectedGlobalSegments.push(...assembled);
                fullTranscript = applyVocabReplacements(
                  extracted.fullText || assembled.map((s) => s.text).join('\n'),
                  vocabReplacements
                );
                primarySucceeded = true;
                diarizationApplied = allowDiarization;
                engineUsed = 'gemini-transcribe-1';
                console.info(
                  `[Gemini-Transcribe-1] Success (${transportMode}): ${extracted.words.length} native words -> ${assembled.length} zero-drift SRT segments`
                );
                break;
              }
            }

            // If model returned no speech at all, verify against WAV silence detector before falling back
            if (!extracted.fullText) {
              const vadCheck = parsedWav ? detectVadAlignmentWindows(parsedWav, 32, 1.8) : null;
              if (vadCheck?.isSilentAudio) {
                fullTranscript = '';
                primarySucceeded = true;
                diarizationApplied = allowDiarization;
                engineUsed = 'gemini-transcribe-1';
                console.info('[Gemini-Transcribe-1] Confirmed silent audio segment (0 words).');
                break;
              }
            }

            fallbackReason = extracted.fullText
              ? 'gemini-transcribe-1 未回傳逐字時間戳，自動切換備援引擎'
              : 'gemini-transcribe-1 未偵測到語音輸出，自動切換備援引擎';
            console.info(`[Gemini-Transcribe-1] ${fallbackReason}`);
            break;
          } catch (primaryErr: any) {
            const errMsg = primaryErr?.message || String(primaryErr || '');
            const status = primaryErr?.status || primaryErr?.code;
            const formatted = formatApiError(primaryErr);

            // Immediately surface invalid API key errors without wasting retries
            if (
              formatted.isAuthError &&
              (errMsg.includes('API_KEY_INVALID') ||
                errMsg.includes('API key not valid') ||
                (activePlatform === 'gemini_api' && errMsg.includes('API_KEY_SERVICE_BLOCKED')))
            ) {
              return {
                ok: false,
                status: formatted.status,
                error: formatted.message,
                code: formatted.code,
                isAuthError: true,
              };
            }

            const isEndpointUnsupported =
              status === 404 ||
              status === 501 ||
              errMsg.includes('UNIMPLEMENTED') ||
              errMsg.toLowerCase().includes('not supported') ||
              errMsg.toLowerCase().includes('not found');

            // If diarization triggered a 400 error (e.g., audio > 15 min on GCS URI), retry immediately without diarization
            if (
              allowDiarization &&
              !isEndpointUnsupported &&
              (status === 400 || errMsg.toLowerCase().includes('diarization') || errMsg.includes('15'))
            ) {
              console.info(`[Gemini-Transcribe-1] Diarization rejected (${status || '400'}), retrying without diarization...`);
              allowDiarization = false;
              continue;
            }

            const isTransient =
              status === 429 ||
              status === 503 ||
              status === 500 ||
              status === 504 ||
              errMsg.includes('429') ||
              errMsg.includes('503') ||
              errMsg.includes('UNAVAILABLE') ||
              errMsg.includes('RESOURCE_EXHAUSTED') ||
              errMsg.includes('DEADLINE_EXCEEDED');

            if (isTransient && attempt < maxPrimaryAttempts) {
              const backoffMs = Math.round(1500 * Math.pow(2, attempt - 1) + Math.random() * 400);
              reportStage(
                `Gemini Transcribe 1 上游暫時忙碌 (${status || '503'})，將於 ${(backoffMs / 1000).toFixed(1)} 秒後自動重試（第 ${attempt + 1}/${maxPrimaryAttempts} 次）...`
              );
              console.info(
                `[Gemini-Transcribe-1] Transient upstream status (${status || errMsg.slice(0, 80)}), retrying (${attempt}/${maxPrimaryAttempts}) in ${backoffMs}ms...`
              );
              await new Promise((r) => setTimeout(r, backoffMs));
              continue;
            }

            // If URI-based request (Files API / GCS) failed completely and no inline audio is available for VAD fallback, surface clear error
            if ((uploadedGeminiFile || validGcsUri) && !cleanBase64 && !parsedWav) {
              return {
                ok: false,
                status: formatted.status || 500,
                error:
                  validGcsUri
                    ? `GCS 雲端路徑轉錄失敗：${formatted.message}（請確認此 GCP 專案憑證具備 ${validGcsUri} 的讀取權限且檔案格式正確）`
                    : `Files API 整檔轉錄失敗：${formatted.message}`,
                code: formatted.code,
                isAuthError: formatted.isAuthError,
              };
            }

            fallbackReason = `gemini-transcribe-1 暫時不可用 (${status || 'fallback'})，已自動切換備援引擎`;
            console.info(
              `[Gemini-Transcribe-1] (${activePlatform}) Falling back to ${models.transcribe} + VAD backup pipeline: ${errMsg.slice(0, 220)}`
            );
            break;
          }
        }
      }
    } finally {
      // Immediately clean up remote Gemini Files API file and local assembled temp file
      if (uploadedGeminiFile?.name && typeof (ai as any)?.files?.delete === 'function') {
        try {
          await (ai as any).files.delete({ name: uploadedGeminiFile.name });
          console.info(`[Gemini Files API] Cleaned up remote file: ${uploadedGeminiFile.name}`);
        } catch (delErr: any) {
          console.warn(`[Gemini Files API] Cleanup notice (${uploadedGeminiFile.name}):`, delErr?.message || delErr);
        }
      }
      if (safeUploadId) {
        await cleanupPendingUpload(safeUploadId);
      }
    }

    // ---------------- BACKUP ENGINE: Sample-Accurate PCM16 VAD Short-Window Pipeline (gemini-3.5-transcribe) ----------------
    if (!primarySucceeded && parsedWav) {
      engineUsed = 'gemini-3.5-transcribe-vad';
      const { windows, isSilentAudio } = detectVadAlignmentWindows(parsedWav, 32, 1.8);
      vadWindowCount = windows.length;
      reportStage(`切換備援引擎（Gemini 3.5 Transcribe + VAD），偵測到 ${windows.length} 個語音短窗...`);
      console.info(
        `[VAD-Transcribe Backup] Audio ${effectiveDuration.toFixed(2)}s (offset ${timeOffset.toFixed(2)}s) -> ${windows.length} sample-locked speech windows`
      );

      if (isSilentAudio || windows.length === 0) {
        fullTranscript = '';
      } else {
        // Process windows in controlled concurrency=2 batches (preserves exact order, avoids RPM spikes)
        const windowResults: Array<{
          transcript: string;
          segments: Array<{ start: number; end: number; text: string; speaker?: string }>;
          error?: any;
        }> = new Array(windows.length);

        const concurrency = 2;
        let nextIdx = 0;
        let completedWindows = 0;

        const worker = async (workerId: number) => {
          if (workerId > 0) {
            await new Promise((r) => setTimeout(r, 250));
          }
          while (true) {
            const idx = nextIdx++;
            if (idx >= windows.length || fatalApiError) break;

            const win = windows[idx];
            const sliced = slicePcm16Wav(parsedWav, win.startSec, win.endSec);
            const clipAudioPart = {
              inlineData: {
                mimeType: 'audio/wav',
                data: sliced.buffer.toString('base64'),
              },
            };

            const tr = await transcribeClip(clipAudioPart);
            if (tr.error) {
              const formatted = formatApiError(tr.error);
              if (formatted.isAuthError) {
                fatalApiError = tr.error;
                break;
              }
            }

            if (!tr.text) {
              windowResults[idx] = { transcript: '', segments: [], error: tr.error };
              continue;
            }

            // Recompute relative regions against exact sample-snapped actualStartSec
            const actualRelRegions: SpeechRegion[] = win.relRegions.map((rg) => ({
              start: Math.max(0, Number((win.startSec + rg.start - sliced.actualStartSec).toFixed(2))),
              end: Math.min(
                sliced.durationSec,
                Number((win.startSec + rg.end - sliced.actualStartSec).toFixed(2))
              ),
            }));

            const alignedRel = await alignClipWithAudio(
              clipAudioPart,
              tr.text,
              sliced.durationSec,
              actualRelRegions
            );

            // Anchor directly to sample-exact global timeline: timeOffset + sliced.actualStartSec + relSec
            const globalSegs = alignedRel.map((seg) => ({
              start: Number((timeOffset + sliced.actualStartSec + seg.start).toFixed(2)),
              end: Number(
                Math.max(
                  timeOffset + sliced.actualStartSec + seg.start + 0.25,
                  timeOffset + sliced.actualStartSec + seg.end
                ).toFixed(2)
              ),
              text: seg.text,
              speaker: seg.speaker,
            }));

            windowResults[idx] = { transcript: tr.text, segments: globalSegs };
            completedWindows++;
            reportStage(`備援 VAD 短窗引擎對齊中（${completedWindows} / ${windows.length} 窗）...`);
          }
        };

        await Promise.all(
          Array.from({ length: Math.min(concurrency, windows.length) }, (_, wId) => worker(wId))
        );

        if (fatalApiError) {
          const formatted = formatApiError(fatalApiError);
          return {
            ok: false,
            status: formatted.status,
            error: formatted.message,
            code: formatted.code,
            isAuthError: formatted.isAuthError,
          };
        }

        const transcriptParts: string[] = [];
        let firstNonFatalErr: any = null;
        for (const wr of windowResults) {
          if (!wr) continue;
          if (wr.error && !firstNonFatalErr) firstNonFatalErr = wr.error;
          if (wr.transcript) transcriptParts.push(wr.transcript);
          if (wr.segments.length > 0) collectedGlobalSegments.push(...wr.segments);
        }

        fullTranscript = transcriptParts.join('\n');
        if (!fullTranscript && firstNonFatalErr && !sampleMatch) {
          const formatted = formatApiError(firstNonFatalErr);
          return {
            ok: false,
            status: formatted.status,
            error: formatted.message,
            code: formatted.code,
            isAuthError: formatted.isAuthError,
          };
        }
      }
    } else if (!primarySucceeded) {
      // ---------------- FALLBACK PATH: Non-WAV audio (rare fallback if browser decode failed) ----------------
      engineUsed = 'gemini-3.5-transcribe';
      reportStage('使用備援 Gemini 3.5 Transcribe 轉錄音訊...');
      const audioPart = {
        inlineData: {
          mimeType: normalizedMime,
          data: cleanBase64,
        },
      };
      const tr = await transcribeClip(audioPart);
      if (!tr.text && sampleMatch) {
        return {
          ok: true,
          status: 200,
          data: {
            fullTranscript: sampleMatch.fullTranscript,
            segments: sampleMatch.segments,
            summary: sampleMatch.summary,
            duration: sampleMatch.duration,
            offsetSeconds: timeOffset,
            isSampleBenchmark: true,
          },
        };
      }
      if (!tr.text && tr.error) {
        const formatted = formatApiError(tr.error);
        return {
          ok: false,
          status: formatted.status,
          error: formatted.message,
          code: formatted.code,
          isAuthError: formatted.isAuthError,
        };
      }
      fullTranscript = tr.text;
      if (fullTranscript) {
        const alignedRel = await alignClipWithAudio(audioPart, fullTranscript, effectiveDuration, [
          { start: 0, end: effectiveDuration },
        ]);
        for (const seg of alignedRel) {
          collectedGlobalSegments.push({
            start: Number((timeOffset + seg.start).toFixed(2)),
            end: Number(Math.max(timeOffset + seg.start + 0.25, timeOffset + seg.end).toFixed(2)),
            text: seg.text,
            speaker: seg.speaker,
          });
        }
      }
    }

    // If benchmark preset matched and no live transcript returned
    if (!fullTranscript && sampleMatch) {
      return {
        ok: true,
        status: 200,
        data: {
          fullTranscript: sampleMatch.fullTranscript,
          segments: sampleMatch.segments,
          summary: sampleMatch.summary,
          duration: sampleMatch.duration,
          offsetSeconds: timeOffset,
          isSampleBenchmark: true,
        },
      };
    }

    // Final safety if chunk had zero speech
    if (!fullTranscript) {
      fullTranscript = '';
    }

    // Enforce global chronological monotonicity across all merged windows/cues without shifting native word starts forward
    collectedGlobalSegments.sort((a, b) => a.start - b.start);
    const minCueDur = engineUsed === 'gemini-transcribe-1' ? 0.12 : 0.2;
    for (let i = 1; i < collectedGlobalSegments.length; i++) {
      if (collectedGlobalSegments[i].start < collectedGlobalSegments[i - 1].end) {
        if (engineUsed === 'gemini-transcribe-1' && collectedGlobalSegments[i].start > collectedGlobalSegments[i - 1].start + minCueDur) {
          collectedGlobalSegments[i - 1].end = Number(collectedGlobalSegments[i].start.toFixed(3));
        } else {
          collectedGlobalSegments[i].start = Number(collectedGlobalSegments[i - 1].end.toFixed(3));
        }
      }
      if (collectedGlobalSegments[i].end <= collectedGlobalSegments[i].start + minCueDur) {
        collectedGlobalSegments[i].end = Number((collectedGlobalSegments[i].start + (engineUsed === 'gemini-transcribe-1' ? 0.15 : 0.4)).toFixed(3));
      }
    }

    const processedTranscript = isTradChinese ? s2tw(fullTranscript) : fullTranscript;

    const formattedSegments = collectedGlobalSegments.map((seg, idx) => {
      const start = Number(Math.max(timeOffset, seg.start).toFixed(3));
      const end = Number(Math.max(start + 0.12, seg.end).toFixed(3));
      const rawText = String(seg.text || '').trim();
      const rawSpeaker = !input.enableDiarization
        ? undefined
        : seg.speaker ||
          (sampleMatch
            ? idx % 2 === 0
              ? '主持人'
              : '專家來賓'
            : engineUsed === 'gemini-transcribe-1'
            ? isTradChinese
              ? '發言者 1'
              : 'Speaker 1'
            : `發言者 ${(idx % 2) + 1}`);
      return {
        id: idx + 1,
        start,
        end,
        startTimeStr: formatSecondsToSrt(start),
        endTimeStr: formatSecondsToSrt(end),
        text: isTradChinese ? s2tw(rawText) : rawText,
        ...(rawSpeaker ? { speaker: isTradChinese ? s2tw(rawSpeaker) : rawSpeaker } : {}),
      };
    });

    // Step 3: Generate structured summary grounded in the final voice-aligned timestamped segments
    let parsedSummary: any = null;
    if (generateSummary && formattedSegments.length > 0) {
      try {
        const timestampedScript = formattedSegments
          .map((s) => `[${formatSecondsToClock(s.start)}] (${Math.round(s.start)}s) ${s.text}`)
          .join('\n');

        const summaryPrompt = `Based on the following voice-aligned timestamped transcript, generate a comprehensive structured summary in Traditional Chinese (繁體中文 / 臺灣正體，zh-TW).
Use the EXACT timestamps from the transcript when creating topic chapters.
${isTradChinese ? '【強制字體規範】：所有內容必須使用標準正體繁體中文，嚴格禁止簡體字。' : ''}${vocabDirective}

Timestamped Transcript:
"""
${timestampedScript.slice(0, 32000)}
"""

Return ONLY valid JSON matching the schema.`;

        const summaryResp = await generateContentWithRetry(
          ai,
          {
            model: models.general,
            contents: summaryPrompt,
            config: {
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  executiveSummary: { type: Type.STRING },
                  keyPoints: { type: Type.ARRAY, items: { type: Type.STRING } },
                  actionItems: { type: Type.ARRAY, items: { type: Type.STRING } },
                  chapters: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        title: { type: Type.STRING },
                        timestamp: { type: Type.NUMBER },
                        timestampStr: { type: Type.STRING },
                        description: { type: Type.STRING },
                      },
                      required: ['title', 'timestamp', 'timestampStr', 'description'],
                    },
                  },
                  keywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                  toneAndSentiment: { type: Type.STRING },
                  targetAudience: { type: Type.STRING },
                },
                required: ['executiveSummary', 'keyPoints', 'actionItems', 'chapters', 'keywords'],
              },
            },
          },
          2,
          platformConfig.apiKey
        );

        parsedSummary = JSON.parse(summaryResp.text?.trim() || 'null');
      } catch {
        console.info('[Summary] Switched to compact summary fallback');
      }
    }

    const firstGlobalStart = formattedSegments.length > 0 ? formattedSegments[0].start : timeOffset;

    // Only emit a summary when explicitly requested AND genuinely generated (or preset match).
    // Returning null here ensures the frontend's dedicated POST /api/summarize step ALWAYS runs
    // across the complete assembled transcript instead of being poisoned by a chunk placeholder.
    let finalSummary: any = generateSummary ? parsedSummary || sampleMatch?.summary || null : null;

    if (finalSummary && Array.isArray(finalSummary.chapters)) {
      finalSummary = {
        ...finalSummary,
        chapters: finalSummary.chapters.map((ch: any) => {
          const ts = typeof ch.timestamp === 'number' && Number.isFinite(ch.timestamp) ? Math.max(0, ch.timestamp) : firstGlobalStart;
          return {
            ...ch,
            timestamp: Number(ts.toFixed(2)),
            timestampStr: formatSecondsToClock(ts),
          };
        }),
      };
    }

    if (finalSummary && isTradChinese) {
      finalSummary = convertSummaryToTrad(finalSummary);
    }

    return {
      ok: true,
      status: 200,
      data: {
        fullTranscript: processedTranscript,
        segments: formattedSegments,
        summary: finalSummary,
        duration: effectiveDuration,
        offsetSeconds: timeOffset,
        engineUsed,
        nativeWordCount,
        vadWindowCount,
        fallbackReason,
        transportMode,
        diarizationApplied,
      },
    };
  } catch (error: any) {
    console.error('Transcription error:', error);
    const formatted = formatApiError(error);
    return {
      ok: false,
      status: formatted.status,
      error: formatted.message,
      code: formatted.code,
      isAuthError: formatted.isAuthError,
    };
  }
}

/**
 * 0. Chunked Large-File Upload Assembly Endpoint (bypasses Cloud Run 32 MB single-request limit)
 * Browser uploads 8 MB raw binary chunks; server assembles into a temp file for Gemini Files API.
 */
app.post('/api/upload-chunk', async (req, res) => {
  try {
    cleanupExpiredUploads();
    const uploadId = sanitizeUploadId(String(req.query.uploadId || ''));
    const chunkIndex = Number(req.query.chunkIndex);
    const totalChunks = Number(req.query.totalChunks);
    const fileName = typeof req.query.fileName === 'string' ? req.query.fileName.slice(0, 180) : 'audio';
    const mimeType = typeof req.query.mimeType === 'string' && req.query.mimeType ? req.query.mimeType : 'audio/mp3';

    if (!uploadId) {
      return res.status(400).json({ error: '無效的 uploadId 格式。' });
    }
    if (!Number.isInteger(chunkIndex) || !Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 300 || chunkIndex < 0 || chunkIndex >= totalChunks) {
      return res.status(400).json({ error: '無效的分片索引或總分片數。' });
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: '分片內容為空。' });
    }

    await ensureUploadTmpDir();

    let record = pendingUploads.get(uploadId);
    if (!record) {
      record = {
        uploadId,
        fileName,
        mimeType,
        totalChunks,
        receivedChunks: new Set<number>(),
        ready: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      pendingUploads.set(uploadId, record);
    }

    const partPath = path.join(UPLOAD_TMP_DIR, `${uploadId}.part_${chunkIndex}`);
    await fsp.writeFile(partPath, req.body);
    record.receivedChunks.add(chunkIndex);
    record.updatedAt = Date.now();

    if (record.receivedChunks.size === record.totalChunks) {
      const assembledPath = path.join(UPLOAD_TMP_DIR, `${uploadId}.assembled`);
      const writeStream = fs.createWriteStream(assembledPath);
      let assembledSize = 0;

      for (let i = 0; i < record.totalChunks; i++) {
        const pPath = path.join(UPLOAD_TMP_DIR, `${uploadId}.part_${i}`);
        const buf = await fsp.readFile(pPath);
        assembledSize += buf.length;
        await new Promise<void>((resolve, reject) => {
          writeStream.write(buf, (err) => (err ? reject(err) : resolve()));
        });
        await fsp.unlink(pPath).catch(() => {});
      }

      await new Promise<void>((resolve, reject) => {
        writeStream.end(() => resolve());
        writeStream.on('error', reject);
      });

      record.assembledPath = assembledPath;
      record.assembledSize = assembledSize;
      record.ready = true;
      record.updatedAt = Date.now();

      return res.json({
        uploadId,
        ready: true,
        receivedChunks: record.receivedChunks.size,
        totalChunks: record.totalChunks,
        assembledSize,
        fileName: record.fileName,
        mimeType: record.mimeType,
      });
    }

    return res.json({
      uploadId,
      ready: false,
      receivedChunks: record.receivedChunks.size,
      totalChunks: record.totalChunks,
    });
  } catch (err: any) {
    console.error('Chunk upload error:', err);
    return res.status(500).json({ error: `大檔分片上傳失敗：${err?.message || '伺服器寫入錯誤'}` });
  }
});

/**
 * 1A. Async Transcription Job Submission (prevents Cloud Run / reverse-proxy 502/504 gateway timeouts)
 * Returns 202 Accepted with jobId immediately (<50ms) while transcription runs in the background.
 */
app.post('/api/transcribe-job', (req, res) => {
  try {
    cleanupExpiredTranscribeJobs();
    const input = parseTranscribeRequest(req);
    const sampleMatch = matchSamplePreset(input.fileName, input.sampleType);
    const safeUploadId = sanitizeUploadId(input.uploadedFileId);
    const hasUploadedFile = Boolean(safeUploadId && pendingUploads.get(safeUploadId)?.ready);
    const hasGcsUri = Boolean(input.gcsUri && GCS_URI_REGEX.test(input.gcsUri));
    const hasAudio = Boolean(
      (input.isBinaryUpload && input.rawAudioBuffer && input.rawAudioBuffer.length > 0) ||
        input.audioBase64 ||
        hasUploadedFile ||
        hasGcsUri
    );

    if (input.gcsUri && !hasGcsUri) {
      return res.status(400).json({ error: 'GCS 雲端路徑格式不正確，請使用 gs://bucket-name/file.mp3 格式。' });
    }
    if (!hasAudio && !sampleMatch) {
      return res.status(400).json({ error: 'Missing audio payload.' });
    }

    const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const now = Date.now();
    const job: AsyncTranscribeJob = {
      id: jobId,
      status: 'processing',
      stage: hasUploadedFile
        ? '已完成大檔組裝，準備透過 Gemini Files API 進行辨識...'
        : hasGcsUri
        ? '正在提交 GCS 雲端路徑給 Gemini Transcribe 1...'
        : '已收到音訊，正在啟動 Gemini Transcribe 1 原生逐字辨識...',
      createdAt: now,
      updatedAt: now,
    };
    transcribeJobs.set(jobId, job);

    // Execute asynchronously without holding the HTTP connection open
    void (async () => {
      try {
        const result = await executeTranscriptionPipeline(input, (stage) => {
          job.stage = stage;
          job.updatedAt = Date.now();
        });
        // Release binary audio buffers immediately to keep server memory low
        input.rawAudioBuffer = null;
        input.audioBase64 = undefined;

        if (result.ok) {
          job.status = 'completed';
          job.stage = '辨識完成';
          job.result = result.data;
          job.httpStatus = 200;
        } else {
          job.status = 'failed';
          job.stage = '辨識失敗';
          job.error = result.error || '轉錄處理失敗';
          job.code = result.code;
          job.isAuthError = result.isAuthError;
          job.httpStatus = result.status || 500;
        }
        job.updatedAt = Date.now();
      } catch (bgErr: any) {
        input.rawAudioBuffer = null;
        input.audioBase64 = undefined;
        const formatted = formatApiError(bgErr);
        job.status = 'failed';
        job.stage = '辨識失敗';
        job.error = formatted.message;
        job.code = formatted.code;
        job.isAuthError = formatted.isAuthError;
        job.httpStatus = formatted.status || 500;
        job.updatedAt = Date.now();
      }
    })();

    return res.status(202).json({
      jobId,
      status: job.status,
      stage: job.stage,
    });
  } catch (error: any) {
    console.error('Async transcribe job init error:', error);
    const formatted = formatApiError(error);
    return res.status(formatted.status || 500).json({
      error: formatted.message,
      code: formatted.code,
      isAuthError: formatted.isAuthError,
    });
  }
});

/**
 * 1B. Poll Async Transcription Job Status
 */
app.get('/api/transcribe-job/:jobId', (req, res) => {
  cleanupExpiredTranscribeJobs();
  const job = transcribeJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({
      error: '找不到該轉錄任務或任務已過期，請重試。',
      code: 'JOB_NOT_FOUND',
    });
  }

  const elapsedSec = Math.max(0, Math.round((Date.now() - job.createdAt) / 1000));
  if (job.status === 'processing') {
    return res.json({
      jobId: job.id,
      status: 'processing',
      stage: job.stage,
      elapsedSec,
    });
  }

  if (job.status === 'completed') {
    const payload = {
      jobId: job.id,
      status: 'completed',
      stage: job.stage,
      elapsedSec,
      result: job.result,
    };
    transcribeJobs.delete(job.id);
    return res.json(payload);
  }

  const errPayload = {
    jobId: job.id,
    status: 'failed',
    stage: job.stage,
    elapsedSec,
    error: job.error || '轉錄失敗',
    code: job.code,
    isAuthError: job.isAuthError,
    httpStatus: job.httpStatus || 500,
  };
  transcribeJobs.delete(job.id);
  return res.status(200).json(errPayload);
});

/**
 * 1C. Synchronous Transcribe Endpoint (kept for backwards compatibility)
 */
app.post('/api/transcribe', async (req, res) => {
  const input = parseTranscribeRequest(req);
  const result = await executeTranscriptionPipeline(input);
  input.rawAudioBuffer = null;
  input.audioBase64 = undefined;

  if (result.ok) {
    return res.status(200).json(result.data);
  }
  return res.status(result.status || 500).json({
    error: result.error,
    code: result.code,
    isAuthError: result.isAuthError,
  });
});

/**
 * 2. Batched & Context-Aware Subtitle Translation Engine (with Async Job Queue)
 * Splits long transcripts (e.g. 40+ min / 600+ segments) into ~45-segment batches with surrounding context,
 * sticks to the fastest healthy cascade model after batch 1, retries/splits truncated batches,
 * and NEVER emits fake "[Language] original" placeholders.
 */
interface AsyncTranslateJob {
  id: string;
  status: 'processing' | 'completed' | 'failed';
  stage: string;
  progress: {
    completedBatches: number;
    totalBatches: number;
    completedSegments: number;
    totalSegments: number;
  };
  createdAt: number;
  updatedAt: number;
  result?: any;
  error?: string;
  code?: string;
  isAuthError?: boolean;
  httpStatus?: number;
}

const translateJobs = new Map<string, AsyncTranslateJob>();
const TRANSLATE_JOB_TTL_MS = 15 * 60 * 1000;

function cleanupExpiredTranslateJobs() {
  const now = Date.now();
  for (const [id, job] of translateJobs.entries()) {
    if (now - job.updatedAt > TRANSLATE_JOB_TTL_MS) {
      translateJobs.delete(id);
    }
  }
  while (translateJobs.size > 60) {
    const oldestKey = translateJobs.keys().next().value;
    if (!oldestKey) break;
    translateJobs.delete(oldestKey);
  }
}

const TRANSLATE_RESPONSE_SCHEMA = {
  type: Type.ARRAY,
  items: {
    type: Type.OBJECT,
    properties: {
      id: { type: Type.INTEGER },
      anchor: { type: Type.STRING },
      text: { type: Type.STRING },
    },
    required: ['id', 'anchor', 'text'],
  },
};

interface RawTranslatedEntry {
  id: number;
  anchor?: string;
  text: string;
}

function parseTranslationArrayJson(rawText: string): RawTranslatedEntry[] | null {
  const cleanJson = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const tryParse = (s: string) => {
    try {
      const parsed = JSON.parse(s);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(cleanJson);
  if (direct) return direct;
  const matchArr = cleanJson.match(/\[[\s\S]*\]/);
  if (matchArr) {
    return tryParse(matchArr[0]);
  }
  return null;
}

function isAnchorAligned(returnedAnchor: string | undefined, sourceText: string): boolean {
  const srcNorm = String(sourceText || '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  if (!srcNorm) return true;
  const ancNorm = String(returnedAnchor || '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  if (!ancNorm) return false;
  const checkLen = Math.min(ancNorm.length, srcNorm.length, 8);
  if (checkLen === 0) return false;
  if (srcNorm.startsWith(ancNorm.slice(0, checkLen))) return true;
  // Also accept if the first whitespace-delimited token matches verbatim (handles punctuation/contraction tweaks)
  const srcFirstWord = String(sourceText || '')
    .trim()
    .split(/\s+/)[0]
    ?.replace(/[^\p{L}\p{N}]/gu, '')
    .toLowerCase();
  const ancFirstWord = String(returnedAnchor || '')
    .trim()
    .split(/\s+/)[0]
    ?.replace(/[^\p{L}\p{N}]/gu, '')
    .toLowerCase();
  return Boolean(srcFirstWord && ancFirstWord && srcFirstWord === ancFirstWord);
}

async function executeTranslationPipeline(
  body: any,
  platformConfig: ReturnType<typeof getPlatformConfigFromReq>,
  onProgress?: (
    stage: string,
    progress: { completedBatches: number; totalBatches: number; completedSegments: number; totalSegments: number }
  ) => void
): Promise<{ ok: boolean; status: number; data?: any; error?: string; code?: string; isAuthError?: boolean }> {
  try {
    const {
      segments,
      targetLanguage = 'en',
      targetLanguageName = 'English',
      fileName,
      sampleType,
      customVocabulary = [],
    } = body || {};

    if (!segments || !Array.isArray(segments) || segments.length === 0) {
      return { ok: false, status: 400, error: 'No subtitle segments provided for translation.' };
    }

    const sampleMatch = matchSamplePreset(fileName, sampleType);
    const customKey = platformConfig.apiKey;

    // If sample preset translation exists and no custom key is provided
    if (sampleMatch && sampleMatch.translations[targetLanguage] && !customKey) {
      return {
        ok: true,
        status: 200,
        data: {
          languageCode: targetLanguage,
          languageName: targetLanguageName,
          translatedAt: new Date().toISOString(),
          segments: sampleMatch.translations[targetLanguage],
        },
      };
    }

    const { client: ai, platform: activePlatform } = createGenAIClient(platformConfig);
    const models = getPlatformModels(activePlatform);
    const isTradChinese = isTraditionalChineseHint(targetLanguage);

    const vocabList: string[] = Array.isArray(customVocabulary)
      ? customVocabulary.map((v: any) => String(v || '').trim()).filter(Boolean)
      : [];
    const vocabDirective =
      vocabList.length > 0
        ? `\nCustom glossary / proper nouns (preserve exact brand/term spellings or preferred terms):\n${vocabList.map((v) => `- ${v}`).join('\n')}\n`
        : '';

    const segmentList = segments.map((s: any, idx: number) => ({
      id: typeof s.id === 'number' ? s.id : idx + 1,
      text: String(s.text || ''),
    }));

    const BATCH_SIZE = 50;
    const batches: Array<{
      index: number;
      items: Array<{ id: number; text: string }>;
      contextPrev: string[];
      contextNext: string[];
    }> = [];

    for (let start = 0; start < segmentList.length; start += BATCH_SIZE) {
      const items = segmentList.slice(start, start + BATCH_SIZE);
      const contextPrev = segmentList.slice(Math.max(0, start - 2), start).map((s) => s.text);
      const contextNext = segmentList.slice(start + items.length, start + items.length + 2).map((s) => s.text);
      batches.push({ index: batches.length, items, contextPrev, contextNext });
    }

    const totalBatches = batches.length;
    const totalSegments = segmentList.length;
    let completedBatches = 0;
    let completedSegments = 0;
    // Sticky model: once batch 1 discovers the fastest healthy model, subsequent batches start directly on it
    let stickyModel = models.general || 'gemini-helium';

    const reportProgress = (stage: string) => {
      try {
        onProgress?.(stage, {
          completedBatches,
          totalBatches,
          completedSegments,
          totalSegments,
        });
      } catch {
        // ignore callback errors
      }
    };

    /**
     * Strict 1-to-1 row alignment validator:
     * 1. Exact item count (no merged/skipped/extra lines).
     * 2. 100% of expected IDs present with non-empty translated text.
     * 3. Verbatim source anchor check: >= 92% overall match AND zero runs of 2+ consecutive mismatches
     *    (a merged line causes cascading anchor mismatches from the merge point onward, which is caught 100%).
     */
    const validateAndExtractTranslations = (
      parsed: RawTranslatedEntry[] | null,
      items: Array<{ id: number; text: string }>,
      requireStrictAnchor = true
    ): { ok: boolean; results?: Array<{ id: number; text: string }>; reason?: string } => {
      if (!parsed || parsed.length === 0) {
        return { ok: false, reason: '模型未回傳有效的 JSON 翻譯陣列' };
      }
      if (parsed.length !== items.length) {
        return {
          ok: false,
          reason: `翻譯筆數不符（預期 ${items.length} 句，實際回傳 ${parsed.length} 句，疑似發生跨行合併或漏譯）`,
        };
      }

      const byId = new Map<number, RawTranslatedEntry>();
      for (const entry of parsed) {
        if (entry && typeof entry.id === 'number' && typeof entry.text === 'string' && entry.text.trim()) {
          byId.set(entry.id, {
            id: entry.id,
            anchor: typeof entry.anchor === 'string' ? entry.anchor : '',
            text: entry.text.trim(),
          });
        }
      }

      if (byId.size !== items.length) {
        return {
          ok: false,
          reason: `翻譯 ID 覆蓋不完整（預期 ${items.length} 筆不重複 ID，實際吻合 ${byId.size} 筆）`,
        };
      }

      let alignedCount = 0;
      let consecutiveMismatch = 0;
      let maxConsecutiveMismatch = 0;

      for (const orig of items) {
        const entry = byId.get(orig.id);
        if (!entry) {
          return { ok: false, reason: `缺少字幕 ID #${orig.id} 的譯文` };
        }
        if (isAnchorAligned(entry.anchor, orig.text)) {
          alignedCount++;
          consecutiveMismatch = 0;
        } else {
          consecutiveMismatch++;
          if (consecutiveMismatch > maxConsecutiveMismatch) {
            maxConsecutiveMismatch = consecutiveMismatch;
          }
        }
      }

      if (requireStrictAnchor) {
        const alignRatio = alignedCount / items.length;
        if (maxConsecutiveMismatch >= 2 || alignRatio < 0.92) {
          return {
            ok: false,
            reason: `偵測到跨行合併或位移錯位（錨點吻合率 ${Math.round(alignRatio * 100)}%，連續錯位 ${maxConsecutiveMismatch} 句）`,
          };
        }
      }

      return {
        ok: true,
        results: items.map((orig) => ({
          id: orig.id,
          text: byId.get(orig.id)!.text,
        })),
      };
    };

    const translateChunkRecursive = async (
      items: Array<{ id: number; text: string }>,
      contextPrev: string[],
      contextNext: string[],
      batchLabel: string,
      depth = 0
    ): Promise<Array<{ id: number; text: string }>> => {
      // Lightweight flash-lite models are much more accurate at 1:1 row alignment on <= 30 lines
      if (stickyModel.includes('flash-lite') && items.length > 30 && depth === 0) {
        const mid = Math.ceil(items.length / 2);
        const left = items.slice(0, mid);
        const right = items.slice(mid);
        const leftRes = await translateChunkRecursive(
          left,
          contextPrev,
          right.slice(0, 2).map((s) => s.text),
          `${batchLabel} (1/2)`,
          depth + 1
        );
        await new Promise((r) => setTimeout(r, 600));
        const rightRes = await translateChunkRecursive(
          right,
          left.slice(-2).map((s) => s.text),
          contextNext,
          `${batchLabel} (2/2)`,
          depth + 1
        );
        return [...leftRes, ...rightRes];
      }

      const contextBlock =
        contextPrev.length > 0 || contextNext.length > 0
          ? `\nRead-only surrounding context (DO NOT include in output JSON):\n${
              contextPrev.length > 0 ? `Before: ${contextPrev.join(' ')}\n` : ''
            }${contextNext.length > 0 ? `After: ${contextNext.join(' ')}\n` : ''}`
          : '';

      const compactInputLines = items.map((it) => `[${it.id}] ${it.text}`).join('\n');
      const exampleLine10 = isTradChinese
        ? '不管怎樣，我們繼續，因為這份簡報是'
        : `natural ${targetLanguageName} translation of line 10 words only`;
      const exampleLine11 = isTradChinese
        ? '關於 IT 維運的。'
        : `natural ${targetLanguageName} translation of line 11 words only`;

      const prompt = `You are a professional subtitle translator and localization specialist.
Translate EVERY numbered subtitle line below into natural, accurate "${targetLanguageName}" (language code: ${targetLanguage}).

STRICT 1-TO-1 ALIGNMENT RULES (CRITICAL):
1. Return a JSON array with EXACTLY ${items.length} objects in the EXACT same order, matching every input integer "id".
2. NEVER merge, combine, split, skip, or reorder adjacent lines. If a sentence is split across two subtitle lines (e.g. line [k] ends mid-sentence and line [k+1] continues it), translate ONLY the exact words present in line [k] for item [k], and translate ONLY the words present in line [k+1] for item [k+1].
3. For EVERY item, set "anchor" to the EXACT first 2–3 words (or first 4–6 characters for CJK) copied VERBATIM from input line [id] BEFORE translating it into "text".
4. Preserve proper nouns, product names, and technical acronyms (e.g. NetScout, AIOps, SIEM, SOAR, API).
5. NEVER prefix translations with "[${targetLanguageName}]" or leave source language untranslated unless it is a proper noun/acronym.
${isTradChinese ? '6. 【強制正體繁體中文】：所有中文字元必須使用臺灣標準正體繁體中文（zh-TW），嚴格禁止任何簡體字。\n' : ''}
Example of CORRECT cross-line split handling (DO NOT merge):
Input:
[10] Anyway, let's move on because this presentation is
[11] about IT operations.
Output:
[
  {"id": 10, "anchor": "Anyway, let's", "text": "${exampleLine10}"},
  {"id": 11, "anchor": "about IT", "text": "${exampleLine11}"}
]
${vocabDirective}${contextBlock}
Input lines (${items.length} items):
${compactInputLines}

Return ONLY valid JSON matching: [{"id": number, "anchor": string, "text": string}].`;

      let lastErr: any = null;
      let wasUpstreamBusy = false;
      let wasRateLimited = false;
      let wasAlignmentDrift = false;

      try {
        const response = await generateContentWithRetry(
          ai,
          {
            model: stickyModel,
            contents: prompt,
            config: {
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              responseMimeType: 'application/json',
              responseSchema: TRANSLATE_RESPONSE_SCHEMA,
            },
          },
          FLASH_CASCADE_MODELS.length,
          platformConfig.apiKey,
          (activeModel, _attempt, reason) => {
            if (reason) {
              reportProgress(`${batchLabel}：${reason}...`);
            }
          }
        );

        if ((response as any)?._usedModel) {
          stickyModel = (response as any)._usedModel;
        }

        const parsed = parseTranslationArrayJson(response.text?.trim() || '');
        const check = validateAndExtractTranslations(parsed, items, true);
        if (check.ok && check.results) {
          return check.results;
        }
        wasAlignmentDrift = true;
        console.info(`[Translate Alignment] ${batchLabel} (${stickyModel}): ${check.reason}`);
        lastErr = new Error(check.reason || '字幕對齊檢驗未通過');
      } catch (err: any) {
        lastErr = err;
        const msg = String(err?.message || '');
        const code = err?.status || err?.code;
        wasRateLimited = code === 429 || msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED');
        wasUpstreamBusy =
          wasRateLimited ||
          code === 503 ||
          code === 500 ||
          msg.includes('503') ||
          msg.includes('UNAVAILABLE');
      }

      // Split in half for alignment drift, merge detection, JSON truncation, or parse failure (NOT 503/429 spikes)
      if (!wasUpstreamBusy && items.length > 10 && depth < 3) {
        const mid = Math.ceil(items.length / 2);
        const left = items.slice(0, mid);
        const right = items.slice(mid);
        reportProgress(
          wasAlignmentDrift
            ? `${batchLabel} 偵測到句數位移，自動拆分細化以確保 100% 逐句對齊...`
            : `${batchLabel} 內容較長，自動拆分為兩段重試...`
        );
        const leftRes = await translateChunkRecursive(
          left,
          contextPrev,
          right.slice(0, 2).map((s) => s.text),
          `${batchLabel} (上)`,
          depth + 1
        );
        await new Promise((r) => setTimeout(r, 600));
        const rightRes = await translateChunkRecursive(
          right,
          left.slice(-2).map((s) => s.text),
          contextNext,
          `${batchLabel} (下)`,
          depth + 1
        );
        return [...leftRes, ...rightRes];
      }

      // Smart rotation rescue with cooldown (waits longer on 429 so per-minute RPM bucket replenishes)
      const rescueModels = Array.from(
        new Set(['gemini-3.5-flash', 'gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'])
      );
      const rescueAi = new GoogleGenAI({
        apiKey: platformConfig.apiKey || process.env.GEMINI_API_KEY || '',
        apiVersion: 'v1beta',
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      for (let rIdx = 0; rIdx < rescueModels.length; rIdx++) {
        const rescueModel = rescueModels[rIdx];
        // If we are about to rescue with flash-lite on a large chunk (> 25), split recursively first
        if (rescueModel.includes('flash-lite') && items.length > 25 && depth < 3) {
          stickyModel = rescueModel;
          const mid = Math.ceil(items.length / 2);
          const left = items.slice(0, mid);
          const right = items.slice(mid);
          const leftRes = await translateChunkRecursive(
            left,
            contextPrev,
            right.slice(0, 2).map((s) => s.text),
            `${batchLabel} (上)`,
            depth + 1
          );
          await new Promise((r) => setTimeout(r, 600));
          const rightRes = await translateChunkRecursive(
            right,
            left.slice(-2).map((s) => s.text),
            contextNext,
            `${batchLabel} (下)`,
            depth + 1
          );
          return [...leftRes, ...rightRes];
        }

        const waitMs = wasRateLimited && rIdx === 0 ? 12_000 : (rIdx + 1) * 3000 + Math.round(Math.random() * 500);
        reportProgress(
          wasRateLimited && rIdx === 0
            ? `${batchLabel} 達每分鐘速率上限，等待 12 秒配額重置後改以 ${rescueModel} 自動續傳...`
            : `${batchLabel} 上游暫時繁忙，${(waitMs / 1000).toFixed(1)} 秒後改以 ${rescueModel} 自動續傳...`
        );
        await new Promise((r) => setTimeout(r, waitMs));

        try {
          const isLite = rescueModel.includes('flash-lite');
          const rescueRes = await withTimeout(
            rescueAi.models.generateContent({
              model: rescueModel,
              contents: prompt,
              config: {
                thinkingConfig: { thinkingLevel: isLite ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW },
                responseMimeType: 'application/json',
                responseSchema: TRANSLATE_RESPONSE_SCHEMA,
              },
            }),
            35_000,
            rescueModel
          );
          const parsed = parseTranslationArrayJson(rescueRes.text?.trim() || '');
          // Require 100% exact count & ID match + strict anchor check (relax anchor only on final small chunk <= 10 at max depth)
          const check = validateAndExtractTranslations(parsed, items, !(items.length <= 10 && rIdx === rescueModels.length - 1));
          if (check.ok && check.results) {
            stickyModel = rescueModel;
            return check.results;
          }
          console.info(`[Translate Rescue Alignment] ${batchLabel} (${rescueModel}): ${check.reason}`);
          lastErr = new Error(check.reason || '字幕對齊檢驗未通過');
        } catch (rescueErr: any) {
          lastErr = rescueErr;
          const rMsg = String(rescueErr?.message || '');
          if (rescueErr?.status === 429 || rMsg.includes('429') || rMsg.includes('RESOURCE_EXHAUSTED')) {
            wasRateLimited = true;
          }
        }
      }

      throw lastErr || new Error(`${batchLabel} 翻譯失敗`);
    };

    const batchResults: Array<Array<{ id: number; text: string }>> = new Array(totalBatches);

    // Run batches sequentially with gentle 1s pacing to stay smoothly inside RPM quotas
    for (let i = 0; i < totalBatches; i++) {
      const b = batches[i];
      const batchNum = b.index + 1;
      reportProgress(
        i === 0
          ? `正在翻譯第 1 / ${totalBatches} 批（共 ${totalSegments} 句字幕）...`
          : `正在翻譯第 ${batchNum} / ${totalBatches} 批（已完成 ${completedSegments} / ${totalSegments} 句，模型：${stickyModel}）...`
      );
      batchResults[b.index] = await translateChunkRecursive(
        b.items,
        b.contextPrev,
        b.contextNext,
        `第 ${batchNum} / ${totalBatches} 批`
      );
      completedBatches++;
      completedSegments += b.items.length;
      reportProgress(
        completedBatches === totalBatches
          ? `已完成全部 ${totalSegments} 句翻譯（模型：${stickyModel}）`
          : `已完成 ${completedBatches} / ${totalBatches} 批（${completedSegments} / ${totalSegments} 句，模型：${stickyModel}）...`
      );

      if (i + 1 < totalBatches) {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    let translatedList = batchResults.flat();

    if (isTradChinese) {
      translatedList = translatedList.map((seg) => ({
        ...seg,
        text: s2tw(String(seg.text || '')),
      }));
    }

    return {
      ok: true,
      status: 200,
      data: {
        languageCode: targetLanguage,
        languageName: targetLanguageName,
        translatedAt: new Date().toISOString(),
        modelUsed: stickyModel,
        segments: translatedList,
      },
    };
  } catch (error: any) {
    console.error('Translation error:', error);
    const formatted = formatApiError(error);
    return {
      ok: false,
      status: formatted.status || 500,
      error: formatted.message || '字幕翻譯失敗，請稍後再試。',
      code: formatted.code,
      isAuthError: formatted.isAuthError,
    };
  }
}

/**
 * 2A. Async Subtitle Translation Job Submission (immune to Cloud Run / proxy 502/504 timeouts)
 */
app.post('/api/translate-job', (req, res) => {
  try {
    cleanupExpiredTranslateJobs();
    const body = req.body || {};
    if (!Array.isArray(body.segments) || body.segments.length === 0) {
      return res.status(400).json({ error: 'No subtitle segments provided for translation.' });
    }

    const platformConfig = getPlatformConfigFromReq(req);
    const totalSegments = body.segments.length;
    const totalBatches = Math.max(1, Math.ceil(totalSegments / 50));
    const jobId = `tr_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const now = Date.now();
    const job: AsyncTranslateJob = {
      id: jobId,
      status: 'processing',
      stage: `正在啟動分批字幕翻譯（共 ${totalSegments} 句，分為 ${totalBatches} 批）...`,
      progress: {
        completedBatches: 0,
        totalBatches,
        completedSegments: 0,
        totalSegments,
      },
      createdAt: now,
      updatedAt: now,
    };
    translateJobs.set(jobId, job);

    void (async () => {
      try {
        const result = await executeTranslationPipeline(body, platformConfig, (stage, progress) => {
          job.stage = stage;
          job.progress = progress;
          job.updatedAt = Date.now();
        });
        if (result.ok) {
          job.status = 'completed';
          job.stage = '字幕翻譯完成';
          job.progress = {
            completedBatches: totalBatches,
            totalBatches,
            completedSegments: totalSegments,
            totalSegments,
          };
          job.result = result.data;
          job.httpStatus = 200;
        } else {
          job.status = 'failed';
          job.stage = '字幕翻譯失敗';
          job.error = result.error || '字幕翻譯失敗';
          job.code = result.code;
          job.isAuthError = result.isAuthError;
          job.httpStatus = result.status || 500;
        }
        job.updatedAt = Date.now();
      } catch (bgErr: any) {
        const formatted = formatApiError(bgErr);
        job.status = 'failed';
        job.stage = '字幕翻譯失敗';
        job.error = formatted.message;
        job.code = formatted.code;
        job.isAuthError = formatted.isAuthError;
        job.httpStatus = formatted.status || 500;
        job.updatedAt = Date.now();
      }
    })();

    return res.status(202).json({
      jobId,
      status: job.status,
      stage: job.stage,
      progress: job.progress,
    });
  } catch (error: any) {
    const formatted = formatApiError(error);
    return res.status(formatted.status || 500).json({
      error: formatted.message,
      code: formatted.code,
      isAuthError: formatted.isAuthError,
    });
  }
});

/**
 * 2B. Poll Async Subtitle Translation Job Status
 */
app.get('/api/translate-job/:jobId', (req, res) => {
  cleanupExpiredTranslateJobs();
  const job = translateJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({
      error: '找不到該翻譯任務或任務已過期，請重試。',
      code: 'JOB_NOT_FOUND',
    });
  }

  const elapsedSec = Math.max(0, Math.round((Date.now() - job.createdAt) / 1000));
  if (job.status === 'processing') {
    return res.json({
      jobId: job.id,
      status: 'processing',
      stage: job.stage,
      progress: job.progress,
      elapsedSec,
    });
  }

  if (job.status === 'completed') {
    const payload = {
      jobId: job.id,
      status: 'completed',
      stage: job.stage,
      progress: job.progress,
      elapsedSec,
      result: job.result,
    };
    translateJobs.delete(job.id);
    return res.json(payload);
  }

  const errPayload = {
    jobId: job.id,
    status: 'failed',
    stage: job.stage,
    progress: job.progress,
    elapsedSec,
    error: job.error || '字幕翻譯失敗',
    code: job.code,
    isAuthError: job.isAuthError,
    httpStatus: job.httpStatus || 500,
  };
  translateJobs.delete(job.id);
  return res.status(200).json(errPayload);
});

/**
 * 2C. Synchronous Translate Endpoint (kept for backwards compatibility, now batched)
 */
app.post('/api/translate-subtitles', async (req, res) => {
  const platformConfig = getPlatformConfigFromReq(req);
  const result = await executeTranslationPipeline(req.body || {}, platformConfig);
  if (result.ok) {
    return res.status(200).json(result.data);
  }
  return res.status(result.status || 500).json({
    error: result.error,
    code: result.code,
    isAuthError: result.isAuthError,
  });
});

/**
 * 3. Re-generate or customize AI Summary
 */
interface AsyncSummaryJob {
  id: string;
  status: 'processing' | 'completed' | 'failed';
  stage: string;
  createdAt: number;
  updatedAt: number;
  result?: any;
  error?: string;
  code?: string;
  isAuthError?: boolean;
  httpStatus?: number;
}

const summaryJobs = new Map<string, AsyncSummaryJob>();
const SUMMARY_JOB_TTL_MS = 10 * 60 * 1000;

function cleanupExpiredSummaryJobs() {
  const now = Date.now();
  for (const [id, job] of summaryJobs.entries()) {
    if (now - job.updatedAt > SUMMARY_JOB_TTL_MS) {
      summaryJobs.delete(id);
    }
  }
  while (summaryJobs.size > 60) {
    const oldestKey = summaryJobs.keys().next().value;
    if (!oldestKey) break;
    summaryJobs.delete(oldestKey);
  }
}

async function executeSummaryPipeline(
  body: any,
  platformConfig: ReturnType<typeof getPlatformConfigFromReq>,
  onStage?: (stage: string) => void
): Promise<{ ok: boolean; status: number; data?: any; error?: string; code?: string; isAuthError?: boolean }> {
  const reportStage = (stage: string) => {
    try {
      onStage?.(stage);
    } catch {
      // ignore stage callback errors
    }
  };

  try {
    const {
      transcript,
      segments = [],
      customVocabulary = [],
      customPrompt,
    } = body || {};

    const hasSegments = Array.isArray(segments) && segments.length > 0;
    const effectiveTranscript =
      (transcript && String(transcript).trim()) ||
      (hasSegments ? segments.map((s: any) => String(s.text || '')).join('\n') : '');

    if (!effectiveTranscript) {
      return { ok: false, status: 400, error: '缺少可供摘要的逐字稿內容。' };
    }

    const { client: ai, platform: activePlatform } = createGenAIClient(platformConfig);
    const models = getPlatformModels(activePlatform);

    const vocabList: string[] = Array.isArray(customVocabulary)
      ? customVocabulary.map((v: any) => String(v || '').trim()).filter(Boolean)
      : [];

    const vocabDirective =
      vocabList.length > 0
        ? `\n重要專有名詞與自訂詞彙（摘要、要點、章節與關鍵字必須嚴格沿用下列正確寫法，不可改回舊稱或錯字）：\n${vocabList.map((v) => `- ${v}`).join('\n')}\n`
        : '';

    const rawTimelineText = hasSegments
      ? segments
          .map((s: any) => {
            const sec = Math.max(0, Math.floor(Number(s.start) || 0));
            return `[${formatSecondsToClock(sec)} | ${sec}s] ${String(s.text || '').trim()}`;
          })
          .join('\n')
      : effectiveTranscript;

    const maxPromptChars = 80_000;
    const transcriptForPrompt =
      rawTimelineText.length > maxPromptChars
        ? `${rawTimelineText.slice(0, 55_000)}\n...(中段過長已略去部分重複文字)...\n${rawTimelineText.slice(-24_000)}`
        : rawTimelineText;

    const firstSegStart = hasSegments ? Math.max(0, Number(segments[0]?.start) || 0) : 0;

    const summaryResponseSchema = {
      type: Type.OBJECT,
      properties: {
        executiveSummary: { type: Type.STRING },
        keyPoints: { type: Type.ARRAY, items: { type: Type.STRING } },
        actionItems: { type: Type.ARRAY, items: { type: Type.STRING } },
        chapters: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              timestamp: { type: Type.NUMBER },
              timestampStr: { type: Type.STRING },
              description: { type: Type.STRING },
            },
            required: ['title', 'timestamp', 'timestampStr', 'description'],
          },
        },
        keywords: { type: Type.ARRAY, items: { type: Type.STRING } },
        toneAndSentiment: { type: Type.STRING },
        targetAudience: { type: Type.STRING },
      },
      required: ['executiveSummary', 'keyPoints', 'actionItems', 'chapters', 'keywords', 'toneAndSentiment', 'targetAudience'],
    };

    const prompt = `You are a senior content analyst. Read the ENTIRE transcript carefully (even if the audio is in English or another language) and synthesize a high-value structured summary in Traditional Chinese (繁體中文 / 臺灣正體，zh-TW).

CRITICAL QUALITY RULES:
1. 【絕對強制字體規範】：所有欄位（executiveSummary、keyPoints、actionItems、chapters、keywords、toneAndSentiment、targetAudience）必須使用自然流暢的臺灣正體繁體中文（專有名詞、產品名、英文縮寫如 NetScout、AIOps、API 可保留原文），嚴格禁止簡體字，也不可直接貼上英文逐字稿開頭充數。
2. executiveSummary：用 3～5 句完整精煉的繁體中文，高度概括整段內容的核心主旨、講者／主題背景、關鍵觀點與結論。
3. keyPoints：萃取 4～7 條具體且有實質資訊量的核心重點（不可出現「已完成語音轉錄」等空泛套話）。
4. actionItems：依據內容整理 2～5 條具體可執行的後續行動或重點提醒（若原文純屬知識分享，可整理成聽眾／團隊的實務導入建議）。
5. chapters：依時間先後劃分 3～8 個涵蓋全片的主題章節；每個章節的 timestamp（秒數）與 timestampStr（HH:MM:SS）必須嚴格對應逐字稿中的實際時間點，並附上有意義的中文標題與簡短說明。
6. keywords：提供 4～8 個與內容高度相關的專業關鍵字標籤。
7. 【純文字格式規範】：所有欄位內容請輸出乾淨純文字，嚴格禁止使用任何 Markdown 語法符號（如 **粗體**、*斜體*、# 標題、> 引用、\`反引號\` 等），僅保留章節的 timestampStr 時間戳記欄位。
${vocabDirective}${customPrompt ? `Special instructions: ${customPrompt}\n` : ''}
Transcript:
"""
${transcriptForPrompt}
"""

Return ONLY valid JSON with keys: executiveSummary, keyPoints, actionItems, chapters, keywords, toneAndSentiment, targetAudience.`;

    const parseSummaryJson = (rawText: string) => {
      const cleanJson = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      try {
        return JSON.parse(cleanJson);
      } catch {
        const matchObj = cleanJson.match(/\{[\s\S]*\}/);
        if (matchObj) {
          return JSON.parse(matchObj[0]);
        }
        return null;
      }
    };

    let summary: any = null;
    let modelUsed = models.general || 'gemini-helium';
    let lastError: any = null;

    try {
      const response = await generateContentWithRetry(
        ai,
        {
          model: models.general || 'gemini-helium',
          contents: prompt,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: summaryResponseSchema,
          },
        },
        FLASH_CASCADE_MODELS.length,
        platformConfig.apiKey,
        (activeModel, _attempt, reason) => {
          reportStage(
            reason
              ? `${reason}，正在生成繁體中文摘要與章節...`
              : `正在使用 ${activeModel} 分析完整逐字稿並生成摘要與章節...`
          );
        }
      );

      if ((response as any)?._usedModel) {
        modelUsed = (response as any)._usedModel;
      }

      summary = parseSummaryJson(response.text?.trim() || '{}');
    } catch (genErr: any) {
      lastError = genErr;
    }

    // Final ultra-fast rescue attempt via gemini-3.5-flash-lite if JSON parsing or primary cascade missed
    if (!summary || !summary.executiveSummary) {
      try {
        reportStage('正在使用高速備援模型 gemini-3.5-flash-lite 產生摘要與章節...');
        const liteAi = new GoogleGenAI({
          apiKey: platformConfig.apiKey || process.env.GEMINI_API_KEY || '',
          apiVersion: 'v1beta',
          httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
        });
        const liteRes = await withTimeout(
          liteAi.models.generateContent({
            model: 'gemini-3.5-flash-lite',
            contents: prompt,
            config: {
              thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
              responseMimeType: 'application/json',
              responseSchema: summaryResponseSchema,
            },
          }),
          25_000,
          'gemini-3.5-flash-lite'
        );
        const candidate = parseSummaryJson(liteRes.text?.trim() || '{}');
        if (candidate && candidate.executiveSummary) {
          summary = candidate;
          modelUsed = 'gemini-3.5-flash-lite';
        }
      } catch (liteErr: any) {
        lastError = liteErr;
      }
    }

    if (!summary || !summary.executiveSummary) {
      const formatted = formatApiError(
        lastError || new Error('所有摘要模型目前暫時繁忙，請稍後點擊「依最新字幕重新同步摘要」再試。')
      );
      return {
        ok: false,
        status: formatted.status || 503,
        error: formatted.message || 'AI 摘要生成暫時失敗，請稍後再試。',
        code: formatted.code,
        isAuthError: formatted.isAuthError,
      };
    }

    const stripMarkdown = (text: any): string =>
      String(text || '')
        .replace(/```[a-zA-Z0-9_-]*\n?/g, '')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/\*\*([^*\n]+)\*\*/g, '$1')
        .replace(/__([^_\n]+)__/g, '$1')
        .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '$1')
        .replace(/~~([^~\n]+)~~/g, '$1')
        .replace(/^\s*#{1,6}\s+/gm, '')
        .replace(/^\s*>\s?/gm, '')
        .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, '')
        .replace(/^\s*[-*+]\s+/gm, '')
        .replace(/^\s*---+\s*$/gm, '')
        .trim();

    const normalizedChapters = Array.isArray(summary.chapters)
      ? summary.chapters
          .filter((ch: any) => ch && (ch.title || ch.description))
          .map((ch: any) => {
            const ts =
              typeof ch.timestamp === 'number' && Number.isFinite(ch.timestamp)
                ? Math.max(0, ch.timestamp)
                : firstSegStart;
            return {
              title: stripMarkdown(ch.title || '章節重點') || '章節重點',
              timestamp: Number(ts.toFixed(2)),
              timestampStr: formatSecondsToClock(ts),
              description: stripMarkdown(ch.description || ''),
            };
          })
          .sort((a: any, b: any) => a.timestamp - b.timestamp)
      : [];

    summary = {
      executiveSummary: stripMarkdown(summary.executiveSummary || ''),
      keyPoints: Array.isArray(summary.keyPoints)
        ? summary.keyPoints.map((k: any) => stripMarkdown(k)).filter(Boolean)
        : [],
      actionItems: Array.isArray(summary.actionItems)
        ? summary.actionItems.map((a: any) => stripMarkdown(a)).filter(Boolean)
        : [],
      chapters: normalizedChapters,
      keywords: Array.isArray(summary.keywords)
        ? summary.keywords.map((kw: any) => stripMarkdown(kw).replace(/^#/, '').trim()).filter(Boolean)
        : [],
      toneAndSentiment: stripMarkdown(summary.toneAndSentiment || '專業、清晰') || '專業、清晰',
      targetAudience:
        stripMarkdown(summary.targetAudience || '相關領域專業人員與關注此主題之受眾') ||
        '相關領域專業人員與關注此主題之受眾',
    };

    summary = convertSummaryToTrad(summary);

    return {
      ok: true,
      status: 200,
      data: { success: true, summary, modelUsed },
    };
  } catch (error: any) {
    console.error('Summary error:', error);
    const formatted = formatApiError(error);
    return {
      ok: false,
      status: formatted.status || 500,
      error: formatted.message,
      code: formatted.code,
      isAuthError: formatted.isAuthError,
    };
  }
}

/**
 * 3A. Async AI Summary Job Submission (immune to Cloud Run / reverse-proxy 502/504 timeouts)
 */
app.post('/api/summarize-job', (req, res) => {
  try {
    cleanupExpiredSummaryJobs();
    const body = req.body || {};
    const hasContent =
      Boolean(body.transcript && String(body.transcript).trim()) ||
      (Array.isArray(body.segments) && body.segments.length > 0);
    if (!hasContent) {
      return res.status(400).json({ error: '缺少可供摘要的逐字稿內容。' });
    }

    const platformConfig = getPlatformConfigFromReq(req);
    const jobId = `sum_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const now = Date.now();
    const job: AsyncSummaryJob = {
      id: jobId,
      status: 'processing',
      stage: '正在啟動 AI 深度內容摘要與章節分析...',
      createdAt: now,
      updatedAt: now,
    };
    summaryJobs.set(jobId, job);

    void (async () => {
      try {
        const result = await executeSummaryPipeline(body, platformConfig, (stage) => {
          job.stage = stage;
          job.updatedAt = Date.now();
        });
        if (result.ok) {
          job.status = 'completed';
          job.stage = '摘要分析完成';
          job.result = result.data;
          job.httpStatus = 200;
        } else {
          job.status = 'failed';
          job.stage = '摘要分析失敗';
          job.error = result.error || 'AI 摘要生成失敗';
          job.code = result.code;
          job.isAuthError = result.isAuthError;
          job.httpStatus = result.status || 500;
        }
        job.updatedAt = Date.now();
      } catch (bgErr: any) {
        const formatted = formatApiError(bgErr);
        job.status = 'failed';
        job.stage = '摘要分析失敗';
        job.error = formatted.message;
        job.code = formatted.code;
        job.isAuthError = formatted.isAuthError;
        job.httpStatus = formatted.status || 500;
        job.updatedAt = Date.now();
      }
    })();

    return res.status(202).json({
      jobId,
      status: job.status,
      stage: job.stage,
    });
  } catch (error: any) {
    const formatted = formatApiError(error);
    return res.status(formatted.status || 500).json({
      error: formatted.message,
      code: formatted.code,
      isAuthError: formatted.isAuthError,
    });
  }
});

/**
 * 3B. Poll Async Summary Job Status
 */
app.get('/api/summarize-job/:jobId', (req, res) => {
  cleanupExpiredSummaryJobs();
  const job = summaryJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({
      error: '找不到該摘要任務或任務已過期，請重試。',
      code: 'JOB_NOT_FOUND',
    });
  }

  const elapsedSec = Math.max(0, Math.round((Date.now() - job.createdAt) / 1000));
  if (job.status === 'processing') {
    return res.json({
      jobId: job.id,
      status: 'processing',
      stage: job.stage,
      elapsedSec,
    });
  }

  if (job.status === 'completed') {
    const payload = {
      jobId: job.id,
      status: 'completed',
      stage: job.stage,
      elapsedSec,
      result: job.result,
    };
    summaryJobs.delete(job.id);
    return res.json(payload);
  }

  const errPayload = {
    jobId: job.id,
    status: 'failed',
    stage: job.stage,
    elapsedSec,
    error: job.error || 'AI 摘要生成失敗',
    code: job.code,
    isAuthError: job.isAuthError,
    httpStatus: job.httpStatus || 500,
  };
  summaryJobs.delete(job.id);
  return res.status(200).json(errPayload);
});

/**
 * 3C. Synchronous AI Summary Endpoint (kept for backwards compatibility)
 */
app.post('/api/summarize', async (req, res) => {
  const platformConfig = getPlatformConfigFromReq(req);
  const result = await executeSummaryPipeline(req.body || {}, platformConfig);
  if (result.ok) {
    return res.status(200).json(result.data);
  }
  return res.status(result.status || 500).json({
    error: result.error,
    code: result.code,
    isAuthError: result.isAuthError,
  });
});

/**
 * 3.5 Post-Transcription AI Proofreading & Semantic Correction
 * Defaults to gemini-4-hydrogen (with automatic cascade fallback 3.8-flash -> 3.7-flash -> 3.5-flash)
 */
app.post('/api/proofread', async (req, res) => {
  try {
    const {
      segments = [],
      fullTranscript = '',
      customVocabulary = [],
      mode = 'semantic',
      customInstructions = '',
      languageHint = 'zh-TW',
    } = req.body || {};

    if (!Array.isArray(segments) || segments.length === 0) {
      return res.status(400).json({ error: '缺少可校對的字幕段落資料。' });
    }

    const platformConfig = getPlatformConfigFromReq(req);
    const { client: ai, platform: activePlatform } = createGenAIClient(platformConfig);
    const models = getPlatformModels(activePlatform);
    const isTradChinese = isTraditionalChineseHint(languageHint);

    const vocabList: string[] = Array.isArray(customVocabulary)
      ? customVocabulary.map((v: any) => String(v || '').trim()).filter(Boolean)
      : typeof customVocabulary === 'string'
      ? customVocabulary
          .split(/[\n,，、;；]+/)
          .map((v: string) => v.trim())
          .filter(Boolean)
      : [];

    const modeInstruction =
      mode === 'typo'
        ? '模式【精準錯字與同音誤聽修正】：僅修正明顯的錯別字、同音誤聽字、標點符號錯誤與專有名詞拼寫錯誤，盡量忠實保留講者原本的口語句型與節奏，不要任意改寫原意。'
        : mode === 'glossary'
        ? '模式【專有名詞與詞彙嚴格對齊】：優先對照自訂詞彙表修正所有諧音誤聽的人名、品牌名、產品代號、專業術語與英文縮寫，同時修正明顯錯別字。'
        : '模式【錯字修正與字義順暢度優化】：修正錯別字、同音誤聽、語音辨識造成的語意不通、不自然的斷詞與重複贅字，讓每句字幕語意清晰通順且貼近真實情境，同時忠於講者原意。';

    const vocabSection =
      vocabList.length > 0
        ? `\n自訂詞彙／專有名詞對照表（若原文中有發音相近或誤聽詞，請務必修正為下列正確寫法；若格式為「A => B」，請將 A 改為 B）：\n${vocabList.map((v) => `- ${v}`).join('\n')}\n`
        : '';

    const extraSection =
      customInstructions && String(customInstructions).trim()
        ? `\n使用者額外校對指示：${String(customInstructions).trim()}\n`
        : '';

    // Process in safe batches of up to 70 segments so long transcripts never exceed output limits
    const BATCH_SIZE = 70;
    const correctedMap = new Map<number, { text: string; reason: string }>();
    let modelUsed = models.general || 'gemini-helium';

    for (let start = 0; start < segments.length; start += BATCH_SIZE) {
      const batch = segments.slice(start, start + BATCH_SIZE).map((s: any) => ({
        id: Number(s.id),
        text: String(s.text || ''),
      }));

      const prompt = `你是一位專業的資深語音逐字稿與字幕校對編輯。請根據上下文語境，對下列語音轉譯後的字幕段落進行錯字與字義修正。

${modeInstruction}
${vocabSection}${extraSection}
規則：
1. 必須保留每一筆輸入的 id，不可合併、刪除或新增段落。
2. 僅在確實有錯字、同音誤聽、專有名詞錯誤或語意不通時修改 text；若原句完全正確，請原封不動保留 text 並將 reason 設為空字串 ""。
3. 若有修改，請在 reason 中以簡短繁體中文說明修正原因（例如：「同音誤聽修正」、「依自訂詞彙修正」、「語意通順優化」、「標點修正」）。
${isTradChinese ? '4. 【強制正體中文規範】：所有中文輸出必須一律使用標準臺灣正體繁體中文（zh-TW），嚴禁出現簡體字。' : ''}

輸入字幕段落 JSON：
${JSON.stringify(batch)}

請僅回傳符合 schema 的 JSON 陣列。`;

      const response = await generateContentWithRetry(
        ai,
        {
          model: models.general || 'gemini-helium',
          contents: prompt,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.INTEGER },
                  text: { type: Type.STRING },
                  reason: { type: Type.STRING },
                },
                required: ['id', 'text', 'reason'],
              },
            },
          },
        },
        4,
        platformConfig.apiKey
      );

      if ((response as any)?._usedModel) {
        modelUsed = (response as any)._usedModel;
      }

      const raw = response.text?.trim() || '[]';
      const cleanJson = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      let parsedBatch: any[] = [];
      try {
        const parsed = JSON.parse(cleanJson);
        if (Array.isArray(parsed)) {
          parsedBatch = parsed;
        }
      } catch (parseErr) {
        console.info('Proofread batch JSON parse retry, attempting bracket extraction:', parseErr);
        const matchArr = cleanJson.match(/\[[\s\S]*\]/);
        if (matchArr) {
          try {
            const recovered = JSON.parse(matchArr[0]);
            if (Array.isArray(recovered)) parsedBatch = recovered;
          } catch {
            // Keep original text for this batch
          }
        }
      }

      if (Array.isArray(parsedBatch)) {
        for (const item of parsedBatch) {
          const segId = Number(item.id);
          if (!Number.isNaN(segId) && typeof item.text === 'string') {
            const finalText = isTradChinese ? s2tw(item.text.trim()) : item.text.trim();
            const finalReason = item.reason ? (isTradChinese ? s2tw(String(item.reason).trim()) : String(item.reason).trim()) : '';
            correctedMap.set(segId, { text: finalText, reason: finalReason });
          }
        }
      }
    }

    const changes: { segmentId: number; original: string; corrected: string; reason: string }[] = [];
    const correctedSegments = segments.map((seg: any) => {
      const segId = Number(seg.id);
      const originalText = String(seg.text || '').trim();
      const match = correctedMap.get(segId);
      const newText = match && match.text ? match.text : originalText;

      if (newText !== originalText) {
        changes.push({
          segmentId: segId,
          original: originalText,
          corrected: newText,
          reason: match?.reason || '錯字或語意修正',
        });
      }

      return {
        ...seg,
        text: newText,
      };
    });

    const correctedTranscript =
      correctedSegments.map((s: any) => s.text).join('\n') || fullTranscript;

    return res.json({
      success: true,
      correctedSegments,
      correctedTranscript,
      changes,
      changesCount: changes.length,
      modelUsed,
      mode,
      proofreadAt: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Proofread API Error:', error);
    const formatted = formatApiError(error);
    res.status(formatted.status).json({
      error: formatted.message,
      code: formatted.code,
      isAuthError: formatted.isAuthError,
    });
  }
});

// In-memory cache for sample audios to prevent TTS quota exhaustion
const sampleAudioCache: Record<string, { base64Audio: string; mimeType: string; text: string }> = {};

/**
 * 4. Generate realistic sample speech audio using Gemini TTS (with memory cache)
 */
app.post('/api/sample-audio', async (req, res) => {
  try {
    const { sampleType = 'podcast' } = req.body;
    const sampleTexts: Record<string, string> = {
      podcast:
        '大家好，歡迎收聽本週的科技前沿趨勢訪談。今天我們特別邀請到人工智慧架構專家，一起探討大語言模型如何顛覆語音辨識、即時字幕生成以及跨語言在地化翻譯的產業生態。透過精準的時間戳對齊，創作者能在數秒內產出符合專業標準的 SRT 與 VTT 字幕，大幅縮短後期剪輯與影音後製的繁瑣時間。',
      meeting:
        '各位同仁早安，現在開始進行本週的跨國產品開發與季度進度會議。首先回顧上週完成的語音辨識模組升級，我們成功將三十分鐘以上長音檔的自動切割與時間偏移植校準最佳化，轉錄準確率提升了百分之十五。接下來請各組負責人匯報前端儀表板與多語言翻譯導出功能的整合測試進度。',
      lecture:
        '各位同學大家好，今天我們要進行的是人工智慧多語言字幕與語音轉錄實務教學。在現代影音串流時代，標準 SRT 字幕檔扮演著關鍵角色。我們將深入講解時間戳格式計算、雙語字幕對照排版，以及如何利用自然語言處理技術自動提煉出內容核心摘要、關鍵要點與待辦行動清單。',
    };

    const text = sampleTexts[sampleType] || sampleTexts.podcast;

    // Check cache first to avoid hitting TTS API quota
    if (sampleAudioCache[sampleType]) {
      return res.json({
        success: true,
        base64Audio: sampleAudioCache[sampleType].base64Audio,
        mimeType: sampleAudioCache[sampleType].mimeType,
        text,
      });
    }

    const platformConfig = getPlatformConfigFromReq(req);
    const { client: ai } = createGenAIClient(platformConfig);

    try {
      const ttsResponse = await ai.models.generateContent({
        model: 'gemini-3.1-flash-tts-preview',
        contents: [{ parts: [{ text }] }],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: 'Kore' },
            },
          },
        },
      });

      const base64Audio = ttsResponse.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      const mimeType = ttsResponse.candidates?.[0]?.content?.parts?.[0]?.inlineData?.mimeType || 'audio/wav';

      if (base64Audio) {
        sampleAudioCache[sampleType] = { base64Audio, mimeType, text };
        return res.json({
          success: true,
          base64Audio,
          mimeType,
          text,
        });
      }
    } catch (ttsErr: any) {
      // 429 quota or unsupported model fallback
      console.log('Sample audio TTS quota or generation bypassed, using client synthesis fallback.');
    }

    res.json({ success: false, text });
  } catch (error: any) {
    res.json({
      success: false,
      error: error?.message,
    });
  }
});

/**
 * 5. Validate & Auto-detect API Key Type and Platform Endpoint
 * Probes the target platform endpoint with real latency measurement
 */
app.post('/api/validate-key', async (req, res) => {
  const {
    apiKey,
    geminiApiKey,
    agentPlatformKey,
    platform = 'gemini_api',
    expectedType, // backward compat
    gcpProjectId,
    gcpLocation = 'global',
  } = req.body;

  const targetPlatform = platform || expectedType || 'gemini_api';

  // Separate keys by platform
  let keyForPlatform = '';
  if (targetPlatform === 'agent_platform') {
    keyForPlatform = (agentPlatformKey || apiKey || '').trim();
  } else {
    keyForPlatform = (geminiApiKey || apiKey || '').trim();
  }

  const hasCustomKey = Boolean(keyForPlatform);
  const cleanKey = hasCustomKey ? keyForPlatform : (process.env.GEMINI_API_KEY || '');

  if (!cleanKey) {
    return res.status(400).json({
      valid: false,
      error: '尚未設定 API Key，請在下方輸入框貼上您的金鑰後再進行測試。',
    });
  }

  const startTime = Date.now();

  try {
    const { client: testAI, platform: activePlatform, endpointUrl } = createGenAIClient({
      apiKey: cleanKey,
      geminiApiKey: targetPlatform === 'gemini_api' ? cleanKey : undefined,
      agentPlatformKey: targetPlatform === 'agent_platform' ? cleanKey : undefined,
      platform: targetPlatform,
      gcpProjectId: gcpProjectId ? String(gcpProjectId).trim() : undefined,
      gcpLocation: gcpProjectId ? (gcpLocation || 'global') : undefined,
    });
    const testModels = getPlatformModels(activePlatform);

    // Probe the target platform
    const isAuthFailure = (err: any) => {
      const msg = err?.message || '';
      if (msg.includes('API keys are not supported by this API')) {
        return false; // Method-level OAuth requirement (e.g., models.get on Vertex), not an invalid API key
      }
      return (
        err?.status === 401 ||
        err?.status === 403 ||
        msg.includes('API_KEY_INVALID') ||
        msg.includes('API key not valid') ||
        msg.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED') ||
        msg.includes('UNAUTHENTICATED') ||
        msg.includes('PERMISSION_DENIED') ||
        msg.includes('API_KEY_SERVICE_BLOCKED')
      );
    };

    const isQuotaOnly = (err: any) => {
      const msg = err?.message || '';
      return err?.status === 429 || err?.status === 'RESOURCE_EXHAUSTED' || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('quota');
    };

    if (activePlatform === 'gemini_api') {
      const aiStudioProbeModels = [
        testModels.primaryTranscribe,
        testModels.transcribe,
        ...FLASH_CASCADE_MODELS,
        'gemini-helium',
      ];
      let verified = false;
      let lastProbeErr: any = null;

      for (const probeModel of aiStudioProbeModels) {
        try {
          await testAI.models.get({ model: probeModel });
          verified = true;
          break;
        } catch (probeErr: any) {
          lastProbeErr = probeErr;
          if (isAuthFailure(probeErr)) {
            throw probeErr;
          }
          if (isQuotaOnly(probeErr)) {
            verified = true;
            break;
          }
        }
      }

      if (!verified) {
        throw lastProbeErr;
      }
    } else {
      // For Gemini Platform (Express Mode / GCP Project):
      // IMPORTANT: ModelGardenService.GetPublisherModel (models.get) ALWAYS returns 401 "API keys are not supported" on aiplatform.googleapis.com.
      // Instead, verify authentication directly against API-key-enabled endpoints: countTokens first (fast & zero generation cost), then minimal generateContent.
      const agentProbeModels = [
        ...FLASH_CASCADE_MODELS,
        'gemini-helium',
        testModels.transcribe,
        'gemini-3.5-transcribe',
      ];
      let verified = false;
      let lastProbeErr: any = null;

      for (const probeModel of agentProbeModels) {
        try {
          await testAI.models.countTokens({
            model: probeModel,
            contents: 'ping',
          });
          verified = true;
          break;
        } catch (countErr: any) {
          lastProbeErr = countErr;
          if (isAuthFailure(countErr)) {
            throw countErr;
          }
          if (isQuotaOnly(countErr)) {
            verified = true;
            break;
          }
        }
      }

      // If countTokens wasn't supported by the endpoint/proxy, verify with a minimal generateContent ping
      if (!verified) {
        for (const probeModel of [...FLASH_CASCADE_MODELS, 'gemini-helium']) {
          try {
            await testAI.models.generateContent({
              model: probeModel,
              contents: 'ok',
            });
            verified = true;
            break;
          } catch (genProbeErr: any) {
            lastProbeErr = genProbeErr;
            if (isAuthFailure(genProbeErr)) {
              throw genProbeErr;
            }
            if (isQuotaOnly(genProbeErr)) {
              verified = true;
              break;
            }
          }
        }
      }

      if (!verified) {
        throw lastProbeErr;
      }
    }

    const latencyMs = Date.now() - startTime;

    let label = 'Google AI Studio (Gemini Transcribe 1 + 3.5 VAD 備援)';
    if (activePlatform === 'agent_platform') {
      label = gcpProjectId
        ? `Gemini Platform (Gemini Transcribe 1 + 3.5 Preview VAD 備援) [專案: ${gcpProjectId} (${gcpLocation || 'global'})]`
        : `Gemini Platform (Gemini Transcribe 1 + 3.5 Preview VAD 備援) [API Key 直連]`;
    }

    const keySourceText = hasCustomKey ? '自訂金鑰' : '系統預設金鑰';

    return res.json({
      valid: true,
      platform: activePlatform,
      detectedType: activePlatform,
      label,
      modelName: testModels.modelName,
      maxAudioDurationMinutes: testModels.maxAudioDurationMinutes,
      endpointUrl,
      latencyMs,
      isDefaultKey: !hasCustomKey,
      message: `連線成功！${label} 驗證通過（模型: ${testModels.modelName}，端點: ${endpointUrl}，來源: ${keySourceText}，延遲: ${latencyMs}ms），端點就緒。`,
      testedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    const latencyMs = Date.now() - startTime;
    const errorMsg = err?.message || '';
    const status = err?.status || '';

    // Handle authentication / invalid key
    if (
      errorMsg.includes('API_KEY_INVALID') ||
      errorMsg.includes('API key not valid') ||
      errorMsg.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED') ||
      errorMsg.includes('UNAUTHENTICATED')
    ) {
      return res.json({
        valid: false,
        latencyMs,
        error:
          targetPlatform === 'gemini_api'
            ? 'Google AI Studio API Key 驗證未通過，請確認金鑰是否完整貼上且具有存取權限。'
            : 'Gemini Platform API Key 驗證未通過或已過期，請確認金鑰是否正確且已開通權限。',
      });
    }

    if (errorMsg.includes('RESOURCE_EXHAUSTED') || errorMsg.includes('quota') || status === 'RESOURCE_EXHAUSTED' || status === 429) {
      const isAgent = targetPlatform === 'agent_platform';
      return res.json({
        valid: true,
        platform: isAgent ? 'agent_platform' : 'gemini_api',
        detectedType: isAgent ? 'agent_platform' : 'gemini_api',
        label: isAgent ? 'Gemini Platform Key (已達速率限制)' : 'Google AI Studio Key (已達速率限制)',
        endpointUrl: isAgent ? 'https://aiplatform.googleapis.com' : 'https://generativelanguage.googleapis.com/v1beta',
        latencyMs,
        message: '金鑰格式正確且端點已連通，但目前該帳號已達 RPM 或用量限制，稍後或正式執行時可自動重試。',
        testedAt: new Date().toISOString(),
      });
    }

    if (targetPlatform === 'agent_platform') {
      if (errorMsg.includes('404') || errorMsg.includes('Not Found') || status === 404 || status === 'NOT_FOUND') {
        return res.json({
          valid: false,
          latencyMs,
          error: `Gemini Platform 端點 404 (Not Found)：找不到目標模型或此金鑰無權存取該端點。請確認 API Key 是否為 Gemini Platform 金鑰，或切換至「Google AI Studio」分頁。`,
        });
      }
      if (errorMsg.includes('PERMISSION_DENIED') || errorMsg.includes('API_KEY_SERVICE_BLOCKED')) {
        return res.json({
          valid: false,
          latencyMs,
          error: `Gemini Platform 存取權限受阻 (PERMISSION_DENIED)：請確認此 API Key 已啟用 Gemini Platform (aiplatform.googleapis.com) 權限。`,
        });
      }
    } else {
      // Google AI Studio
      if (errorMsg.includes('404') || errorMsg.includes('Not Found') || status === 404 || status === 'NOT_FOUND') {
        return res.json({
          valid: false,
          latencyMs,
          error: `Google AI Studio 端點 404 (Not Found)：找不到模型或端點未連通。請確認金鑰存取權限。`,
        });
      }
      if (errorMsg.includes('PERMISSION_DENIED') || errorMsg.includes('API_KEY_SERVICE_BLOCKED')) {
        return res.json({
          valid: false,
          latencyMs,
          error: `Google AI Studio 存取權限受阻 (PERMISSION_DENIED)：此金鑰尚未開啟 Generative Language API 存取權限。`,
        });
      }
    }

    return res.json({
      valid: false,
      latencyMs,
      error: `驗證未通過：${errorMsg.slice(0, 200)}`,
    });
  }
});

/**
 * 7. Cross-Segment Speaker Reconciliation (for diarized audio > 15 min split into <= 14 min chunks)
 * Uses Gemini 4 Hydrogen (with cascade fallback) to unify speaker IDs across adjacent chunks.
 */
app.post('/api/reconcile-speakers', async (req, res) => {
  try {
    const { chunks, languageHint } = req.body || {};
    if (!Array.isArray(chunks) || chunks.length < 2) {
      return res.json({ mappings: [], speakerProfiles: [], skipped: true });
    }

    const platformConfig = getPlatformConfigFromReq(req);
    const { client: ai, platform: activePlatform } = createGenAIClient(platformConfig);
    const models = getPlatformModels(activePlatform);
    const isTrad = isTraditionalChineseHint(languageHint);

    // Build compact digest of each chunk's speakers (representative & boundary lines)
    const digestLines: string[] = [];
    const seenPairs: Array<{ chunkIndex: number; rawSpeaker: string }> = [];

    for (const ch of chunks) {
      const chunkIdx = Number(ch.chunkIndex) || 0;
      const segs = Array.isArray(ch.segments) ? ch.segments : [];
      if (segs.length === 0) continue;

      const bySpeaker = new Map<string, Array<{ start: number; text: string }>>();
      for (const s of segs) {
        const spk = String(s.speaker || '').trim();
        if (!spk) continue;
        if (!bySpeaker.has(spk)) bySpeaker.set(spk, []);
        bySpeaker.get(spk)!.push({ start: Number(s.start) || 0, text: String(s.text || '').trim() });
      }

      digestLines.push(`=== Chunk ${chunkIdx} (${Math.round(Number(ch.startSec) || 0)}s ~ ${Math.round(Number(ch.endSec) || 0)}s) ===`);
      for (const [rawSpk, lines] of bySpeaker.entries()) {
        seenPairs.push({ chunkIndex: chunkIdx, rawSpeaker: rawSpk });
        const picked: Array<{ start: number; text: string }> = [];
        if (lines[0]) picked.push(lines[0]);
        if (lines.length > 2) picked.push(lines[Math.floor(lines.length / 2)]);
        if (lines.length > 1) picked.push(lines[lines.length - 1]);
        // Also pick the longest informative utterance
        const longest = [...lines].sort((a, b) => b.text.length - a.text.length)[0];
        if (longest && !picked.includes(longest)) picked.push(longest);

        digestLines.push(`  [${rawSpk}] (${lines.length} cues):`);
        for (const p of picked.slice(0, 4)) {
          digestLines.push(`    @${Math.round(p.start)}s: ${p.text.slice(0, 160)}`);
        }
      }
      // Include last 2 lines and first 2 lines of chunk for boundary continuity
      const tail = segs.slice(-2).map((s: any) => `[${s.speaker || '?'}] ${String(s.text || '').slice(0, 120)}`).join(' | ');
      if (tail) digestLines.push(`  (Chunk ${chunkIdx} ending): ${tail}`);
    }

    if (seenPairs.length < 2) {
      return res.json({ mappings: [], speakerProfiles: [], skipped: true });
    }

    const labelPrefix = isTrad ? '發言者' : 'Speaker';
    const prompt = `You are a speaker diarization reconciliation specialist.
A long recording was split into ${chunks.length} consecutive chunks before speaker diarization. Each chunk assigned independent local speaker labels (e.g. "Speaker 1", "Speaker 2" in Chunk 0 may NOT match "Speaker 1", "Speaker 2" in Chunk 1).

Analyze the chunk digests, names/introductions, speaking roles (host, presenter, guest, interviewer), topic continuity, and chunk boundary transitions below, and unify every (chunkIndex, rawSpeaker) pair into consistent global speaker labels across the entire recording.

RULES:
1. Every single (chunkIndex, rawSpeaker) pair listed in the digest MUST appear in \`mappings\`.
2. Use clean unified labels such as "${labelPrefix} 1", "${labelPrefix} 2", etc. (or if a speaker's actual name or clear role like 主持人/講者 is explicitly introduced, you may use "${labelPrefix} 1 (Name)" or keep consistent "${labelPrefix} 1").
3. If a single monologue speaker continues across chunk boundaries, map them to the SAME unifiedSpeaker.
4. Keep descriptions concise in Traditional Chinese.

CHUNK SPEAKER DIGEST:
${digestLines.join('\n').slice(0, 28000)}

Return ONLY valid JSON matching the schema.`;

    const reconcileSchema = {
      type: Type.OBJECT,
      properties: {
        mappings: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              chunkIndex: { type: Type.INTEGER },
              rawSpeaker: { type: Type.STRING },
              unifiedSpeaker: { type: Type.STRING },
            },
            required: ['chunkIndex', 'rawSpeaker', 'unifiedSpeaker'],
          },
        },
        speakerProfiles: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              unifiedSpeaker: { type: Type.STRING },
              description: { type: Type.STRING },
            },
            required: ['unifiedSpeaker', 'description'],
          },
        },
      },
      required: ['mappings'],
    };

    let modelUsed = models.general || 'gemini-helium';
    const resp = await generateContentWithRetry(
      ai,
      {
        model: modelUsed,
        contents: prompt,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: reconcileSchema,
        },
      },
      3,
      platformConfig.apiKey,
      (m) => {
        modelUsed = m;
      }
    );

    const parsed = JSON.parse(resp.text?.trim() || '{}');
    const mappings = Array.isArray(parsed.mappings) ? parsed.mappings : [];
    const speakerProfiles = Array.isArray(parsed.speakerProfiles) ? parsed.speakerProfiles : [];

    return res.json({
      mappings,
      speakerProfiles,
      modelUsed,
    });
  } catch (err: any) {
    console.warn('[Reconcile-Speakers] Non-fatal fallback:', err?.message || err);
    return res.status(200).json({
      mappings: [],
      speakerProfiles: [],
      skipped: true,
      warning: '跨段講者統整暫時略過，已保留各段原始講者標籤。',
    });
  }
});

// ---------------- Voices API & AI Chinese Dubbing Studio (v1beta audioAi) ----------------

const FALLBACK_PREBUILT_VOICES = [
  { id: 'Kore', displayName: 'Kore', type: 'prebuilt' as const, gender: 'female', language: 'multilingual', description: 'Firm, clear and articulate presenter voice' },
  { id: 'Puck', displayName: 'Puck', type: 'prebuilt' as const, gender: 'male', language: 'multilingual', description: 'Upbeat, natural and engaging conversational voice' },
  { id: 'Charon', displayName: 'Charon', type: 'prebuilt' as const, gender: 'male', language: 'multilingual', description: 'Informative, calm and authoritative narrator voice' },
  { id: 'Fenrir', displayName: 'Fenrir', type: 'prebuilt' as const, gender: 'male', language: 'multilingual', description: 'Excitable, dynamic and expressive storytelling voice' },
  { id: 'Zephyr', displayName: 'Zephyr', type: 'prebuilt' as const, gender: 'female', language: 'multilingual', description: 'Bright, warm and approachable studio voice' },
  { id: 'Aoede', displayName: 'Aoede', type: 'prebuilt' as const, gender: 'female', language: 'multilingual', description: 'Breezy, smooth and refined editorial voice' },
  { id: 'Leda', displayName: 'Leda', type: 'prebuilt' as const, gender: 'female', language: 'multilingual', description: 'Youthful, crisp and articulate voice' },
  { id: 'Orus', displayName: 'Orus', type: 'prebuilt' as const, gender: 'male', language: 'multilingual', description: 'Firm, steady corporate briefing voice' },
  { id: 'Callirrhoe', displayName: 'Callirrhoe', type: 'prebuilt' as const, gender: 'female', language: 'multilingual', description: 'Easy-going, relaxed podcast host voice' },
  { id: 'Autonoe', displayName: 'Autonoe', type: 'prebuilt' as const, gender: 'female', language: 'multilingual', description: 'Bright, optimistic tutorial narrator voice' },
  { id: 'Enceladus', displayName: 'Enceladus', type: 'prebuilt' as const, gender: 'male', language: 'multilingual', description: 'Breathy, gentle documentary voice' },
  { id: 'Iapetus', displayName: 'Iapetus', type: 'prebuilt' as const, gender: 'male', language: 'multilingual', description: 'Clear, grounded technical explainer voice' },
  { id: 'Umbriel', displayName: 'Umbriel', type: 'prebuilt' as const, gender: 'male', language: 'multilingual', description: 'Easy-going, balanced interview voice' },
  { id: 'Algieba', displayName: 'Algieba', type: 'prebuilt' as const, gender: 'male', language: 'multilingual', description: 'Smooth, deep broadcast anchor voice' },
  { id: 'Despina', displayName: 'Despina', type: 'prebuilt' as const, gender: 'female', language: 'multilingual', description: 'Smooth, warm narration voice' },
  { id: 'Erinome', displayName: 'Erinome', type: 'prebuilt' as const, gender: 'female', language: 'multilingual', description: 'Clear, composed executive voice' },
  { id: 'Algenib', displayName: 'Algenib', type: 'prebuilt' as const, gender: 'male', language: 'multilingual', description: 'Gravelly, distinctive character voice' },
  { id: 'Laomedeia', displayName: 'Laomedeia', type: 'prebuilt' as const, gender: 'female', language: 'multilingual', description: 'Upbeat, energetic presenter voice' },
  { id: 'Achernar', displayName: 'Achernar', type: 'prebuilt' as const, gender: 'female', language: 'multilingual', description: 'Soft, calm educational voice' },
  { id: 'Schedar', displayName: 'Schedar', type: 'prebuilt' as const, gender: 'male', language: 'multilingual', description: 'Even, steady analytical voice' },
  { id: 'Gacrux', displayName: 'Gacrux', type: 'prebuilt' as const, gender: 'female', language: 'multilingual', description: 'Mature, trustworthy keynote voice' },
  { id: 'Sulafat', displayName: 'Sulafat', type: 'prebuilt' as const, gender: 'female', language: 'multilingual', description: 'Warm, inviting host voice' },
];

function mapLanguageCodeToBcp47(langCode?: string): string {
  const c = String(langCode || 'zh-TW').trim().toLowerCase();
  if (c === 'zh-tw' || c === 'zh-hk' || c === 'zh-cn' || c === 'zh') return 'cmn-CN';
  if (c === 'en' || c === 'en-us') return 'en-US';
  if (c === 'ja' || c === 'ja-jp') return 'ja-JP';
  if (c === 'ko' || c === 'ko-kr') return 'ko-KR';
  if (c === 'es') return 'es-ES';
  if (c === 'fr') return 'fr-FR';
  if (c === 'de') return 'de-DE';
  if (c === 'vi') return 'vi-VN';
  if (c === 'id') return 'id-ID';
  return langCode || 'cmn-CN';
}

function parseRetryDelaySeconds(errMsg: string): number {
  const m = errMsg.match(/retry(?:\s+in|\s+after)?\s*([\d.]+)\s*s/i) || errMsg.match(/"retryDelay"\s*:\s*"(\d+)s"/i);
  if (m && Number(m[1]) > 0) {
    return Math.min(65, Math.max(5, Math.ceil(Number(m[1]))));
  }
  return 21; // Safe default for 3 RPM free-tier TTS quota window
}

function wrapRawPcm24kAsWav(pcmBuf: Buffer, sampleRate = 24000, channels = 1, bitsPerSample = 16): Buffer {
  // If buffer already starts with RIFF...WAVE header, return as-is
  if (pcmBuf.length >= 12 && pcmBuf.toString('ascii', 0, 4) === 'RIFF' && pcmBuf.toString('ascii', 8, 12) === 'WAVE') {
    return pcmBuf;
  }
  const header = Buffer.alloc(44);
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuf.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuf.length, 40);
  return Buffer.concat([header, pcmBuf]);
}

async function synthesizeSpeechParagraph(params: {
  audioClient: GoogleGenAI;
  text: string;
  voiceId: string;
  style?: string;
  targetLanguage?: string;
  modelPreference?: 'auto' | 'gemini-3.8-flash-lite-tts' | 'gemini-3.8-flash-tts';
  isGeminiPlatform?: boolean;
  onStatus?: (stage: string, cooldownSec?: number) => void;
  isCancelled?: () => boolean;
}): Promise<{ audioBase64: string; mimeType: string; durationSec: number; modelUsed: string }> {
  const {
    audioClient,
    text,
    voiceId,
    style,
    targetLanguage,
    modelPreference = 'auto',
    isGeminiPlatform = false,
    onStatus,
    isCancelled,
  } = params;
  const trimmedText = String(text || '').trim();
  if (!trimmedText) {
    throw new Error('配音文字不可為空。');
  }

  const isCustomVoice = voiceId.startsWith('voice_') || voiceId.startsWith('voicekey_');
  const primaryModel =
    modelPreference === 'gemini-3.8-flash-tts'
      ? 'gemini-3.8-flash-tts'
      : modelPreference === 'gemini-3.8-flash-lite-tts'
      ? 'gemini-3.8-flash-lite-tts'
      : isCustomVoice
      ? 'gemini-3.8-flash-tts'
      : 'gemini-3.8-flash-lite-tts';

  const fallbackModel =
    primaryModel === 'gemini-3.8-flash-lite-tts' ? 'gemini-3.8-flash-tts' : 'gemini-3.8-flash-lite-tts';
  const candidateModels = [primaryModel, fallbackModel];
  const bcp47Lang = mapLanguageCodeToBcp47(targetLanguage);

  let lastErr: any = null;
  const maxAttempts = 5;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (isCancelled?.()) {
      throw new Error('CANCELLED');
    }
    const modelToUse = attempt <= 3 ? candidateModels[0] : candidateModels[1];
    try {
      const inputBlock: Record<string, any> = {
        type: 'text',
        text: trimmedText,
      };
      if (style && style.trim()) {
        inputBlock.annotations = [
          {
            type: 'speech_metadata',
            style: style.trim(),
          },
        ];
      }

      let audioData: string | undefined;
      try {
        const interaction: any = await withTimeout(
          (audioClient as any).interactions.create({
            model: modelToUse,
            input: [inputBlock],
            response_format: { type: 'audio' },
            generation_config: {
              speech_config: [
                {
                  language: bcp47Lang,
                  voice: voiceId || 'Kore',
                },
              ],
            },
            store: false,
          }),
          90_000,
          modelToUse
        );

        audioData =
          interaction?.output_audio?.data ||
          interaction?.outputs?.find?.((o: any) => o?.type === 'audio' && o?.data)?.data;
      } catch (interErr: any) {
        const interMsg = String(interErr?.message || '');
        const interStatus = interErr?.status || interErr?.code;
        const canFallbackToGenerateContent =
          isGeminiPlatform &&
          !isCustomVoice &&
          (interStatus === 404 ||
            interStatus === 400 ||
            interMsg.includes('404') ||
            interMsg.includes('text/html') ||
            interMsg.includes('NOT_FOUND') ||
            interMsg.includes('UNIMPLEMENTED') ||
            interMsg.toLowerCase().includes('not found') ||
            interMsg.toLowerCase().includes('not supported'));

        if (!canFallbackToGenerateContent) {
          throw interErr;
        }

        // Gemini Platform fallback: call publishers/google/models/{model}:generateContent on v1beta1
        const voiceName = (voiceId || 'Kore').trim();
        const capitalizedVoice = voiceName ? voiceName.charAt(0).toUpperCase() + voiceName.slice(1) : 'Kore';
        const promptText = style && style.trim() ? `${style.trim()}: ${trimmedText}` : trimmedText;
        const genRes: any = await withTimeout(
          audioClient.models.generateContent({
            model: modelToUse,
            contents: promptText,
            config: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: {
                    voiceName: capitalizedVoice,
                  },
                },
              },
            } as any,
          }),
          90_000,
          `${modelToUse}:generateContent`
        );

        const parts = genRes?.candidates?.[0]?.content?.parts || [];
        const audioPart = parts.find((p: any) => p?.inlineData?.data);
        if (audioPart?.inlineData?.data) {
          const rawBuf = Buffer.from(audioPart.inlineData.data, 'base64');
          const wavBuf = wrapRawPcm24kAsWav(rawBuf, 24000, 1, 16);
          audioData = wavBuf.toString('base64');
        } else {
          throw interErr;
        }
      }

      if (!audioData || typeof audioData !== 'string') {
        throw new Error(`${modelToUse} 未回傳音訊資料。`);
      }

      const wavBuf = wrapRawPcm24kAsWav(Buffer.from(audioData, 'base64'), 24000, 1, 16);
      const wavMeta = parsePcm16Wav(wavBuf);
      const durationSec = wavMeta?.durationSec
        ? Number(wavMeta.durationSec.toFixed(2))
        : Number(Math.max(0.5, (wavBuf.length - 44) / (24000 * 2)).toFixed(2));

      return {
        audioBase64: wavBuf.toString('base64'),
        mimeType: 'audio/wav',
        durationSec,
        modelUsed: modelToUse,
      };
    } catch (err: any) {
      lastErr = err;
      const errMsg = err?.message || String(err || '');
      const status = err?.status || err?.code;
      const formatted = formatApiError(err);

      const isBilling =
        Boolean(formatted.isBillingError) ||
        status === 402 ||
        errMsg.toLowerCase().includes('payment_required') ||
        errMsg.toLowerCase().includes('prepayment credits') ||
        errMsg.toLowerCase().includes('credits are depleted');

      if (
        isBilling ||
        (formatted.isAuthError &&
          (errMsg.includes('API_KEY_INVALID') ||
            errMsg.includes('API key not valid') ||
            errMsg.includes('API_KEY_SERVICE_BLOCKED')))
      ) {
        throw err;
      }

      const isRateLimit =
        !isBilling &&
        (status === 429 ||
          errMsg.includes('429') ||
          errMsg.includes('RESOURCE_EXHAUSTED') ||
          errMsg.toLowerCase().includes('quota exceeded') ||
          errMsg.toLowerCase().includes('too many requests'));

      const isBusy =
        status === 503 ||
        status === 500 ||
        status === 504 ||
        errMsg.includes('503') ||
        errMsg.includes('UNAVAILABLE') ||
        errMsg.includes('DEADLINE_EXCEEDED');

      if ((isRateLimit || isBusy) && attempt < maxAttempts) {
        const waitSec = isRateLimit ? parseRetryDelaySeconds(errMsg) : Math.min(12, 3 * attempt);
        for (let rem = waitSec; rem > 0; rem--) {
          if (isCancelled?.()) throw new Error('CANCELLED');
          onStatus?.(
            isRateLimit
              ? `TTS 達到速率配額視窗 (429)，智慧節流冷卻倒數 ${rem} 秒後自動續傳...`
              : `TTS 服務暫時忙碌 (${status || '503'})，${rem} 秒後自動重試...`,
            rem
          );
          await new Promise((r) => setTimeout(r, 1000));
        }
        onStatus?.(`正在透過 ${modelToUse} 重新合成...`, 0);
        continue;
      }

      // If primary model returned 404/400 unsupported, try fallback model once
      if (attempt === 1 && (status === 404 || errMsg.toLowerCase().includes('not found'))) {
        attempt = 3; // Jump to candidateModels[1] on next iteration
        continue;
      }

      break;
    }
  }

  throw lastErr || new Error('語音合成失敗，請稍後再試。');
}

function summarizeErrorForLog(err: any): string {
  const raw = String(err?.message || err || 'Unknown error');
  const stripped = raw
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.slice(0, 180) || 'Unknown error';
}

/**
 * 8A. List available Gemini Voices (user's custom replicated/prompted voices + Google prebuilt catalog)
 */
app.get('/api/voices', async (req, res) => {
  const platformConfig = getPlatformConfigFromReq(req);
  const search = String(req.query.search || '').trim().toLowerCase();
  const typeFilter = String(req.query.type || '').trim().toLowerCase();

  const filterBuiltIn = () =>
    search
      ? FALLBACK_PREBUILT_VOICES.filter(
          (v) =>
            v.displayName.toLowerCase().includes(search) ||
            v.id.toLowerCase().includes(search) ||
            v.description.toLowerCase().includes(search)
        )
      : FALLBACK_PREBUILT_VOICES;

  // Gemini Platform (aiplatform.googleapis.com) does not expose the /voices listing endpoint;
  // serve the built-in curated voice catalog directly without triggering a 404 request.
  if (platformConfig.platform === 'agent_platform') {
    const filtered = filterBuiltIn();
    return res.json({
      voices: filtered,
      source: 'catalog',
      platform: 'agent_platform',
      total: filtered.length,
    });
  }

  const audioClient = getAudioV1BetaClient(platformConfig);

  try {
    if (typeof (audioClient as any)?.voices?.list !== 'function') {
      const filtered = filterBuiltIn();
      return res.json({
        voices: filtered,
        source: 'fallback',
        total: filtered.length,
      });
    }

    const listParams: Record<string, any> = {
      page_size: 120,
    };
    if (typeFilter === 'replicated' || typeFilter === 'prebuilt' || typeFilter === 'prompted') {
      listParams.type = [typeFilter];
    }

    const response: any = await withTimeout(
      (audioClient as any).voices.list(listParams),
      15_000,
      'voices.list'
    );

    const apiVoices = Array.isArray(response?.voices) ? response.voices : [];
    const mapped = apiVoices
      .map((v: any) => ({
        id: String(v.id || v.key || v.display_name || ''),
        displayName: String(v.display_name || v.id || 'Unnamed Voice'),
        type: (v.type === 'replicated' || v.type === 'prompted' ? v.type : 'prebuilt') as 'prebuilt' | 'replicated' | 'prompted',
        language: v.language_code || 'multilingual',
        gender: v.gender || undefined,
        description: [v.persona, v.description, v.context, v.accent].filter(Boolean).join(' · ') || undefined,
        stored: v.type === 'replicated' || v.type === 'prompted' ? Boolean(v.id) : undefined,
        expiresAt: v.expire_time || undefined,
      }))
      .filter((v: any) => Boolean(v.id));

    const combined = mapped.length > 0 ? mapped : FALLBACK_PREBUILT_VOICES;
    const filtered = search
      ? combined.filter(
          (v: any) =>
            v.displayName.toLowerCase().includes(search) ||
            v.id.toLowerCase().includes(search) ||
            String(v.description || '').toLowerCase().includes(search) ||
            String(v.language || '').toLowerCase().includes(search)
        )
      : combined;

    return res.json({
      voices: filtered,
      source: mapped.length > 0 ? 'api' : 'fallback',
      total: filtered.length,
    });
  } catch (err: any) {
    console.info('[Voices API] Using built-in voice catalog:', summarizeErrorForLog(err));
    const filtered = filterBuiltIn();
    return res.json({
      voices: filtered,
      source: 'fallback',
      total: filtered.length,
    });
  }
});

/**
 * 8B. Create a Custom Replicated Voice Asset (requires Google AI Studio Paid Tier 1+ API Key, 10-30s source audio + spoken consent audio)
 */
app.post('/api/voices/replicate', async (req, res) => {
  try {
    const {
      displayName,
      sourceAudioBase64,
      sourceMimeType = 'audio/wav',
      consentAudioBase64,
      consentMimeType = 'audio/wav',
      store = true,
      languageCode = 'zh-TW',
      description,
    } = req.body || {};

    const cleanName = String(displayName || '').trim().slice(0, 60);
    if (!cleanName) {
      return res.status(400).json({ error: '請輸入自訂聲音名稱。' });
    }

    const cleanBase64Str = (raw: any) => {
      if (!raw || typeof raw !== 'string') return '';
      const stripped = raw.includes(',') ? raw.split(',')[1] : raw;
      return stripped.replace(/\s+/g, '');
    };

    const sourceB64 = cleanBase64Str(sourceAudioBase64);
    const consentB64 = cleanBase64Str(consentAudioBase64);
    if (!sourceB64 || !consentB64) {
      return res.status(400).json({
        error: '建立自訂複製聲音需要同時提供「人聲樣本（10～30 秒）」與「本人授權同意錄音」。',
      });
    }

    const platformConfig = getPlatformConfigFromReq(req);
    if (platformConfig.platform === 'agent_platform') {
      return res.status(400).json({
        error:
          '自訂聲音複製（Voices API）目前僅透過 Google AI Studio（v1beta，Paid Tier 1 以上）提供；Gemini Platform 模式請直接使用內建預設聲線，或於右上角切換至 Google AI Studio 建立自訂複製聲音。',
        code: 'VOICES_API_AI_STUDIO_ONLY',
      });
    }

    const audioClient = getAudioV1BetaClient(platformConfig);
    if (typeof (audioClient as any)?.voices?.create !== 'function') {
      return res.status(501).json({ error: '目前 SDK 環境尚未支援 Voice Replication API。' });
    }

    const voicePayload: Record<string, any> = {
      type: 'replicated',
      replicated: {
        source_audio: {
          data: sourceB64,
          mime_type: sourceMimeType || 'audio/wav',
        },
        consent_audio: {
          data: consentB64,
          mime_type: consentMimeType || 'audio/wav',
        },
      },
    };
    if (store) {
      voicePayload.display_name = cleanName;
      voicePayload.language_code = mapLanguageCodeToBcp47(languageCode);
      if (description && String(description).trim()) {
        voicePayload.description = String(description).trim().slice(0, 200);
      }
    }

    const created: any = await withTimeout(
      (audioClient as any).voices.create({
        store: Boolean(store),
        voice: voicePayload,
      }),
      90_000,
      'voices.create'
    );

    const resolvedId = store ? String(created?.id || '') : String(created?.key || '');
    if (!resolvedId) {
      return res.status(500).json({ error: 'Google Voices API 未回傳有效的聲音識別碼。' });
    }

    return res.json({
      voice: {
        id: resolvedId,
        displayName: created?.display_name || cleanName,
        type: 'replicated',
        language: created?.language_code || mapLanguageCodeToBcp47(languageCode),
        description: created?.description || description || (store ? '雲端保存自訂複製聲線' : '隱私無狀態複製聲線（7 天有效）'),
        stored: Boolean(store),
        voiceKey: !store ? resolvedId : undefined,
        createdAt: new Date().toISOString(),
        expiresAt: created?.expire_time || undefined,
      },
    });
  } catch (err: any) {
    console.error('[Voices API] Replicate error:', summarizeErrorForLog(err));
    const errMsg = err?.message || String(err || '');
    const status = err?.status || err?.code;

    if (
      status === 403 ||
      errMsg.includes('PERMISSION_DENIED') ||
      errMsg.toLowerCase().includes('paid') ||
      errMsg.toLowerCase().includes('billing') ||
      errMsg.toLowerCase().includes('tier')
    ) {
      return res.status(403).json({
        error:
          '自訂聲音複製（Voice Replication）需要 Google AI Studio Paid Tier 1 以上付費金鑰。免費層金鑰無法建立複製聲線，請改用內建預設聲線或於右上角切換付費金鑰。',
        code: 'PAID_TIER_REQUIRED',
      });
    }
    if (errMsg.toLowerCase().includes('consent') || errMsg.toLowerCase().includes('speaker')) {
      return res.status(400).json({
        error:
          `授權同意驗證未通過：請確認兩段錄音皆為「同一位成年講者」在安靜環境下錄製，且同意錄音清楚朗讀完整授權聲明。(${summarizeErrorForLog(err).slice(0, 140)})`,
        code: 'CONSENT_VERIFICATION_FAILED',
      });
    }

    const formatted = formatApiError(err);
    return res.status(formatted.status || 500).json({
      error: `建立自訂聲音失敗：${formatted.message}`,
      code: formatted.code,
    });
  }
});

/**
 * 8C. Delete a Stored Custom Voice Asset (voice_...)
 */
app.delete('/api/voices/:voiceId', async (req, res) => {
  try {
    const voiceId = String(req.params.voiceId || '').trim();
    if (!voiceId || !voiceId.startsWith('voice_')) {
      return res.status(400).json({ error: '僅支援刪除雲端保存的自訂聲音（voice_ 開頭）。' });
    }
    const platformConfig = getPlatformConfigFromReq(req);
    const audioClient = getAudioV1BetaClient(platformConfig);

    await withTimeout((audioClient as any).voices.delete(voiceId), 15_000, 'voices.delete');
    return res.json({ deleted: true, id: voiceId });
  } catch (err: any) {
    const formatted = formatApiError(err);
    console.warn('[Voices API] Delete failed:', formatted.status, summarizeErrorForLog(err));
    return res.status(formatted.status || 500).json({
      error: `刪除自訂聲音失敗：${formatted.message}`,
      code: formatted.code,
    });
  }
});

/**
 * 9A. Synthesize a Single Dubbing Paragraph or Voice Audition Clip (returns 24kHz mono WAV base64)
 */
app.post('/api/dubbing-segment', async (req, res) => {
  try {
    const {
      text,
      voiceId = 'Kore',
      style,
      targetLanguage = 'zh-TW',
      modelPreference = 'auto',
    } = req.body || {};

    if (!text || typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ error: '請提供要配音的文字內容。' });
    }

    const platformConfig = getPlatformConfigFromReq(req);
    const audioClient = getAudioV1BetaClient(platformConfig);
    const isGeminiPlatform = platformConfig.platform === 'agent_platform';

    const result = await synthesizeSpeechParagraph({
      audioClient,
      text: text.trim().slice(0, 1800),
      voiceId: String(voiceId || 'Kore').trim(),
      style: typeof style === 'string' ? style : undefined,
      targetLanguage,
      modelPreference,
      isGeminiPlatform,
    });

    return res.json(result);
  } catch (err: any) {
    const formatted = formatApiError(err);
    if (formatted.status >= 500) {
      console.error('[Dubbing Segment] Error:', summarizeErrorForLog(err));
    } else {
      console.warn(
        '[Dubbing Segment] Upstream error:',
        formatted.status,
        formatted.code || '',
        summarizeErrorForLog(err)
      );
    }
    return res.status(formatted.status || 500).json({
      error: `單段語音合成失敗：${formatted.message}`,
      code: formatted.code,
      isAuthError: formatted.isAuthError,
      isBillingError: Boolean(formatted.isBillingError),
    });
  }
});

// ---------------- Async Paced Batch Dubbing Job Queue ----------------
interface DubbingCompletedItem {
  id: string;
  audioBase64: string;
  durationSec: number;
  modelUsed: string;
  error?: string;
}

interface AsyncDubbingJob {
  id: string;
  status: 'processing' | 'completed' | 'failed' | 'cancelled';
  stage: string;
  totalParagraphs: number;
  completedCount: number;
  failedCount: number;
  currentParagraphId?: string;
  currentModel?: string;
  cooldownSec: number;
  cancelled: boolean;
  outputs: DubbingCompletedItem[];
  createdAt: number;
  updatedAt: number;
  error?: string;
}

const dubbingJobs = new Map<string, AsyncDubbingJob>();

function cleanupExpiredDubbingJobs() {
  const now = Date.now();
  const ttlMs = 30 * 60 * 1000;
  for (const [id, job] of dubbingJobs.entries()) {
    if (now - job.updatedAt > ttlMs) {
      dubbingJobs.delete(id);
    }
  }
}

/**
 * 9B. Submit Async Paced Batch Dubbing Job (processes natural paragraphs sequentially with 429 cooldown protection)
 */
app.post('/api/dubbing-job', (req, res) => {
  try {
    cleanupExpiredDubbingJobs();
    const {
      paragraphs,
      targetLanguage = 'zh-TW',
      modelPreference = 'auto',
    } = req.body || {};

    if (!Array.isArray(paragraphs) || paragraphs.length === 0) {
      return res.status(400).json({ error: '缺少待配音的語段清單。' });
    }
    if (paragraphs.length > 300) {
      return res.status(400).json({ error: '單次配音任務最多支援 300 個自然語段。' });
    }

    const platformConfig = getPlatformConfigFromReq(req);
    const audioClient = getAudioV1BetaClient(platformConfig);
    const jobId = `dub_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const now = Date.now();

    const job: AsyncDubbingJob = {
      id: jobId,
      status: 'processing',
      stage: `已建立配音排程（共 ${paragraphs.length} 個自然語段），開始合成第 1 段...`,
      totalParagraphs: paragraphs.length,
      completedCount: 0,
      failedCount: 0,
      cooldownSec: 0,
      cancelled: false,
      outputs: [],
      createdAt: now,
      updatedAt: now,
    };
    dubbingJobs.set(jobId, job);

    void (async () => {
      try {
        for (let i = 0; i < paragraphs.length; i++) {
          if (job.cancelled) {
            job.status = 'cancelled';
            job.stage = '已由使用者中止配音排程';
            job.updatedAt = Date.now();
            return;
          }

          const para = paragraphs[i];
          const paraId = String(para.id || `p_${i + 1}`);
          const paraText = String(para.text || '').trim();
          const paraVoice = String(para.voiceId || 'Kore').trim();
          const paraStyle = typeof para.style === 'string' ? para.style : undefined;

          job.currentParagraphId = paraId;
          job.cooldownSec = 0;
          job.stage = `正在合成第 ${i + 1} / ${paragraphs.length} 段（聲線：${paraVoice.startsWith('voice') ? '自訂複製聲線' : paraVoice}）...`;
          job.updatedAt = Date.now();

          if (!paraText) {
            job.completedCount++;
            continue;
          }

          try {
            const synthesized = await synthesizeSpeechParagraph({
              audioClient,
              text: paraText,
              voiceId: paraVoice,
              style: paraStyle,
              targetLanguage,
              modelPreference,
              isGeminiPlatform: platformConfig.platform === 'agent_platform',
              isCancelled: () => job.cancelled,
              onStatus: (stageMsg, cooldown) => {
                job.stage = `第 ${i + 1}/${paragraphs.length} 段：${stageMsg}`;
                if (typeof cooldown === 'number') job.cooldownSec = cooldown;
                job.updatedAt = Date.now();
              },
            });

            job.currentModel = synthesized.modelUsed;
            job.outputs.push({
              id: paraId,
              audioBase64: synthesized.audioBase64,
              durationSec: synthesized.durationSec,
              modelUsed: synthesized.modelUsed,
            });
            job.completedCount++;
            job.cooldownSec = 0;
            job.updatedAt = Date.now();
          } catch (segErr: any) {
            if (segErr?.message === 'CANCELLED' || job.cancelled) {
              job.status = 'cancelled';
              job.stage = '已由使用者中止配音排程';
              job.updatedAt = Date.now();
              return;
            }
            const formatted = formatApiError(segErr);
            if (formatted.isAuthError || formatted.isBillingError) {
              job.status = 'failed';
              job.error = formatted.message;
              job.stage = formatted.isBillingError
                ? 'API 預付額度已用盡 (402)，已停止配音排程'
                : 'API 金鑰驗證失敗，已停止配音排程';
              job.updatedAt = Date.now();
              return;
            }
            job.failedCount++;
            job.outputs.push({
              id: paraId,
              audioBase64: '',
              durationSec: 0,
              modelUsed: '',
              error: formatted.message,
            });
            job.updatedAt = Date.now();
          }

          // Gentle pacing delay between paragraphs to stay friendly with RPM windows
          if (i < paragraphs.length - 1 && !job.cancelled) {
            await new Promise((r) => setTimeout(r, 1100));
          }
        }

        job.status = 'completed';
        job.cooldownSec = 0;
        job.stage =
          job.failedCount > 0
            ? `配音排程完成（成功 ${job.completedCount} 段，失敗 ${job.failedCount} 段，可針對失敗段落單獨重配）`
            : `全部 ${job.completedCount} 個自然語段配音完成`;
        job.updatedAt = Date.now();
      } catch (bgErr: any) {
        const formatted = formatApiError(bgErr);
        job.status = 'failed';
        job.error = formatted.message;
        job.stage = '配音排程發生錯誤';
        job.updatedAt = Date.now();
      }
    })();

    return res.status(202).json({
      jobId,
      status: job.status,
      stage: job.stage,
      totalParagraphs: job.totalParagraphs,
    });
  } catch (err: any) {
    const formatted = formatApiError(err);
    return res.status(formatted.status || 500).json({ error: formatted.message });
  }
});

/**
 * 9C. Poll Async Dubbing Job with incremental cursor (?since=N) so audio payloads are transferred once
 */
app.get('/api/dubbing-job/:jobId', (req, res) => {
  cleanupExpiredDubbingJobs();
  const job = dubbingJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: '找不到此配音任務或任務已過期。', code: 'JOB_NOT_FOUND' });
  }

  const since = Math.max(0, Number(req.query.since) || 0);
  const newOutputs = job.outputs.slice(since);
  const nextCursor = job.outputs.length;

  const payload = {
    jobId: job.id,
    status: job.status,
    stage: job.stage,
    totalParagraphs: job.totalParagraphs,
    completedCount: job.completedCount,
    failedCount: job.failedCount,
    currentParagraphId: job.currentParagraphId,
    currentModel: job.currentModel,
    cooldownSec: job.cooldownSec,
    newOutputs,
    nextCursor,
    error: job.error,
  };

  if (job.status !== 'processing' && nextCursor === job.outputs.length && newOutputs.length === 0) {
    // Allow one extra poll drain before cleaning up; or clean up once fully drained
    dubbingJobs.delete(job.id);
  }

  return res.json(payload);
});

/**
 * 9D. Cancel Running Async Dubbing Job
 */
app.post('/api/dubbing-job/:jobId/cancel', (req, res) => {
  const job = dubbingJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: '找不到此配音任務。' });
  }
  job.cancelled = true;
  job.status = 'cancelled';
  job.stage = '正在中止配音排程...';
  job.updatedAt = Date.now();
  return res.json({ cancelled: true, jobId: job.id });
});

// 404 handler for API routes to prevent falling through to Vite HTML
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: `找不到此 API 端點: ${req.method} ${req.url}` });
});

// Express error handler for API routes
app.use('/api', (err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('API Error Middleware caught:', err);
  const formatted = formatApiError(err);
  res.status(formatted.status || 500).json({
    error: formatted.message,
    code: formatted.code,
    isAuthError: formatted.isAuthError,
  });
});

// Serve single-threaded @ffmpeg/core ESM assets locally for browser-side lossless MP4 muxing (zero Cloud Run CPU/RAM cost)
const ffmpegCoreDir = path.join(process.cwd(), 'node_modules', '@ffmpeg', 'core', 'dist', 'esm');
if (fs.existsSync(ffmpegCoreDir)) {
  app.use(
    '/ffmpeg-core',
    express.static(ffmpegCoreDir, {
      maxAge: '7d',
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.wasm')) {
          res.setHeader('Content-Type', 'application/wasm');
        } else if (filePath.endsWith('.js')) {
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        }
      },
    })
  );
}

// ---------------- Vite Middleware / Static Serving ----------------

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`AudioScribe server running on http://0.0.0.0:${PORT}`);
  });
  // Align Node HTTP keep-alive & request timeouts with Cloud Run / Google Frontend (prevents intermittent 502 Bad Gateway)
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 70_000;
  httpServer.requestTimeout = 300_000;
}

process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled Promise Rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err);
});

startServer();
