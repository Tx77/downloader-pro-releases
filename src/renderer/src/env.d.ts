/// <reference types="vite/client" />
import { ElectronAPI } from '@electron-toolkit/preload'
import type { NetworkConfig } from '../../shared/app-meta'
import type { DownloadOutputFormat, PlaylistData } from '../../shared/playlist-types'
import type {
  AnalysisOutputLanguage,
  TranslationTargetLanguage,
  UiLocale
} from '../../shared/i18n-types'
import type {
  UpdateDownloadOptions,
  UpdateInstallOptions,
  UpdateStatus
} from '../../shared/updater-types'
import type {
  DownloadSourceMode,
  JsRuntimeStatus,
  OcrEnvStatus,
  OcrInstallEvent,
  RuntimeCenterSnapshot,
  RuntimeConfigState,
  RuntimeDownloadProgress,
  WhisperEnginePreference,
  WhisperEngineStatus,
  WhisperModelId
} from '../../shared/runtime-types'

declare global {
  const __APP_VERSION__: string
  const __APP_NAME__: string
}

interface SubtitleOptions {
  mode: 'none' | 'subtitle-only' | 'with-media'
  languages: string[]
  format: 'srt' | 'vtt'
  includeAuto: boolean
  includeManual: boolean
}

interface SubtitleSegment {
  id: string
  index: number
  startTime: number
  endTime: number
  text: string
  speaker?: string
  speakerSource?: 'detected' | 'manual' | 'ai' | 'unknown'
}

type LLMProvider =
  | 'deepseek'
  | 'openrouter'
  | 'openai'
  | 'gemini'
  | 'claude'
  | 'glm'
  | 'qwen'
  | 'local'
  | 'custom'
  | 'codex-cli'

interface ProviderPublicEntry {
  id: LLMProvider
  label: string
  hasKey: boolean
  keyPreview: string
  fromEnv: boolean
  sessionOnly: boolean
  keyLocked: boolean
  legacyPlaintextBlocked: boolean
  baseUrl: string
  defaultBaseUrl: string
  model: string
  defaultModel: string
  models: string[]
  requiresKey: boolean
}

interface ProvidersPublicConfig {
  activeProvider: LLMProvider
  isPackaged: boolean
  codexCliAvailable: boolean
  keychainBlocked: boolean
  keychainError: string | null
  saveWarning?: string
  providers: Record<LLMProvider, ProviderPublicEntry>
}

interface ProviderUpdatePatch {
  activeProvider?: LLMProvider
  providerId?: LLMProvider
  apiKey?: string
  clearApiKey?: boolean
  baseUrl?: string
  model?: string
}

interface LocalScannedModel {
  id: string
  label: string
  source: string
  baseUrl: string
}
type ContentAnalysisType = 'summary' | 'key-points' | 'mind-map'
type AnalysisPreset = 'auto' | 'news' | 'knowledge' | 'opinion' | 'interview' | 'tutorial' | 'generic'

interface SummaryResult {
  text: string
  style: 'concise' | 'detailed'
}

interface KeyPoint {
  title: string
  description: string
  timestamp: number
  importance: 1 | 2 | 3 | 4 | 5
}

interface MindMapNode {
  topic: string
  children: MindMapNode[]
}

interface QAResponse {
  answer: string
  references: Array<{ startTime: number; endTime: number; text: string }>
}

interface AnalysisHistoryItem {
  folderPath: string
  folderName: string
  title: string
  url: string
  analyzedAt: string
  subtitleSource: 'external' | 'asr' | 'ocr' | 'none'
  llmProvider?: string
  llmModel?: string
  hasArticle: boolean
  hasBilingual: boolean
  keyPointsCount: number
  sizeBytes: number
  metrics?: AnalysisRunMetrics
}

interface ExistingTranscriptCandidate {
  path: string
  name: string
  kind: 'transcript' | 'readme'
  recommended: boolean
}

interface StageTimingItem {
  code: 'FETCH' | 'AUDIO' | 'ASR' | 'TRANSLATE' | 'LLM'
  label: string
  durationMs: number
  skipped?: boolean
}

interface AnalysisRunMetrics {
  totalDurationMs: number
  stages: StageTimingItem[]
  llmUsage: {
    calls: number
    inputTokens: number
    outputTokens: number
    cacheHitTokens: number
    totalTokens: number
    estimatedCost: number
    currency: 'CNY' | 'USD' | 'FREE'
  }
}

interface AnalysisResultPayload {
  id: string
  title: string
  url: string
  subtitleSource: 'external' | 'asr' | 'ocr' | 'none'
  transcript: {
    fullText: string
    segments: { start: number; end: number; text: string }[]
    language: string
    processingTime: number
    paragraphs?: { startMs: number; endMs: number; text: string }[]
    translation?: {
      targetLanguage: string
      paragraphs: string[]
      processingTimeMs: number
      error?: string
    }
  }
  outputFiles: { txt: string; json: string; readme?: string; analysisMd?: string; promptMd?: string }
  savePath: string
  summary?: SummaryResult
  keyPoints?: KeyPoint[]
  mindMap?: MindMapNode
  llmProvider?: LLMProvider
  llmModel?: string
  analysisPreset?: AnalysisPreset
  classification?: {
    type: string
    confidence: number
    reason: string
    secondaryTypes?: string[]
    recommendedPreset: string
  }
  metrics?: AnalysisRunMetrics
  error?: string
}

declare global {
  interface Window {
    electron: {
      ipcRenderer: ElectronAPI['ipcRenderer']

      // 基础操作
      platform: NodeJS.Platform
      getAppInfo: () => Promise<{
        version: string
        name: string
        platform: NodeJS.Platform
        arch: string
        repoUrl: string
        releasesUrl: string
        systemLocale: UiLocale
        uiLocale: UiLocale
      }>
      getUiLocale: () => Promise<UiLocale>
      setUiLocale: (locale: UiLocale) => Promise<UiLocale>
      getSavedPath: () => Promise<string>
      getCookie: () => Promise<string>
      setCookie: (
        val: string
      ) => Promise<{ ok: boolean; sessionOnly?: boolean; warning?: string } | void>
      getNetworkConfig: () => Promise<NetworkConfig>
      saveNetworkConfig: (patch: Partial<NetworkConfig>) => Promise<{
        ok: boolean
        config: NetworkConfig
        error?: string
      }>
      selectFolder: () => Promise<string | null>
      selectDownloadFolderOnce: (defaultPath?: string) => Promise<string | null>
      selectAnalysisFolder: () => Promise<string | null>
      showItemInFolder: (filePath: string) => Promise<boolean>
      getFileSize: (filePath: string) => Promise<number>
      openLoginWindow: () => Promise<string | null>

      // 解析
      analyzeUrl: (args: { url: string; sessData: string }) => Promise<any>
      analyzePlaylist: (args: { url: string; sessData: string }) => Promise<PlaylistData>
      parseSubtitleFile: (filePath: string) => Promise<SubtitleSegment[]>

      // 🔎 通用 HLS 嗅探兜底
      analyzeUrlHls: (args: { url: string; proxy?: string }) => Promise<{
        pageTitle: string
        pageUrl: string
        referer: string
        thumbnail: string
        candidates: number
        userAgent?: string
        cookie?: string
        videos: Array<{
          id: string
          title: string
          url: string
          durationSec: number
          durationText: string
          resolution: string | null
          codec: string
          isH265: boolean
          sizeText: string
          variantCount: number
          fromConfig: boolean
          incomplete: boolean
        }>
      }>
      startDownloadHls: (args: {
        id: string
        m3u8Url: string
        referer: string
        savePath: string
        title: string
        isAudioOnly?: boolean
        expectedDurationSec?: number
        userAgent?: string
        cookie?: string
      }) => void
      cancelDownloadHls: (id: string) => Promise<boolean>

      // 下载
      startDownload: (
        url: string,
        formatId: string | null,
        savePath: string,
        isAudioOnly: boolean,
        sessData: string,
        id: string,
        subtitleOptions?: SubtitleOptions,
        customTitle?: string,
        outputFormat?: DownloadOutputFormat
      ) => void

      cancelDownload: (id: string) => Promise<boolean>

      onProgress: (
        callback: (data: {
          id: string
          log: string
          percent: number
          totalSize: string
          downloadedSize?: string
          speed?: string
          speedMb?: number
        }) => void
      ) => void
      onComplete: (callback: (data: { id: string; code: number; error?: string }) => void) => void
      onError: (callback: (data: { id: string; error: string }) => void) => void

      // ✅ 新增：真实文件路径 & 取消确认
      onFile: (callback: (data: { id: string; path: string }) => void) => void
      onCanceled: (callback: (data: { id: string; removed: number }) => void) => void

      // 删除（旧+新）
      deleteLocalFile: (filePath: string, title: string, ext: string) => Promise<boolean>
      deleteLocalFiles: (paths: string[]) => Promise<boolean>

      // 清理监听器
      removeListeners: () => void

      // 兼容保留（如果你旧代码还在用）
      deleteFile: (path: string) => Promise<boolean>
      getTasks: () => Promise<any[]>
      setTasks: (tasks: any[]) => Promise<boolean>

      // ===== 视频分析 API (新增) =====
      startAnalysis: (request: {
        id: string
        url: string
        savePath: string
        sessData?: string
        strategy?: 'subtitle-first' | 'asr-only' | 'ocr'
        model?: WhisperModelId
        language?: string
        llmProvider?: LLMProvider
        llmModel?: string
        llmApiKey?: string
        llmApiBase?: string
        analysisTypes?: ContentAnalysisType[]
        analysisPreset?: AnalysisPreset
        outputLanguage?: AnalysisOutputLanguage
        translationTarget?: TranslationTargetLanguage
      }) => Promise<AnalysisResultPayload>

      listExistingTranscripts: (folderPath: string) => Promise<ExistingTranscriptCandidate[]>
      listAnalysisHistory: (savePath: string) => Promise<{
        articleRoot: string
        totalBytes: number
        items: AnalysisHistoryItem[]
      }>
      loadAnalysisHistoryItem: (folderPath: string) => Promise<{
        result: AnalysisResultPayload
        articleContent: string
      }>
      deleteAnalysisHistoryItem: (folderPath: string) => Promise<boolean>
      analyzeExistingFolder: (request: {
        id: string
        folderPath: string
        transcriptPath?: string
        llmProvider?: LLMProvider
        llmModel?: string
        llmApiKey?: string
        llmApiBase?: string
        analysisTypes?: ContentAnalysisType[]
        language?: string
        analysisPreset?: AnalysisPreset
        outputLanguage?: AnalysisOutputLanguage
        translationTarget?: TranslationTargetLanguage
      }) => Promise<AnalysisResultPayload>

      cancelAnalysis: (id: string) => Promise<boolean>
      readAnalysisFile: (filePath: string) => Promise<string>
      getLlmProvidersConfig: () => Promise<ProvidersPublicConfig>
      saveLlmProviderConfig: (patch: ProviderUpdatePatch) => Promise<ProvidersPublicConfig>
      scanLocalLlmModels: (customBaseUrl?: string) => Promise<{
        models: LocalScannedModel[]
        scannedSources: string[]
      }>
      testLlmProvider: (opts: {
        provider: LLMProvider
        model?: string
        apiKey?: string
        apiBase?: string
      }) => Promise<{ ok: boolean; latencyMs: number; message: string }>
      askQuestion: (
        analysisId: string,
        question: string,
        options?: {
          llmProvider?: LLMProvider
          llmModel?: string
          llmApiKey?: string
          llmApiBase?: string
        }
      ) => Promise<QAResponse>

      checkAnalysisDeps: (model?: WhisperModelId) => Promise<{
        whisperAvailable: boolean
        modelAvailable: boolean
        modelPath: string
        model: WhisperModelId
        effectiveBackend: WhisperEngineStatus['effectiveBackend']
        recommendedModel: WhisperModelId
      }>

      // ===== 组件与模型管理中心 =====
      runtimeGetSnapshot: () => Promise<RuntimeCenterSnapshot>
      runtimeUpdateConfig: (patch: {
        downloadSource?: DownloadSourceMode
        whisperModelDir?: string
        defaultWhisperModel?: WhisperModelId
        whisperEnginePreference?: WhisperEnginePreference
        ocrPythonPath?: string
      }) => Promise<RuntimeConfigState>
      runtimeSelectModelDir: () => Promise<RuntimeConfigState | null>
      runtimeDownloadModel: (
        modelId: WhisperModelId
      ) => Promise<{ path: string; sha256: string; bytes: number }>
      runtimeCancelDownload: (taskId: string) => Promise<boolean>
      runtimeImportModel: (args?: {
        filePath?: string
        targetModelId?: WhisperModelId
      }) => Promise<{ modelId: WhisperModelId; path: string; bytes: number } | null>
      runtimeDeleteModel: (modelId: WhisperModelId) => Promise<boolean>
      runtimeDownloadVulkanEngine: () => Promise<WhisperEngineStatus>
      runtimeImportVulkanEngine: (mode?: 'zip' | 'dir') => Promise<WhisperEngineStatus | null>
      runtimeRemoveVulkanEngine: () => Promise<WhisperEngineStatus>
      runtimeInstallJsRuntime: () => Promise<JsRuntimeStatus>
      runtimeRemoveJsRuntime: () => Promise<JsRuntimeStatus>
      runtimeInspectOcr: () => Promise<OcrEnvStatus>
      runtimeSelectOcrPython: (manualPath?: string) => Promise<OcrEnvStatus | null>
      runtimeInstallOcrVenv: (options?: {
        basePython?: string
        useMirror?: boolean
      }) => Promise<OcrEnvStatus>
      runtimeCancelOcrInstall: () => Promise<boolean>
      onRuntimeDownloadProgress: (callback: (data: RuntimeDownloadProgress) => void) => () => void
      onRuntimeOcrInstallLog: (callback: (data: OcrInstallEvent) => void) => () => void

      onAnalysisProgress: (callback: (data: {
        id: string
        stage: string
        percent: number
        overallPercent: number
        message: string
        elapsed: number
      }) => void) => void

      onAnalysisComplete: (callback: (data: any) => void) => void
      onAnalysisError: (callback: (data: { id: string; error: string }) => void) => void

      // yt-dlp 更新
      updateYtdlp: () => Promise<{ success: boolean; version?: string; message: string }>
      restartApp: () => Promise<boolean | void>
      onYtdlpUpdateProgress: (callback: (data: { text: string }) => void) => void

      // 应用自动更新
      updaterGetStatus: () => Promise<UpdateStatus>
      updaterCheck: () => Promise<UpdateStatus>
      updaterDownload: (options?: UpdateDownloadOptions) => Promise<UpdateStatus>
      updaterCancel: () => Promise<UpdateStatus>
      updaterInstall: (options?: UpdateInstallOptions) => Promise<boolean>
      updaterGetLogs: () => Promise<string[]>
      updaterOpenReleases: (url?: string) => Promise<boolean>
      onUpdaterStatus: (callback: (status: UpdateStatus) => void) => () => void

      // 无边框窗口控制
      windowMinimize: () => Promise<void>
      windowToggleMaximize: () => Promise<boolean>
      windowClose: () => Promise<void>
      windowIsMaximized: () => Promise<boolean>
      onWindowMaximizedChange: (callback: (isMaximized: boolean) => void) => () => void
    }
  }
}
