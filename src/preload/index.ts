import { contextBridge, ipcRenderer } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'
import type { NetworkConfig } from '../shared/app-meta'
import type { DownloadOutputFormat } from '../shared/playlist-types'
import type { UiLocale } from '../shared/i18n-types'
import type {
  UpdateDownloadOptions,
  UpdateInstallOptions,
  UpdateStatus
} from '../shared/updater-types'
import type {
  DownloadSourceMode,
  OcrInstallEvent,
  RuntimeDownloadProgress,
  WhisperEnginePreference,
  WhisperModelId
} from '../shared/runtime-types'

interface SubtitleOptions {
  mode: 'none' | 'subtitle-only' | 'with-media'
  languages: string[]
  format: 'srt' | 'vtt'
  includeAuto: boolean
  includeManual: boolean
}

// 自定义 API
const api = {
  platform: process.platform,
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),
  getUiLocale: () => ipcRenderer.invoke('get-ui-locale'),
  setUiLocale: (locale: UiLocale) => ipcRenderer.invoke('set-ui-locale', locale),
  getSavedPath: () => ipcRenderer.invoke('get-saved-path'),
  getCookie: () => ipcRenderer.invoke('get-cookie'),
  setCookie: (val: string) => ipcRenderer.invoke('set-cookie', val),
  getNetworkConfig: () => ipcRenderer.invoke('get-network-config'),
  saveNetworkConfig: (patch: Partial<NetworkConfig>) =>
    ipcRenderer.invoke('save-network-config', patch),
  selectFolder: () => ipcRenderer.invoke('select-folder'),
  selectDownloadFolderOnce: (defaultPath?: string) =>
    ipcRenderer.invoke('select-download-folder-once', defaultPath),
  selectAnalysisFolder: () => ipcRenderer.invoke('select-analysis-folder'),
  showItemInFolder: (filePath: string) => ipcRenderer.invoke('show-item-in-folder', filePath),
  getFileSize: (filePath: string) => ipcRenderer.invoke('get-file-size', filePath),
  openLoginWindow: () => ipcRenderer.invoke('open-login-window'),
  analyzeUrl: (args: { url: string; sessData: string }) => ipcRenderer.invoke('analyze-url', args),
  analyzePlaylist: (args: { url: string; sessData: string }) =>
    ipcRenderer.invoke('analyze-playlist', args),

  // 🔎 通用 HLS 嗅探兜底（yt-dlp 无 extractor 的站点）
  analyzeUrlHls: (args: { url: string; proxy?: string }) =>
    ipcRenderer.invoke('analyze-url-hls', args),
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
  }) => ipcRenderer.send('start-download-hls', args),
  cancelDownloadHls: (id: string) => ipcRenderer.invoke('cancel-download-hls', id),

  parseSubtitleFile: (filePath: string) => ipcRenderer.invoke('parse-subtitle-file', filePath),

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
  ) => {
    ipcRenderer.send('start-download', {
      url,
      formatId,
      savePath,
      isAudioOnly,
      sessData,
      id,
      subtitleOptions,
      customTitle,
      outputFormat
    })
  },

  cancelDownload: (id: string) => ipcRenderer.invoke('cancel-download', id),

  // ✅ 删除：旧接口（兼容）
  deleteLocalFile: (filePath: string, title: string, ext: string) =>
    ipcRenderer.invoke('delete-local-file', filePath, title, ext),

  // ✅ 删除：新接口（按真实路径数组删）
  deleteLocalFiles: (paths: string[]) => ipcRenderer.invoke('delete-local-files', paths),

  // 🔥 监听器透传
  onProgress: (callback: (data: any) => void) => {
    ipcRenderer.removeAllListeners('download-progress')
    ipcRenderer.on('download-progress', (_event, data) => callback(data))
  },
  onComplete: (callback: (data: any) => void) => {
    ipcRenderer.removeAllListeners('download-complete')
    ipcRenderer.on('download-complete', (_event, data) => callback(data))
  },
  onError: (callback: (data: any) => void) => {
    ipcRenderer.removeAllListeners('download-error')
    ipcRenderer.on('download-error', (_event, data) => callback(data))
  },

  // ✅ 新增：真实文件路径回传
  onFile: (callback: (data: { id: string; path: string }) => void) => {
    ipcRenderer.removeAllListeners('download-file')
    ipcRenderer.on('download-file', (_event, data) => callback(data))
  },

  // ✅ 新增：取消确认（并带 removed 数量）
  onCanceled: (callback: (data: { id: string; removed: number }) => void) => {
    ipcRenderer.removeAllListeners('download-canceled')
    ipcRenderer.on('download-canceled', (_event, data) => callback(data))
  },

  removeListeners: () => {
    ipcRenderer.removeAllListeners('download-progress')
    ipcRenderer.removeAllListeners('download-complete')
    ipcRenderer.removeAllListeners('download-error')
    ipcRenderer.removeAllListeners('download-file')
    ipcRenderer.removeAllListeners('download-canceled')
  },

  // 保留：如果你之前有用到（目前主进程没有 delete-file handler）
  deleteFile: (path: string) => ipcRenderer.invoke('delete-file', path),
  getTasks: () => ipcRenderer.invoke('get-tasks'),
  setTasks: (tasks) => ipcRenderer.invoke('set-tasks', tasks),

  // ===== 视频分析 API (新增) =====
  startAnalysis: (request) => ipcRenderer.invoke('start-analysis', request),
  listExistingTranscripts: (folderPath: string) => ipcRenderer.invoke('list-existing-transcripts', folderPath),
  listAnalysisHistory: (savePath: string) => ipcRenderer.invoke('list-analysis-history', savePath),
  loadAnalysisHistoryItem: (folderPath: string) => ipcRenderer.invoke('load-analysis-history-item', folderPath),
  deleteAnalysisHistoryItem: (folderPath: string) => ipcRenderer.invoke('delete-analysis-history-item', folderPath),
  analyzeExistingFolder: (request: any) => ipcRenderer.invoke('analyze-existing-folder', request),
  cancelAnalysis: (id: string) => ipcRenderer.invoke('cancel-analysis', id),
  readAnalysisFile: (filePath: string) => ipcRenderer.invoke('read-analysis-file', filePath),
  checkAnalysisDeps: (model?: WhisperModelId) => ipcRenderer.invoke('check-analysis-deps', model),
  askQuestion: (analysisId: string, question: string, options?: any) =>
    ipcRenderer.invoke('ask-question', { analysisId, question, ...(options || {}) }),
  getLlmProvidersConfig: () => ipcRenderer.invoke('get-llm-providers-config'),
  saveLlmProviderConfig: (patch: any) => ipcRenderer.invoke('save-llm-provider-config', patch),
  scanLocalLlmModels: (customBaseUrl?: string) =>
    ipcRenderer.invoke('scan-local-llm-models', customBaseUrl),
  testLlmProvider: (opts: any) => ipcRenderer.invoke('test-llm-provider', opts),

  // ===== 组件与模型管理中心 (Runtime & Model Center) =====
  runtimeGetSnapshot: () => ipcRenderer.invoke('runtime-get-snapshot'),
  runtimeUpdateConfig: (patch: {
    downloadSource?: DownloadSourceMode
    whisperModelDir?: string
    defaultWhisperModel?: WhisperModelId
    whisperEnginePreference?: WhisperEnginePreference
    ocrPythonPath?: string
  }) => ipcRenderer.invoke('runtime-update-config', patch),
  runtimeSelectModelDir: () => ipcRenderer.invoke('runtime-select-model-dir'),
  runtimeDownloadModel: (modelId: WhisperModelId) =>
    ipcRenderer.invoke('runtime-download-model', modelId),
  runtimeCancelDownload: (taskId: string) =>
    ipcRenderer.invoke('runtime-cancel-download', taskId),
  runtimeImportModel: (args?: { filePath?: string; targetModelId?: WhisperModelId }) =>
    ipcRenderer.invoke('runtime-import-model', args),
  runtimeDeleteModel: (modelId: WhisperModelId) =>
    ipcRenderer.invoke('runtime-delete-model', modelId),
  runtimeDownloadVulkanEngine: () => ipcRenderer.invoke('runtime-download-vulkan-engine'),
  runtimeImportVulkanEngine: (mode?: 'zip' | 'dir') =>
    ipcRenderer.invoke('runtime-import-vulkan-engine', mode),
  runtimeRemoveVulkanEngine: () => ipcRenderer.invoke('runtime-remove-vulkan-engine'),
  runtimeInstallJsRuntime: () => ipcRenderer.invoke('runtime-install-js-runtime'),
  runtimeRemoveJsRuntime: () => ipcRenderer.invoke('runtime-remove-js-runtime'),
  runtimeInspectOcr: () => ipcRenderer.invoke('runtime-inspect-ocr'),
  runtimeSelectOcrPython: (manualPath?: string) =>
    ipcRenderer.invoke('runtime-select-ocr-python', manualPath),
  runtimeInstallOcrVenv: (options?: { basePython?: string; useMirror?: boolean }) =>
    ipcRenderer.invoke('runtime-install-ocr-venv', options),
  runtimeCancelOcrInstall: () => ipcRenderer.invoke('runtime-cancel-ocr-install'),
  onRuntimeDownloadProgress: (callback: (data: RuntimeDownloadProgress) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: RuntimeDownloadProgress) =>
      callback(data)
    ipcRenderer.on('runtime-download-progress', handler)
    return () => {
      ipcRenderer.removeListener('runtime-download-progress', handler)
    }
  },
  onRuntimeOcrInstallLog: (callback: (data: OcrInstallEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: OcrInstallEvent) => callback(data)
    ipcRenderer.on('runtime-ocr-install-log', handler)
    return () => {
      ipcRenderer.removeListener('runtime-ocr-install-log', handler)
    }
  },

  updateYtdlp: () => ipcRenderer.invoke('update-ytdlp'),
  restartApp: () => ipcRenderer.invoke('restart-app'),

  // ===== 双端应用自动更新 (AppUpdaterService) =====
  updaterGetStatus: () => ipcRenderer.invoke('updater-get-status') as Promise<UpdateStatus>,
  updaterCheck: () => ipcRenderer.invoke('updater-check') as Promise<UpdateStatus>,
  updaterDownload: (options?: UpdateDownloadOptions) =>
    ipcRenderer.invoke('updater-download', options) as Promise<UpdateStatus>,
  updaterCancel: () => ipcRenderer.invoke('updater-cancel') as Promise<UpdateStatus>,
  updaterInstall: (options?: UpdateInstallOptions) =>
    ipcRenderer.invoke('updater-install', options) as Promise<boolean>,
  updaterGetLogs: () => ipcRenderer.invoke('updater-get-logs') as Promise<string[]>,
  updaterOpenReleases: (url?: string) => ipcRenderer.invoke('updater-open-releases', url),
  onUpdaterStatus: (callback: (status: UpdateStatus) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: UpdateStatus) => callback(status)
    ipcRenderer.on('updater-status', handler)
    return () => {
      ipcRenderer.removeListener('updater-status', handler)
    }
  },

  // 自定义无边框窗口控制
  windowMinimize: () => ipcRenderer.invoke('window-minimize'),
  windowToggleMaximize: () => ipcRenderer.invoke('window-toggle-maximize'),
  windowClose: () => ipcRenderer.invoke('window-close'),
  windowIsMaximized: () => ipcRenderer.invoke('window-is-maximized'),
  onWindowMaximizedChange: (callback: (isMaximized: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, isMaximized: boolean) =>
      callback(isMaximized)
    ipcRenderer.on('window-maximized-changed', handler)
    return () => {
      ipcRenderer.removeListener('window-maximized-changed', handler)
    }
  },

  onYtdlpUpdateProgress: (callback: (data: { text: string }) => void) => {
    ipcRenderer.removeAllListeners('ytdlp-update-progress')
    ipcRenderer.on('ytdlp-update-progress', (_event, data) => callback(data))
  },

  onAnalysisProgress: (callback: (data: any) => void) => {
    ipcRenderer.removeAllListeners('analysis-progress')
    ipcRenderer.on('analysis-progress', (_event, data) => callback(data))
  },
  onAnalysisComplete: (callback: (data: any) => void) => {
    ipcRenderer.removeAllListeners('analysis-complete')
    ipcRenderer.on('analysis-complete', (_event, data) => callback(data))
  },
  onAnalysisError: (callback: (data: any) => void) => {
    ipcRenderer.removeAllListeners('analysis-error')
    ipcRenderer.on('analysis-error', (_event, data) => callback(data))
  },

  // 如果你还要用 electron-toolkit 的 api，也可以暴露
  electronAPI
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-expect-error fallback when contextIsolation is disabled
  window.electron = api
}
