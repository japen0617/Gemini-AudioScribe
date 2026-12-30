# AudioScribe & Subtitle Studio

AudioScribe & Subtitle Studio 是一個以 React、Vite、Express 與 Google Gemini（**Gemini Transcribe 1** 主引擎 ＋ **Gemini 3.5 Transcribe + VAD** 備援 ＋ **Gemini Helium**）建立的瀏覽器語音轉錄與字幕工作室。它可以將音訊或影片轉成精準逐字稿、時間軸 SRT/VTT 字幕、AI 深度摘要與多語言翻譯，並提供**轉譯前自訂詞彙提示**與**轉譯後大語言模型錯字與字義修正**，支援匯出常見字幕及完整報告套件。

## 核心功能

- **多元音訊與視訊輸入**：支援上傳本機音檔、瀏覽器即時麥克風錄音（含波形視覺化）、內建範例音訊，以及 Gemini Platform（原 Vertex AI）專屬 **Google Cloud Storage（`gs://...`）雲端音檔直連**。
- **MP4 / MOV 純音軌自動抽取**：支援 MP3、WAV、M4A、AAC、OGG、FLAC、WebM、MP4、MOV、M4V，影片檔案會先在瀏覽器剝離影像僅保留純音訊以大幅縮減體積。
- **解除 15 分鐘單段上限（雙平台大檔直傳與智慧分段）**：
  - **Google AI Studio**：支援「智慧整檔模式」，大檔透過 8 MB 分片上傳（`POST /api/upload-chunk`）由後端組裝並串接 **Gemini Files API**（最高 2 GB／最長 8 小時），單次呼叫完成轉錄並於 `finally` 立即清除雲端與暫存檔。
  - **Gemini Platform（原 Vertex AI）**：優先保留原始壓縮音訊格式（MP3 / M4A / AAC / OGG / FLAC / WebM，單段 ≤ 14 MB 不強制轉膨脹 WAV），超過門檻自動靜音谷底切片，亦支援直接輸入 `gs://` GCS 路徑（最高 8 小時）。
  - 亦支援手動指定 0.5 ～ 60 分鐘自訂分段時長，全面避免 `413 Request Entity Too Large` 並無縫拼接全域時間軸。
- **可勾選「人聲標註」與跨段 AI 講者統整**：使用者可於上傳頁自由勾選是否啟用講者分離（`diarization_mode: 'speaker'`）；若勾選且音檔超過 15 分鐘（觸發模型人聲標註單段上限），系統會自動於 ≤ 14 分鐘靜音處分段轉錄，並呼叫 **`gemini-helium`**（`POST /api/reconcile-speakers`）比對跨段語境統一講者編號，確保全片講者連貫一致。
- **Gemini Transcribe 1 原生逐字時間軸主引擎**：Google AI Studio 與 Gemini Platform 模式皆預設優先透過 Interactions API 呼叫正式版 **`gemini-transcribe-1`**（啟用 `verbatim` 模式、逐字時間戳 `timestamp_granularities: ['word']`、可選說話者分離與原生最高 1,000 筆 `custom_vocabulary` 詞庫），單次請求即可取得毫秒級起訖時間直接組裝零飄移 SRT 字幕。
- **波形語音偵測（VAD）短窗對齊備援引擎**：完整保留既有 PCM16 WAV 25ms 動態底噪／雙門檻遲滯 VAD 短窗切割管線，當主引擎暫時不可用、端點不支援或未回傳逐字時間戳時自動無縫接手。
- **AI 中文配音工作室（路線 A：依翻譯字幕與時間軸生成中文配音）**：
  - 支援瀏覽與試聽 Gemini 預設聲線（`GET /api/voices`），以及**上傳或麥克風錄製自訂聲音資產複製**（`POST /api/voices/replicate`，含官方授權朗讀稿，支援雲端保存 `voice_` 與免保存暫時金鑰 `voicekey_` 兩種模式，需付費 Tier 1 以上）。
  - 支援多講者個別指定聲線與配音語氣指令、依自然停頓自動合併字幕為 15～35 秒段落進行非同步節流批次生成（`gemini-3.8-flash-lite-tts` / `gemini-3.8-flash-tts`，Gemini Platform 走 `v1beta1` Interactions API 並支援自動備援 `:generateContent`），可單段微調講稿與單段重配。
  - 內建瀏覽器 Web Audio `OfflineAudioContext` 時間軸混音引擎：支援「純中文配音 WAV」與「原聲降噪混音 WAV（原聲預設 -18 dB，0%～40% 可調，含 1.0x～1.25x 輕微防重疊加速）」，成品自動同步整合至匯出中心與一鍵 ZIP 打包。
  - **瀏覽器端無損換音軌＋內嵌繁中軟字幕 MP4 匯出（Cloud Run 零負擔）**：採用單執行緒 `@ffmpeg/ffmpeg` WASM（由 Express 本地 `/ffmpeg-core` 供應，無需 COOP/COEP Header、不佔伺服器記憶體或上傳頻寬），直接無損複製原影片視訊軌（`-c:v copy`）、封裝 AAC 192k 中文配音音軌、可選保留原聲為雙語第二音軌，並內嵌標準 MP4 `mov_text`（TX3G）繁中／雙語軟字幕；內建 **Apple QuickTime Player `tkhd`/`tx3g` 原位修補器**解決 FFmpeg 預設 `0×0` 字幕框在 QuickTime 隱形的問題，同時於網頁預覽即時掛載 WebVTT 字幕。
- **轉譯前自訂詞彙／專有名詞詞庫**：在開始轉譯前可預先輸入專有名詞、人名、英文縮寫或「`誤聽詞 => 正確詞`」對照表（自動記憶於本機），主引擎原生注入 `custom_vocabulary` 並支援確定性詞彙替換，備援引擎則注入轉錄提示詞。
- **轉譯後 AI 錯字與字義修正工作室**：支援將逐字稿與字幕送交預設的 **Gemini Helium** 大語言模型進行三種模式校對，提供逐句 Diff 差異對照、音訊跳轉核對原聲、勾選式套用與**一鍵還原至校對前版本**。
- **雙平台獨立金鑰與端點管理**：Google AI Studio 嚴格限定 `https://generativelanguage.googleapis.com/v1beta`；Gemini Platform（原 Vertex AI）嚴格限定官方 `aiplatform.googleapis.com`（支援 API Key 直連 Express Mode 與 GCP 專案模式），雙平台金鑰完全分開儲存且不做前綴猜測。
- **智慧 5 層模型降級與節流復原機制（Waterfall Cascade）**：文字校對、AI 摘要、跨段講者統整與多語言翻譯預設優先使用 **`gemini-helium`**，配額滿（429）或高負載（503）時自動依序降級至 `gemini-3.8-flash` → `gemini-3.7-flash` → `gemini-3.5-flash` → **`gemini-3.5-flash-lite`**；遇到 `402 Payment Required` 預付額度用盡時立即中止重試並顯示計費儲值導引。
- **非同步分批上下文多語言翻譯與多元匯出**：長影片採每批 50 句（降級 `flash-lite` 縮為 30 句）含 `anchor` 原文開頭錨點 1 對 1 防錯位校驗循序翻譯，支援單一或一鍵打包匯出 SRT、雙語 SRT、WebVTT、TXT 逐字稿、純文字完整報告（無 Markdown 語法、保留主題章節時間軸時間戳記）、AI 中文配音 WAV、原畫質中文配音 MP4、JSON 與 ZIP。
- **本機離線專案保存**：專案資料、原音訊、原影片快取（≤ 350 MB，供一鍵合體匯出 MP4）與配音音軌儲存在瀏覽器 IndexedDB（刪除專案自動清理所有關聯影片與配音快取；不支援時自動退回 localStorage）。

## 模型配置總覽

| 任務類型 | Google AI Studio (`v1beta`) | Gemini Platform (`aiplatform` `v1beta1`) | 備援／配額滿自動降級順序 |
| --- | --- | --- | --- |
| 語音轉錄主引擎 | `gemini-transcribe-1`（Interactions API 原生逐字時間戳） | `gemini-transcribe-1`（優先，失敗自動備援 `3.5-transcribe-preview` + VAD） | 自動切換 `gemini-3.5-transcribe` / `preview` + VAD 短窗 → 預設 LLM 降級鏈 |
| 錯字與字義修正（預設 LLM） | `gemini-helium` | `gemini-helium` | `gemini-3.8-flash` → `gemini-3.7-flash` → `gemini-3.5-flash` → `gemini-3.5-flash-lite` |
| AI 摘要與章節分析 | `gemini-helium` | `gemini-helium` | `gemini-3.8-flash` → `gemini-3.7-flash` → `gemini-3.5-flash` → `gemini-3.5-flash-lite` |
| 多語言字幕翻譯與跨段講者統整 | `gemini-helium` | `gemini-helium` | `gemini-3.8-flash` → `gemini-3.7-flash` → `gemini-3.5-flash` → `gemini-3.5-flash-lite` |
| AI 中文配音合成（TTS）與自訂聲音複製 | `gemini-3.8-flash-lite-tts` / `gemini-3.8-flash-tts` ＋ Voices API (`v1beta`) | `gemini-3.8-flash-lite-tts` / `gemini-3.8-flash-tts`（`v1beta1` Interactions API，必要時自動備援 `:generateContent`） | 自動 429/503 冷卻重試與非同步段落節流生成 |

## 技術架構

```text
瀏覽器 (React + Vite)
  ├─ 音訊/視訊解碼、自適應 WAV 採樣、自訂分段切割與匯出
  ├─ Web Audio 時間軸混音 ＋ 單執行緒 FFmpeg WASM 無損 MP4 封裝（/ffmpeg-core）
  ├─ 自訂詞彙管理、AI 校對 Diff 審閱與一鍵還原
  ├─ IndexedDB / localStorage 專案、音訊與原影片快取
  └─ Express API (/api/*) & 靜態核心 (/ffmpeg-core)
       ├─ Google AI Studio (https://generativelanguage.googleapis.com/v1beta)
       └─ Gemini Platform (https://aiplatform.googleapis.com/v1beta1)
```

主要目錄：

- `src/App.tsx`：頁面狀態、二進位音訊上傳、原影片快取（≤ 350 MB）與分段轉錄管線。
- `src/types.ts`：專案、字幕、配音、自訂詞彙與 AI 校對紀錄型別定義。
- `src/components/`：儀表板、上傳與詞庫設定（`AudioUploader`）、處理進度、平台與金鑰設定（`ApiSettingsModal`、`PlatformStatusBar`）、工作室檢視（`TranscriptDetailView`）與 AI 中文配音工作室（`DubbingStudioTab`）。
- `src/utils/audioUtils.ts`：格式判斷、metadata、音訊解碼、24kHz 單聲道 WAV 編碼、自適應採樣與切割。
- `src/utils/dubbingMixer.ts`：自然停頓段落分組與瀏覽器 Web Audio `OfflineAudioContext` 時間軸配音混音引擎。
- `src/utils/videoMuxer.ts`：瀏覽器單執行緒 `@ffmpeg/ffmpeg` 無損 MP4 換音軌、軟字幕（`mov_text`）封裝與 Apple QuickTime Player `tkhd`/`tx3g` 原位修補器。
- `src/utils/subtitleUtils.ts`：SRT/VTT/TXT/純文字完整報告/ZIP（含配音 WAV）匯出。
- `src/utils/db.ts`：IndexedDB / localStorage 儲存層、原影片與配音快取管理及自訂聲音資產設定保存。
- `server.ts`：Express 伺服器、分片上傳與 Gemini Files API 管線、跨段講者統整、Voices API、非同步節流 TTS 配音、`/ffmpeg-core` 靜態供應與模型降級重試引擎。

## 環境需求

- Node.js 18+（建議使用 LTS 版本），或 Bun。
- 可存取 Google AI Studio 或 Gemini Platform（原 Vertex AI）的 API Key。
- 支援 Web Audio API、WebAssembly、MediaRecorder 與 IndexedDB 的現代瀏覽器。

## 快速開始

```bash
git clone <repository-url>
cd gemini-
npm install
cp .env.example .env
```

編輯 `.env`：

```dotenv
GEMINI_API_KEY=你的_Gemini_API_Key
APP_URL=http://localhost:3000
```

啟動開發伺服器：

```bash
npm run dev
```

開啟 <http://localhost:3000>。`npm run dev` 會執行 `tsx server.ts`，Express 會在開發模式中掛載 Vite middleware。

### Bun

專案包含 `bun.lock`，也可以使用：

```bash
bun install
bun run dev
```

## 建置與啟動

```bash
npm run lint   # TypeScript 型別檢查
npm run build  # Vite 前端 + esbuild 後端
npm start      # 以 NODE_ENV=production 的方式啟動 dist/server.cjs
```

正式環境請設定 `NODE_ENV=production`，並在啟動前完成 `npm run build`。伺服器監聽 `0.0.0.0:3000`。

## 部署至 Google Cloud Run

本專案可部署至 Cloud Run。部署前請先安裝並設定 Google Cloud CLI、選定 GCP 專案、啟用 Cloud Run 與 Cloud Build API，並在 Secret Manager 建立名為 `gemini-api-key` 的 Secret。請將該 Secret 的讀取權限（`roles/secretmanager.secretAccessor`）授予 Cloud Run 執行身分，勿將 API Key 寫入映像檔、原始碼或公開指令。

```bash
gcloud run deploy audioscribe \
  --source . \
  --region asia-east1 \
  --port 3000 \
  --no-allow-unauthenticated \
  --set-secrets=GEMINI_API_KEY=gemini-api-key:latest
```

此部署設定只允許具 Cloud Run Invoker 權限的身分存取服務。Cloud Run 代理可用於本機瀏覽器測試：

```bash
gcloud run services proxy audioscribe --region asia-east1
```

代理啟動後，開啟 <http://localhost:8080>。目前應用程式沒有內建登入與使用者隔離；若要提供一般使用者直接存取，請先實作應用程式層的登入與授權，並處理下方列出的安全風險，不要改成允許未驗證的公開存取。

## 使用方式

1. 在首頁或「新增語音轉錄」頁面選擇上傳檔案、麥克風錄音、範例音訊或 Gemini Platform 專屬的 `gs://` GCS 路徑。
2. 視需要勾選「啟用人聲標註（區分多講者）」、調整「音訊切割單位長度（0.5 ～ 60 分鐘）」並填寫「自訂詞彙／專有名詞詞庫」以提高專有名詞與人名辨識率。
3. 選擇主語言、是否同步翻譯及是否產生摘要；若需切換平台或使用自訂金鑰，可在右上角 API 設定分開管理 Google AI Studio 與 Gemini Platform 金鑰並即時測試端點。
4. 轉錄完成後進入專案工作室，可切換至「AI 校對與字義修正」分頁，送交 **Gemini Helium** 檢查錯字與語意，逐條勾選套用或隨時還原至校對前版本。
5. 若需製作中文配音，切換至「AI 中文配音」分頁指派多講者聲線（或建立自訂複製聲音）並節流批次生成，調整時間軸混音後可下載 WAV，或點選「合入原影片並匯出 MP4」於瀏覽器無損封裝原畫質中文配音與繁中軟字幕影片。
6. 確認內容後，於「多元匯出中心」下載單一格式或一鍵打包 ZIP 套件。

## API 端點

所有端點由同一個 Express 伺服器提供，前端以相對路徑呼叫：

| 方法 | 路徑 | 用途 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康檢查 |
| `POST` | `/api/upload-chunk` | 8 MB 分片上傳長音訊至伺服器暫存組裝，供 Google AI Studio 轉交 Gemini Files API（`ai.files.upload()`） |
| `POST` | `/api/transcribe-job` | 非同步提交音訊轉錄任務（支援二進位直傳、AI Studio `uploadedFileId` Files API、Gemini Platform `gcsUri` 與 `enableDiarization` 勾選，立即回傳 `202 Accepted` 與 `jobId`） |
| `GET` | `/api/transcribe-job/:jobId` | 輪詢非同步轉錄任務的即時階段狀態與最終字幕／摘要結果 |
| `POST` | `/api/transcribe` | 同步轉錄音訊並產生字幕與摘要（向下相容；支援 `application/octet-stream` 原始二進位上傳與 JSON，支援 `x-custom-vocabulary` 詞庫標頭） |
| `POST` | `/api/reconcile-speakers` | 超過 15 分鐘開啟人聲標註時，以 `gemini-helium` 比對跨段對話語境統一全片講者編號 |
| `GET` | `/api/voices` | 列出可用的預設與已儲存 Gemini 聲線清單（內建豐富聲線備援目錄） |
| `POST` | `/api/voices/replicate` | 上傳自訂來源音檔與授權朗讀音檔建立複製聲音資產（支援 `store: true` 雲端保存與 `store: false` 免保存模式） |
| `DELETE` | `/api/voices/:voiceId` | 刪除已儲存於雲端的自訂聲音資產 |
| `POST` | `/api/dubbing-segment` | 單段試聽或單段微調重新配音（`gemini-3.8-flash-lite-tts` / `gemini-3.8-flash-tts`；支援 AI Studio `v1beta` 與 Gemini Platform `v1beta1`） |
| `POST` | `/api/dubbing-job` | 非同步提交多段落中文配音節流批次任務（立即回傳 `202 Accepted` 與 `jobId`） |
| `GET` | `/api/dubbing-job/:jobId` | 增量輪詢中文配音批次進度、429 冷卻倒數與已完成段落音檔（支援 `?since=N`） |
| `POST` | `/api/dubbing-job/:jobId/cancel` | 中途取消進行中的中文配音批次任務 |
| `POST` | `/api/proofread` | 以預設 `gemini-helium`（具自動降級機制）進行錯字、同音誤聽、專有名詞與字義修正並回傳結構化 Diff |
| `POST` | `/api/translate-job` | 非同步提交分批多語言字幕翻譯任務（每批 50 句／`flash-lite` 30 句，含 `anchor` 逐句防錯位校驗、詞庫提示與 503/429 節流冷卻重試，立即回傳 `202 Accepted` 與 `jobId`） |
| `GET` | `/api/translate-job/:jobId` | 輪詢非同步翻譯任務的即時批次進度與最終譯文字幕 |
| `POST` | `/api/translate-subtitles` | 同步分批翻譯字幕 segments（向下相容；預設 `gemini-helium` 並具 5 層自動降級與遞迴切半重試） |
| `POST` | `/api/summarize-job` | 非同步提交 AI 深度內容摘要與章節分析任務（立即回傳 `202 Accepted` 與 `jobId`，避免上游高負載降級時觸發反向代理逾時） |
| `GET` | `/api/summarize-job/:jobId` | 輪詢非同步摘要任務的即時模型切換進度與最終結構化摘要結果 |
| `POST` | `/api/summarize` | 同步重新產生或深度萃取摘要與章節（向下相容；預設 `gemini-helium` 並具 5 層自動降級至 `gemini-3.5-flash-lite`） |
| `POST` | `/api/sample-audio` | 產生或取得範例音訊 |
| `POST` | `/api/validate-key` | 驗證金鑰與目標端點連線健康度與延遲 |
| `GET` | `/ffmpeg-core/*` | 本地靜態供應 `@ffmpeg/core` 單執行緒 ESM WASM 核心，供瀏覽器端無損 MP4 封裝使用 |

自訂平台與金鑰設定透過 `x-gemini-api-key`、`x-ai-studio-key`、`x-agent-platform-key`、`x-platform-type`、`x-gcp-project-id`、`x-gcp-location` 與 `x-custom-vocabulary` headers 傳遞；所有對外連線均嚴格鎖定於官方 Google 端點。

## 金鑰與資料安全

- `.env` 不應提交至版本庫；請使用 `.env.example` 作為範本。
- 預設環境變數金鑰只在伺服器端讀取；使用者在設定視窗輸入的各平台自訂金鑰會儲存在瀏覽器 localStorage，請只在受信任的裝置使用。
- 音訊、逐字稿、詞庫與請求會送往所選 Google AI Studio 或 Gemini Platform 端點；請確認符合你的資料保護要求。
- 此專案沒有內建登入、使用者隔離或伺服器端資料庫；不要將服務公開給未驗證的使用者。
- **官方端點鎖定與伺服器金鑰保護**：所有後端 SDK 連線皆嚴格鎖定於 Google 官方端點（`generativelanguage.googleapis.com/v1beta` 與官方 `aiplatform.googleapis.com`，不接受外部覆寫自訂代理主機）。若請求未提供自訂 API Key，伺服器會改用環境變數 `GEMINI_API_KEY`，因此請勿讓不受信任的使用者直接呼叫已設定伺服器端金鑰的公開服務。
- 對外提供服務前，還需設置身份驗證、HTTPS、適當的來源存取控制與速率限制。

## 儲存與清除

專案與音訊快取預設留在目前瀏覽器的 `AudioScribeStudioDB` IndexedDB。若瀏覽器不支援 IndexedDB，專案摘要會退回 `audioscribe_projects` localStorage，最多保留 30 筆。清除瀏覽器網站資料會移除本機歷史專案、快取音訊與自訂設定；匯出 ZIP 可作為人工備份。

## 疑難排解

- **無法連線或 401/403**：確認選擇的平台（Google AI Studio 或 Gemini Platform）與對應金鑰是否具備權限，並於設定視窗點選「隨時測試端點」。
- **402 Payment Required（預付額度已用盡）**：代表目前使用的 Google AI Studio API Key 預付餘額不足；系統會立即中止單段與批次任務（不浪費時間重試），請前往 <https://aistudio.google.com/billing> 儲值，或於右上角切換其他具額度之金鑰。
- **413 Entity Too Large**：系統已改採原始二進位上傳與自適應 WAV 採樣率（單段 ≤ 14.4 MB）；若外部反向代理限制更嚴格，請將「音訊切割單位長度」調小（建議 3～5 分鐘）。
- **無法讀取音訊/影片**：改用瀏覽器原生支援的格式（例如 MP3、WAV、WebM），或先轉檔。
- **匯出 MP4 後播放器字幕顯示**：系統已自動修補 MP4 `tkhd` 尺寸與 `tx3g` 強制顯示旗標以完整相容 Apple QuickTime Player；若仍未見字幕，請於播放器選單確認「顯示方式 → 字幕 → 繁體中文」已開啟（亦推薦使用 IINA 或 VLC 獲得最佳字體排版）。
- **麥克風無法使用**：允許瀏覽器麥克風權限；除 localhost 外通常需要 HTTPS。
- **摘要、校對或翻譯遭遇配額限制或 503 高負載**：系統已內建 5 層自動降級（`gemini-helium` → `gemini-3.8-flash` → `gemini-3.7-flash` → `gemini-3.5-flash` → `gemini-3.5-flash-lite`）、末層退避重試與 429 12 秒冷卻輪替續傳，並透過非同步任務佇列避免反向代理逾時；若所有模型同時額滿，稍候 1 分鐘再點選重試即可。

## 更新日誌 (Changelog)

### 2026-12-30（最新）— 瀏覽器端無損 MP4 換音軌＋QuickTime 軟字幕匯出、升級 `gemini-helium` 與 Gemini Platform 更名
- **新增瀏覽器端無損 MP4 封裝與內嵌繁中軟字幕匯出（Cloud Run 零負擔）**：
  - 導入單執行緒 `@ffmpeg/ffmpeg`、`@ffmpeg/util` 與 `@ffmpeg/core` WASM，由後端 `/ffmpeg-core` 靜態路由本地供應（免外部 CDN、免 COOP/COEP Header、不佔 Cloud Run 記憶體與 `/tmp` 空間），並於 `vite.config.ts` 設定 `optimizeDeps.exclude` 確保 Web Worker 正常載入。
  - 新增 `src/utils/videoMuxer.ts`：支援 `-c:v copy` 原畫質無損複製視訊軌（遇到不相容容器編碼自動退回 H.264 相容轉封裝）、將時間軸配音 WAV 轉為 AAC 192k 預設聲道、可選保留原影片音軌作為第二雙語切換聲道，並支援內嵌繁體中文／中英雙語／原文 `mov_text`（TX3G）軟字幕軌。
  - **修復 Apple QuickTime Player 看不到 FFmpeg 軟字幕的問題**：實作 `patchMp4SubtitleTrackForQuickTime` 原位二進位 MP4 `moov` 修補器（零位元偏移、不破壞 `stco`/`co64`），將 FFmpeg 預設的 `0×0` 字幕 `tkhd` 尺寸與空的 `tx3g default-text-box` 修補為對應影片寬度與底部 16% 高度、透明背景、5% 高度可讀字體、`language=chi`、`handler_name=繁體中文` 與 `kDisplayAllSamplesForced`（`0x80000000`）自動顯示旗標，並同步在瀏覽器 `<video>` 預覽掛載即時 WebVTT 字幕。
  - 上傳影片（≤ 350 MB）自動快取至 IndexedDB（`video_${projectId}`）供配音工作室一鍵套用，既有專案亦可手動選取本機影片合體，刪除專案時自動連動清理影片快取。
- **預設模型切換為 `gemini-helium` 與全面更名「Gemini Platform」**：
  - 將全站預設 LLM（校對、摘要、翻譯、跨段講者統整與金鑰測試）由 `gemini-4-hydrogen` 全面切換至 `gemini-helium`，並將所有 Vertex AI／Agent Platform 介面與說明更名為 **Gemini Platform**（向下相容既有本機設定與標頭）。
  - 完善 Gemini Platform（`v1beta1`）TTS 呼叫與 `:generateContent`（`responseModalities: ['AUDIO']` ＋ 24kHz WAV 封裝）自動備援；修復 Gemini Platform 呼叫 `GET /api/voices` 誤觸上游 404 HTML 頁面的問題（直接供應內建 22 組精選預設聲線目錄，並對 `/api/voices/replicate` 提供明確指引）。
- **修正 HTTP 402 預付額度不足（`payment_required`）誤判為 429 重試與錯誤導引**：
  - 強化 `formatApiError`、`generateContentWithRetry`、`synthesizeSpeechParagraph` 與 `/api/dubbing-job`：優先辨識 HTTP 402 / `payment_required` / `prepayment credits` 錯誤，避免因錯誤訊息含 `higher rate limits` 字樣誤判成 429 反覆重試，立即中止單段與批次任務、淨化伺服器日誌，並於前端配音工作室顯示中文提示與 AI Studio 計費儲值連結。

### 2026-12-30 — 解除 15 分鐘上限、可選講者標註與跨段統整、AI 中文配音與自訂聲音複製工作室
- **使用者自主控制「啟用人聲標註」與跨段 AI 講者統整**：
  - 上傳介面新增「啟用人聲標註（區分多講者）」勾選核取方塊；若開啟且音檔超過 15 分鐘，系統會自動依靜音谷底切分為 ≤ 14 分鐘分段進行轉錄，再透過新增端點 `POST /api/reconcile-speakers`（`gemini-helium`）跨段比對語境自動統一全片講者編號。
- **全面解除 15 分鐘單段上限（雙平台大檔直傳架構）**：
  - **Google AI Studio**：新增 8 MB 分片上傳管線（`POST /api/upload-chunk`）與後端 **Gemini Files API** 整合（`ai.files.upload()` 最高 2 GB／8 小時），單次呼叫完成長音訊轉錄，並於 `finally` 立即刪除雲端與本機暫存檔。
  - **Gemini Platform**：保留原始壓縮音訊（MP3 / M4A / AAC / OGG / FLAC / WebM，≤ 14 MB 直傳不膨脹 WAV），超過門檻自動背景靜音切片；並新增 **Google Cloud Storage（`gs://...`）雲端音檔路徑**直連分頁，支援最高 8 小時直接轉錄。
- **全新「AI 中文配音」工作室（路線 A）與自訂聲音複製**：
  - 新增後端 Voices API（`GET /api/voices`、`POST /api/voices/replicate`、`DELETE /api/voices/:voiceId`）與非同步節流 TTS 配音管線（`POST /api/dubbing-segment`、`POST /api/dubbing-job`、`GET /api/dubbing-job/:jobId`、`POST /api/dubbing-job/:jobId/cancel`，支援 `gemini-3.8-flash-lite-tts` / `gemini-3.8-flash-tts`）。
  - 支援預設聲線瀏覽與一鍵試聽、上傳或麥克風錄製自訂聲音資產複製（含官方授權朗讀稿，支援雲端保存與免保存暫時金鑰模式）、多講者獨立聲線指派、依自然停頓合併為 15～35 秒段落並節流批次配音、單段修稿重配，以及瀏覽器 Web Audio `OfflineAudioContext` 時間軸混音（純中文 WAV／原聲降噪混音 WAV 0%～40% 可調與 1.0x～1.25x 防重疊加速），並整合至匯出中心與一鍵 ZIP 打包。

### 2026-12-16 — 升級 `gemini-transcribe-1` 為主轉錄與時間軸引擎（保留 `gemini-3.5-transcribe` + VAD 短窗備援）
- **導入 `gemini-transcribe-1` 原生逐字時間軸主引擎**：
  - 於後端 `POST /api/transcribe` 優先透過 Google AI Studio `v1beta` Interactions API（`ai.interactions.create`）呼叫 `gemini-transcribe-1`，配置 `verbatim` 模式、`timestamp_granularities: ['word']`、15 分鐘內自動啟用 `diarization_mode: 'speaker'`（遇到不支援自動退回不含說話者分離重試）與原生最高 1,000 筆 `custom_vocabulary` 詞庫（自動拆解 `誤聽詞 => 正確詞` 格式並套用確定性詞彙替換）。
  - 新增 `extractWordsFromInteraction` 與 `assembleSrtSegmentsFromWords`：直接解析 `word_info` 毫秒級 `start_offset` / `end_offset` 與 UTF-8 區段索引，依說話者切換、自然語音停頓、中英句尾標點與可讀字寬直接組裝零飄移 SRT 字幕，單段音訊僅需 1 次轉錄呼叫即可完成，徹底消除中段累積飄移並大幅減少 API 呼叫次數。
- **保留 `gemini-3.5-transcribe` + PCM16 VAD 短窗對齊管線為自動備援**：當主引擎遇到配額／暫時性異常、未回傳逐字時間戳或使用者切換至 Agent Platform 模式時，無縫切換至既有波形 VAD 短窗管線，並回傳 `engineUsed` 與 `nativeWordCount` 供前端進度與專案狀態記錄。
- **修復長音檔轉錄 HTTP 502 Bad Gateway 與暫時性 503 雜訊**：新增非同步轉錄任務佇列（`POST /api/transcribe-job` 立即回傳 `202 Accepted` ＋ `GET /api/transcribe-job/:jobId` 即時輪詢進度與結果），避免長時間佔用單一 HTTP 連線觸發反向代理逾時；同時於 `server.ts` 調整 Node HTTP `keepAliveTimeout`（65s）／`headersTimeout`（70s）消除 Cloud Run GFE 連線復用競態、為 `gemini-transcribe-1` 加入 120 秒逾時保護與 3 次抖動退避重試（將已妥善處理的重試紀錄調整為一般資訊日誌避免誤報錯誤），並修正中文字幕寬度計算避免單字誤斷句。
- **修復分段轉錄摘要誤輸出預設佔位文字與高負載逾時問題**：將分段與單段轉錄階段統一與 AI 摘要解耦（移除未生成摘要時的預設佔位文案），新增非同步摘要任務端點（`POST /api/summarize-job` ＋ `GET /api/summarize-job/:jobId`）即時回報模型切換進度並避免反向代理逾時；同時於智慧降級鏈末端加入超低延遲保底模型 **`gemini-3.5-flash-lite`**（搭配 `ThinkingLevel.MINIMAL`），即使主模型暫時遇到 503 高需求尖峰也能於數秒內穩定完成繁體中文深度摘要與章節分析。
- **重構長影片多語言字幕翻譯引擎（分批上下文翻譯＋`anchor` 1 對 1 防錯位校驗＋503/429 節流保底）**：將 `POST /api/translate-subtitles` 重構為每批 50 句（降級 `gemini-3.5-flash-lite` 自動縮減至 ≤ 30 句）的精簡行格式上下文連貫分批翻譯管線（循序節流發送避免 RPM 突波），於結構化輸出強制加入原文開頭錨點欄位 `anchor`、Prompt 明文禁止跨行合併並附跨行斷句範例、100% 筆數／ID 與錨點連續性檢驗（偵測到任何跨行合併或滑移錯位立即自動對半拆分重翻），搭配自訂詞庫注入、首批鎖定健康模型（Sticky Model）、末層 503 退避重試與 429 12 秒冷卻跨模型輪替援救，並新增非同步任務端點（`POST /api/translate-job` ＋ `GET /api/translate-job/:jobId`）於前端顯示即時批次進度條，同時徹底移除失敗時硬加上 `[語言名稱] 原文` 的假譯文佔位邏輯。
- **同步更新前端介面與文件**：更新平台狀態列、API 設定視窗、上傳頁標示、非同步轉錄／摘要／翻譯即時階段進度與單段／分段重試機制，並同步更新 `README.md`。

### 2026-12 — 重構波形語音偵測（VAD）短窗對齊引擎、安全性強化、自訂詞庫與 Gemini 4 Hydrogen 預設模型
- **重構核心音訊轉錄與人聲時間軸對齊架構**：
  - 於後端 `POST /api/transcribe` 導入樣本級精準 **PCM16 WAV 語音活動偵測（VAD）與短窗無損切割管線**（`detectVadAlignmentWindows` + `slicePcm16Wav`）：以 25ms RMS 動態底噪／雙門檻遲滯精準標定每段有效人聲，物理排除開頭、結尾與中段 ≥1.8 秒靜音停頓，將人聲打包為 ≤32 秒短窗，逐窗進行 `gemini-3.5-transcribe` 轉錄與 `gemini-4-hydrogen`（`ThinkingLevel.LOW`）多模態聽聲對齊，再以 `snapSegmentsToVadRegions` 貼合人聲波形邊界，從架構根源消除全片開頭與中段字幕飄移。
  - 升級瀏覽器端音訊前處理（`optimizeAudioFile` 與 `sliceAudioFile`）：統一轉為自適應採樣率 PCM16 WAV 以啟用後端 VAD，長音檔切割自動對齊 ±10 秒內的靜音谷底避免切斷詞彙；多分段長檔改於全片對齊完成後彙整所有段落生成完整摘要與章節。
  - 專案工作室標題列新增「重新辨識」快捷按鈕，既有本機專案免重新上傳即可一鍵改以最新波形短窗引擎重新對齊辨識。
- **安全性強化（鎖定官方連線端點）**：移除請求與介面可任意覆寫自訂代理端點（`x-custom-endpoint` / `customEndpoint`）的機制，所有後端 SDK 請求嚴格限制僅連線至 Google 官方端點（`generativelanguage.googleapis.com/v1beta` 與官方 `aiplatform.googleapis.com`），並新增 GCP 部署區域白名單與專案 ID 格式驗證，避免伺服器預設金鑰被導向非官方主機。
- **字幕校正後自動同步 AI 內容摘要**：套用 AI 錯字與字義修正時，預設會自動以修正後的時間軸字幕與自訂詞彙重新生成「AI 深度內容摘要」、關鍵要點、待辦清單與章節時間軸；一鍵還原也會同步復原校對前的摘要版本，並於「AI 深度內容摘要」分頁提供「依最新字幕重新同步摘要」按鈕。
- **新增轉譯前自訂詞彙功能**：在音訊上傳設定區加入「自訂詞彙／專有名詞詞庫」，支援多行／逗號分隔與 `誤聽詞 => 正確詞` 格式並自動記憶於 localStorage，轉錄時透過 `x-custom-vocabulary` 注入至語音轉錄提示詞。
- **新增轉譯後 AI 錯字與字義修正功能**：新增後端 `POST /api/proofread` 端點與前端「AI 校對與字義修正」分頁（支援每 50 句自動分批避免逾時），提供「錯別字與同音誤聽」、「錯字＋字義流暢優化」、「專有名詞詞庫嚴格對齊」三種模式、逐條差異對照、點擊時間戳播放核對、勾選套用與一鍵還原。
- **升級預設大語言模型至 `gemini-4-hydrogen`**：升級 `@google/genai` SDK 至最新版本，將校對、摘要、翻譯與轉錄備援預設模型升級為 `gemini-4-hydrogen`（搭配 `ThinkingLevel.LOW` 加速處理），配額滿或異常時自動依序降級至 `gemini-3.8-flash` → `gemini-3.7-flash` → `gemini-3.5-flash`。
- **更新 `README.md`**：補齊新功能說明、模型配置表、API 端點文件與版本更新日誌，便於 Git / GitHub 版本追蹤。

### 先前重要修訂
- **修復 413 Request Entity Too Large 錯誤**：改用 `application/octet-stream` 原始二進位上傳音訊片段（消除 Base64 +33% 膨脹），並依切割時長自動調整 WAV 採樣率（16kHz / 12kHz / 8kHz）與防止小檔壓縮音訊被膨脹，確保每段穩定低於 14.4 MB。
- **修復 Agent Platform 端點驗證誤報 401**：改以 `countTokens` / `generateContent` 探針驗證 API Key，避開 `models.get` 在 API Key 直連模式下回傳 401 的問題。
- **簡化 Agent Platform 設定（API Key 直連模式）**：支援僅輸入 API Key 直接連線，將選填 GCP Project ID、區域與自訂代理收合至進階選項。
- **新增自訂音訊切割分鐘數**：開放使用者在 0.5 ～ 15 分鐘之間自由設定或使用快速預設鍵調整分段單位。
- **Google AI Studio 嚴格鎖定 `v1beta` 端點與雙平台金鑰分離**：明確強制 Google AI Studio 使用 `https://generativelanguage.googleapis.com/v1beta` 與 `gemini-3.5-transcribe`，分開儲存兩平台金鑰並完全移除 API Key 前綴偵測（完整相容 `AQ...` 金鑰）。

## 授權

本儲存庫目前未提供明確的 LICENSE 檔案，因此目前沒有明確授權他人使用、修改或散布本專案。若希望採寬鬆的開源授權，建議優先考慮 **MIT License**（簡單且廣泛採用）；若也希望明確授予專利使用權，可考慮 **Apache License 2.0**。選定前請確認專案內程式碼、依賴與素材的權利狀態，並在加入對應的 `LICENSE` 檔案後再宣告授權。
