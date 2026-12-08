export type WhisperModelId =
  | 'tiny'
  | 'base'
  | 'small'
  | 'medium'
  | 'large-v3-turbo'
  | 'large-v3'

export const WHISPER_MODEL_IDS: readonly WhisperModelId[] = [
  'tiny',
  'base',
  'small',
  'medium',
  'large-v3-turbo',
  'large-v3'
] as const

export type DownloadSourceMode = 'official' | 'mirror'
export type WhisperEnginePreference = 'auto' | 'cpu'
export type RuntimeSection = 'whisper' | 'engine' | 'js' | 'ocr' | 'llm'

export interface WhisperModelCatalogItem {
  id: WhisperModelId
  label: string
  fileName: string
  sizeBytes: number
  sizeLabel: string
  ramRequirement: string
  vramRequirement: string
  recommended?: boolean
  description: string
  officialUrl: string
  mirrorUrl: string
  sha256: string
}

export interface WhisperModelStatus {
  id: WhisperModelId
  installed: boolean
  path: string | null
  source: 'configured' | 'dev-fallback' | null
  actualSizeBytes: number
  isDefault: boolean
  hasPartFile: boolean
  partBytes: number
}

export interface WhisperEngineStatus {
  platform: NodeJS.Platform
  arch: string
  preference: WhisperEnginePreference
  cpuAvailable: boolean
  cpuPath: string | null
  gpuMode: 'metal-builtin' | 'vulkan-managed' | 'vulkan-dev' | 'none'
  gpuAvailable: boolean
  gpuPath: string | null
  effectiveBackend: 'metal' | 'vulkan' | 'cpu' | 'missing'
  gpuDownloadSupported: boolean
  gpuArchiveConfigured: boolean
}

export interface JsRuntimeStatus {
  available: boolean
  activeKind: 'deno' | 'node' | null
  activeSource: 'managed' | 'system' | null
  activePath: string | null
  activeVersion: string | null
  managedDenoInstalled: boolean
  managedDenoPath: string | null
  systemDenoAvailable: boolean
  systemNodeAvailable: boolean
  ytDlpArgs: string[]
}

export interface OcrEnvStatus {
  available: boolean
  configuredPythonPath: string
  activePythonPath: string | null
  activePythonSource: 'custom' | 'managed-venv' | 'system' | null
  pythonVersion: string | null
  rapidOcrInstalled: boolean
  rapidOcrModule: string | null
  activeProvider: 'DmlExecutionProvider' | 'CoreMLExecutionProvider' | 'CPUExecutionProvider' | null
  providers: string[]
  managedVenvExists: boolean
  managedVenvPython: string
  installCommand: string
  error?: string
}

export interface RuntimeConfigState {
  downloadSource: DownloadSourceMode
  whisperModelDir: string
  defaultModelDir: string
  isCustomModelDir: boolean
  defaultWhisperModel: WhisperModelId
  whisperEnginePreference: WhisperEnginePreference
  ocrPythonPath: string
}

export interface RuntimeDownloadProgress {
  taskId: string
  kind: 'whisper-model' | 'whisper-engine' | 'js-runtime'
  targetId: string
  phase: 'downloading' | 'verifying' | 'extracting' | 'done' | 'error' | 'canceled'
  percent: number
  downloadedBytes: number
  totalBytes: number
  speedBytesPerSec: number
  etaSec: number | null
  source: DownloadSourceMode
  message: string
  error?: string
}

export interface RuntimeCenterSnapshot {
  config: RuntimeConfigState
  catalog: WhisperModelCatalogItem[]
  models: WhisperModelStatus[]
  engine: WhisperEngineStatus
  jsRuntime: JsRuntimeStatus
  ocr: OcrEnvStatus
  activeDownloads: Record<string, RuntimeDownloadProgress>
}

export interface OcrInstallEvent {
  status: 'running' | 'done' | 'error' | 'canceled'
  line?: string
  percent?: number
  message?: string
}
