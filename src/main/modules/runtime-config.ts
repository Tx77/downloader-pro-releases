import { app } from 'electron'
import { existsSync, readFileSync } from 'fs'
import { join, resolve } from 'path'
import {
  WHISPER_MODEL_IDS,
  type DownloadSourceMode,
  type RuntimeConfigState,
  type WhisperEnginePreference,
  type WhisperModelId
} from '../../shared/runtime-types'
import { atomicWriteFileSecureSync } from './secure-fs'

interface StoredRuntimeConfig {
  schemaVersion: 1
  downloadSource: DownloadSourceMode
  whisperModelDir: string
  defaultWhisperModel: WhisperModelId
  whisperEnginePreference: WhisperEnginePreference
  ocrPythonPath: string
}

let cachedConfig: StoredRuntimeConfig | null = null

export function getDefaultWhisperModelDir(): string {
  return join(app.getPath('userData'), 'whisper-models')
}

export function getDevWhisperModelDir(): string {
  return join(app.getAppPath(), 'resources', 'bin', 'models')
}

function getConfigPath(): string {
  return join(app.getPath('userData'), 'runtime-config.json')
}

function pickInitialDefaultModel(): WhisperModelId {
  if (!app.isPackaged) {
    const devDir = getDevWhisperModelDir()
    if (
      !existsSync(join(devDir, 'ggml-large-v3-turbo.bin')) &&
      existsSync(join(devDir, 'ggml-large-v3.bin'))
    ) {
      return 'large-v3'
    }
    if (
      !existsSync(join(devDir, 'ggml-large-v3-turbo.bin')) &&
      existsSync(join(devDir, 'ggml-medium.bin'))
    ) {
      return 'medium'
    }
  }
  return 'large-v3-turbo'
}

function normalizeModelId(raw: unknown, fallback: WhisperModelId): WhisperModelId {
  return WHISPER_MODEL_IDS.includes(raw as WhisperModelId) ? (raw as WhisperModelId) : fallback
}

function loadStoredConfig(): StoredRuntimeConfig {
  if (cachedConfig) return { ...cachedConfig }

  const fallbackModel = pickInitialDefaultModel()
  const defaults: StoredRuntimeConfig = {
    schemaVersion: 1,
    downloadSource: 'official',
    whisperModelDir: '',
    defaultWhisperModel: fallbackModel,
    whisperEnginePreference: 'auto',
    ocrPythonPath: ''
  }

  const filePath = getConfigPath()
  if (!existsSync(filePath)) {
    cachedConfig = defaults
    return { ...cachedConfig }
  }

  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw) as Partial<StoredRuntimeConfig>
    cachedConfig = {
      schemaVersion: 1,
      downloadSource: parsed.downloadSource === 'mirror' ? 'mirror' : 'official',
      whisperModelDir: typeof parsed.whisperModelDir === 'string' ? parsed.whisperModelDir.trim() : '',
      defaultWhisperModel: normalizeModelId(parsed.defaultWhisperModel, fallbackModel),
      whisperEnginePreference: parsed.whisperEnginePreference === 'cpu' ? 'cpu' : 'auto',
      ocrPythonPath: typeof parsed.ocrPythonPath === 'string' ? parsed.ocrPythonPath.trim() : ''
    }
    return { ...cachedConfig }
  } catch {
    cachedConfig = defaults
    return { ...cachedConfig }
  }
}

export function getEffectiveWhisperModelDir(): string {
  const cfg = loadStoredConfig()
  if (cfg.whisperModelDir) {
    return resolve(cfg.whisperModelDir)
  }
  return getDefaultWhisperModelDir()
}

export function getRuntimeConfig(): RuntimeConfigState {
  const cfg = loadStoredConfig()
  const defaultModelDir = getDefaultWhisperModelDir()
  const effectiveDir = getEffectiveWhisperModelDir()
  return {
    downloadSource: cfg.downloadSource,
    whisperModelDir: effectiveDir,
    defaultModelDir,
    isCustomModelDir: Boolean(cfg.whisperModelDir),
    defaultWhisperModel: cfg.defaultWhisperModel,
    whisperEnginePreference: cfg.whisperEnginePreference,
    ocrPythonPath: cfg.ocrPythonPath
  }
}

export function updateRuntimeConfig(patch: {
  downloadSource?: DownloadSourceMode
  whisperModelDir?: string
  defaultWhisperModel?: WhisperModelId
  whisperEnginePreference?: WhisperEnginePreference
  ocrPythonPath?: string
}): RuntimeConfigState {
  const current = loadStoredConfig()
  const next: StoredRuntimeConfig = {
    schemaVersion: 1,
    downloadSource:
      patch.downloadSource === 'mirror' || patch.downloadSource === 'official'
        ? patch.downloadSource
        : current.downloadSource,
    whisperModelDir:
      patch.whisperModelDir !== undefined ? String(patch.whisperModelDir).trim() : current.whisperModelDir,
    defaultWhisperModel:
      patch.defaultWhisperModel !== undefined
        ? normalizeModelId(patch.defaultWhisperModel, current.defaultWhisperModel)
        : current.defaultWhisperModel,
    whisperEnginePreference:
      patch.whisperEnginePreference === 'cpu' || patch.whisperEnginePreference === 'auto'
        ? patch.whisperEnginePreference
        : current.whisperEnginePreference,
    ocrPythonPath:
      patch.ocrPythonPath !== undefined ? String(patch.ocrPythonPath).trim() : current.ocrPythonPath
  }

  atomicWriteFileSecureSync(getConfigPath(), JSON.stringify(next, null, 2))
  cachedConfig = next
  return getRuntimeConfig()
}
