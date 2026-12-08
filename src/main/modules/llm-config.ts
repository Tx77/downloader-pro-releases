import { app, safeStorage } from 'electron'
import { spawnSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSecureSync } from './secure-fs'
import { L } from './main-i18n'

export type LLMProvider =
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

export interface ProviderPresetMeta {
  id: LLMProvider
  label: string
  defaultBaseUrl: string
  defaultModel: string
  models: string[]
  envKey?: string
  requiresKey: boolean
}

export const LLM_PROVIDER_PRESETS: Record<LLMProvider, ProviderPresetMeta> = {
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    envKey: 'DEEPSEEK_API_KEY',
    requiresKey: true
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    models: [
      'anthropic/claude-sonnet-4',
      'openai/gpt-4.1-mini',
      'google/gemini-2.5-flash',
      'deepseek/deepseek-chat-v3-0324'
    ],
    envKey: 'OPENROUTER_API_KEY',
    requiresKey: true
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    models: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'o4-mini'],
    envKey: 'OPENAI_API_KEY',
    requiresKey: true
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    models: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    envKey: 'GEMINI_API_KEY',
    requiresKey: true
  },
  claude: {
    id: 'claude',
    label: 'Claude',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-20250514',
    models: ['claude-sonnet-4-20250514', 'claude-3-7-sonnet-20250219', 'claude-3-5-haiku-20241022'],
    envKey: 'ANTHROPIC_API_KEY',
    requiresKey: true
  },
  glm: {
    id: 'glm',
    label: '智谱 GLM',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-plus',
    models: ['glm-4-plus', 'glm-4-air', 'glm-4-flash'],
    envKey: 'GLM_API_KEY',
    requiresKey: true
  },
  qwen: {
    id: 'qwen',
    label: '通义千问',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    models: ['qwen-plus', 'qwen-max', 'qwen-turbo'],
    envKey: 'DASHSCOPE_API_KEY',
    requiresKey: true
  },
  local: {
    id: 'local',
    label: '本地模型',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: '',
    models: [],
    requiresKey: false
  },
  custom: {
    id: 'custom',
    label: '自定义 API',
    defaultBaseUrl: '',
    defaultModel: '',
    models: [],
    requiresKey: true
  },
  'codex-cli': {
    id: 'codex-cli',
    label: 'Codex CLI',
    defaultBaseUrl: '',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'o4-mini'],
    requiresKey: false
  }
}

export const ALL_PROVIDER_IDS = Object.keys(LLM_PROVIDER_PRESETS) as LLMProvider[]

interface StoredProviderEntry {
  apiKeyEncrypted?: string
  apiKeyPlain?: string
  baseUrl?: string
  model?: string
}

interface StoredConfigFile {
  schemaVersion: number
  activeProvider: LLMProvider
  providers: Partial<Record<LLMProvider, StoredProviderEntry>>
}

export interface ProviderPublicEntry {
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

export interface ProvidersPublicConfig {
  activeProvider: LLMProvider
  isPackaged: boolean
  codexCliAvailable: boolean
  keychainBlocked: boolean
  keychainError: string | null
  saveWarning?: string
  providers: Record<LLMProvider, ProviderPublicEntry>
}

export interface ProviderUpdatePatch {
  activeProvider?: LLMProvider
  providerId?: LLMProvider
  apiKey?: string
  clearApiKey?: boolean
  baseUrl?: string
  model?: string
}

export interface LocalScannedModel {
  id: string
  label: string
  source: string
  baseUrl: string
}

export interface LocalScanResult {
  models: LocalScannedModel[]
  scannedSources: string[]
}

let devEnvCache: Record<string, string> | null = null
let codexCliCache: boolean | null = null

export function isCodexCliAvailable(forceRefresh = false): boolean {
  if (codexCliCache !== null && !forceRefresh) return codexCliCache
  try {
    const res = spawnSync('codex', ['--version'], {
      windowsHide: true,
      timeout: 1500,
      stdio: 'ignore'
    })
    codexCliCache = res.status === 0
  } catch {
    codexCliCache = false
  }
  return codexCliCache
}

/** 仅开发模式 (!app.isPackaged) 允许读取项目根目录 .env，打包后绝不读取或内置任何开发 Key */
export function loadDevEnvSync(): Record<string, string> {
  if (app.isPackaged) return {}
  if (devEnvCache) return devEnvCache

  const env: Record<string, string> = {}
  try {
    const envPath = join(process.cwd(), '.env')
    if (existsSync(envPath)) {
      const raw = readFileSync(envPath, 'utf8')
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const eq = trimmed.indexOf('=')
        if (eq < 0) continue
        const key = trimmed.slice(0, eq).trim()
        let value = trimmed.slice(eq + 1).trim()
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1)
        }
        env[key] = value
      }
    }
  } catch {
    /* ignore */
  }
  devEnvCache = env
  return env
}

function getDevEnvKey(provider: LLMProvider): string {
  if (app.isPackaged) return ''
  const envName = LLM_PROVIDER_PRESETS[provider]?.envKey
  if (!envName) return ''
  const fromProcess = process.env[envName]?.trim()
  if (fromProcess) return fromProcess
  return loadDevEnvSync()[envName]?.trim() || ''
}

function maskApiKey(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.length <= 8) return '••••'
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`
}

export function normalizeChatEndpoint(baseUrl: string, isAnthropicNative = false): string {
  const clean = baseUrl.trim().replace(/\/+$/, '')
  if (!clean) return ''
  if (isAnthropicNative) {
    if (clean.endsWith('/messages')) return clean
    return `${clean}/messages`
  }
  if (clean.endsWith('/chat/completions')) return clean
  return `${clean}/chat/completions`
}

function cloneConfigData(data: StoredConfigFile): StoredConfigFile {
  const providers: Partial<Record<LLMProvider, StoredProviderEntry>> = {}
  for (const id of ALL_PROVIDER_IDS) {
    const entry = data.providers[id]
    if (entry) {
      providers[id] = { ...entry }
    }
  }
  return {
    schemaVersion: 1,
    activeProvider: data.activeProvider,
    providers
  }
}

class LlmProviderConfigStore {
  private filePath: string | null = null
  private data: StoredConfigFile | null = null
  private decryptedKeys = new Map<LLMProvider, string>()
  private sessionKeys = new Map<LLMProvider, string>()
  private keychainBlocked = false
  private keychainError: string | null = null

  private ensureLoaded(): StoredConfigFile {
    if (this.data) return this.data
    this.filePath = join(app.getPath('userData'), 'llm-providers.json')
    const fallback: StoredConfigFile = {
      schemaVersion: 1,
      activeProvider: 'deepseek',
      providers: {}
    }
    if (!existsSync(this.filePath)) {
      this.data = fallback
      return this.data
    }
    try {
      const raw = readFileSync(this.filePath, 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(raw) as Partial<StoredConfigFile>
      const active = ALL_PROVIDER_IDS.includes(parsed.activeProvider as LLMProvider)
        ? (parsed.activeProvider as LLMProvider)
        : 'deepseek'
      const providers: Partial<Record<LLMProvider, StoredProviderEntry>> = {}
      if (parsed.providers && typeof parsed.providers === 'object') {
        for (const id of ALL_PROVIDER_IDS) {
          const entry = parsed.providers[id]
          if (entry && typeof entry === 'object') {
            providers[id] = { ...entry }
          }
        }
      }
      this.data = {
        schemaVersion: 1,
        activeProvider: active,
        providers
      }
    } catch {
      this.data = fallback
    }
    return this.data
  }

  private save(nextData?: StoredConfigFile): boolean {
    if (!this.filePath) return false
    const target = nextData || this.data
    if (!target) return false
    try {
      atomicWriteFileSecureSync(this.filePath, JSON.stringify(target, null, 2))
      return true
    } catch (err) {
      console.error('[LLM Config] Failed to save provider config:', err)
      return false
    }
  }

  private encryptKey(
    plain: string
  ): { ok: true; apiKeyEncrypted: string } | { ok: false; error: string } {
    const trimmed = plain.trim()
    try {
      if (!safeStorage.isEncryptionAvailable()) {
        this.keychainBlocked = true
        this.keychainError = L(
          '系统钥匙串加密不可用，API Key 仅保存在当前运行内存中，未写入明文。',
          'OS Keychain encryption is unavailable; API Key is kept in process memory only (never saved in plaintext).'
        )
        return { ok: false, error: this.keychainError }
      }
      const apiKeyEncrypted = safeStorage.encryptString(trimmed).toString('base64')
      this.keychainBlocked = false
      this.keychainError = null
      return { ok: true, apiKeyEncrypted }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      this.keychainBlocked = true
      this.keychainError = L(
        `系统钥匙串访问失败 (${detail})，API Key 仅保存在当前运行内存中，未写入明文。`,
        `OS Keychain access failed (${detail}); API Key is kept in process memory only.`
      )
      return { ok: false, error: this.keychainError }
    }
  }

  private unlockProviderKey(pid: LLMProvider): string {
    const sessionKey = this.sessionKeys.get(pid)
    if (sessionKey) return sessionKey

    const cached = this.decryptedKeys.get(pid)
    if (cached) return cached

    const data = this.ensureLoaded()
    const entry = data.providers[pid]
    if (!entry) return ''

    const legacyPlain = typeof entry.apiKeyPlain === 'string' ? entry.apiKeyPlain.trim() : ''
    if (legacyPlain) {
      const migrated = this.encryptKey(legacyPlain)
      if (!migrated.ok) {
        return ''
      }
      const nextData = cloneConfigData(data)
      const nextEntry = { ...(nextData.providers[pid] || {}) }
      nextEntry.apiKeyEncrypted = migrated.apiKeyEncrypted
      delete nextEntry.apiKeyPlain
      nextData.providers[pid] = nextEntry
      if (this.save(nextData)) {
        this.data = nextData
      }
      this.decryptedKeys.set(pid, legacyPlain)
      return legacyPlain
    }

    if (!entry.apiKeyEncrypted) return ''

    try {
      if (!safeStorage.isEncryptionAvailable()) {
        this.keychainBlocked = true
        this.keychainError = L(
          '系统钥匙串加密不可用，无法读取已加密的 API Key。',
          'OS Keychain encryption is unavailable; cannot decrypt saved API Key.'
        )
        return ''
      }
      const decrypted = safeStorage
        .decryptString(Buffer.from(entry.apiKeyEncrypted, 'base64'))
        .trim()
      this.keychainBlocked = false
      this.keychainError = null
      if (decrypted) {
        this.decryptedKeys.set(pid, decrypted)
      }
      return decrypted
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      this.keychainBlocked = true
      this.keychainError = L(
        `系统钥匙串授权被拒或不可用 (${detail})，无法读取已保存的 API Key。`,
        `OS Keychain access denied or unavailable (${detail}); cannot decrypt saved API Key.`
      )
      return ''
    }
  }

  getPublicConfig(saveWarning?: string): ProvidersPublicConfig {
    const data = this.ensureLoaded()
    const providers = {} as Record<LLMProvider, ProviderPublicEntry>

    for (const id of ALL_PROVIDER_IDS) {
      const meta = LLM_PROVIDER_PRESETS[id]
      const stored = data.providers[id]
      const savedKey = this.unlockProviderKey(id)
      const envKey = !savedKey ? getDevEnvKey(id) : ''
      const fromEnv = Boolean(!savedKey && envKey)
      const sessionOnly = Boolean(this.sessionKeys.get(id) && !this.decryptedKeys.get(id))
      const hasEncrypted = Boolean(stored?.apiKeyEncrypted)
      const hasLegacyPlain = Boolean(
        typeof stored?.apiKeyPlain === 'string' && stored.apiKeyPlain.trim()
      )
      const keyLocked = !savedKey && (hasEncrypted || hasLegacyPlain)

      const localizedLabel =
        id === 'glm'
          ? L('智谱 GLM', 'Zhipu GLM')
          : id === 'qwen'
            ? L('通义千问', 'Alibaba Qwen')
            : id === 'local'
              ? L('本地模型', 'Local Model')
              : id === 'custom'
                ? L('自定义 API', 'Custom API')
                : meta.label

      providers[id] = {
        id,
        label: localizedLabel,
        hasKey: Boolean(savedKey || envKey),
        keyPreview: savedKey ? maskApiKey(savedKey) : fromEnv ? L('开发模式 .env', 'Dev .env') : '',
        fromEnv,
        sessionOnly,
        keyLocked,
        legacyPlaintextBlocked: hasLegacyPlain && !savedKey,
        baseUrl: stored?.baseUrl || meta.defaultBaseUrl,
        defaultBaseUrl: meta.defaultBaseUrl,
        model: stored?.model || meta.defaultModel,
        defaultModel: meta.defaultModel,
        models: meta.models,
        requiresKey: meta.requiresKey
      }
    }

    return {
      activeProvider: data.activeProvider,
      isPackaged: app.isPackaged,
      codexCliAvailable: isCodexCliAvailable(),
      keychainBlocked: this.keychainBlocked,
      keychainError: this.keychainError,
      ...(saveWarning ? { saveWarning } : {}),
      providers
    }
  }

  resolveRuntimeCredentials(
    provider: LLMProvider,
    overrides?: { apiKey?: string; apiBase?: string; model?: string }
  ): { apiKey: string; baseUrl: string; model: string } {
    const data = this.ensureLoaded()
    const meta = LLM_PROVIDER_PRESETS[provider] || LLM_PROVIDER_PRESETS.deepseek
    const stored = data.providers[provider]

    const apiKey =
      overrides?.apiKey?.trim() || this.unlockProviderKey(provider) || getDevEnvKey(provider) || ''
    const baseUrl = overrides?.apiBase?.trim() || stored?.baseUrl?.trim() || meta.defaultBaseUrl
    const model = overrides?.model?.trim() || stored?.model?.trim() || meta.defaultModel

    return { apiKey, baseUrl, model }
  }

  hasEncryptedOrMemoryKey(provider: LLMProvider): boolean {
    const data = this.ensureLoaded()
    return Boolean(
      this.sessionKeys.get(provider) ||
        this.decryptedKeys.get(provider) ||
        data.providers[provider]?.apiKeyEncrypted
    )
  }

  update(patch: ProviderUpdatePatch): ProvidersPublicConfig {
    const data = cloneConfigData(this.ensureLoaded())
    let saveWarning: string | undefined

    if (patch.activeProvider && ALL_PROVIDER_IDS.includes(patch.activeProvider)) {
      data.activeProvider = patch.activeProvider
    }

    if (patch.providerId && ALL_PROVIDER_IDS.includes(patch.providerId)) {
      const pid = patch.providerId
      const current: StoredProviderEntry = { ...(data.providers[pid] || {}) }

      if (patch.clearApiKey) {
        delete current.apiKeyEncrypted
        delete current.apiKeyPlain
        this.decryptedKeys.delete(pid)
        this.sessionKeys.delete(pid)
      } else if (patch.apiKey !== undefined && patch.apiKey.trim()) {
        const trimmed = patch.apiKey.trim()
        delete current.apiKeyPlain
        const encrypted = this.encryptKey(trimmed)
        if (encrypted.ok) {
          current.apiKeyEncrypted = encrypted.apiKeyEncrypted
          this.decryptedKeys.set(pid, trimmed)
          this.sessionKeys.delete(pid)
        } else {
          // 绝不降级明文落盘：仅保存在当次进程内存并提示用户
          delete current.apiKeyEncrypted
          this.decryptedKeys.delete(pid)
          this.sessionKeys.set(pid, trimmed)
          saveWarning = encrypted.error
        }
      }

      if (patch.baseUrl !== undefined) {
        current.baseUrl = patch.baseUrl.trim()
      }
      if (patch.model !== undefined) {
        current.model = patch.model.trim()
      }

      data.providers[pid] = current
    }

    this.data = data
    this.save(data)
    return this.getPublicConfig(saveWarning)
  }
}

export const llmConfigStore = new LlmProviderConfigStore()

export interface EstimatedCostResult {
  estimatedCost: number
  currency: 'CNY' | 'USD' | 'FREE'
}

/**
 * 基于主流 API 公开参考单价估算本次分析费用（按百万 Token 计费，仅供参考）
 */
export function estimateLlmCost(
  provider: LLMProvider,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheHitTokens = 0
): EstimatedCostResult {
  if (provider === 'local' || provider === 'codex-cli') {
    return { estimatedCost: 0, currency: 'FREE' }
  }

  const m = (model || '').toLowerCase()
  const nonCachedInput = Math.max(0, inputTokens - cacheHitTokens)

  // [inputPer1M, cacheHitPer1M, outputPer1M, currency]
  let inRate = 2
  let cacheRate = 0.5
  let outRate = 8
  let currency: 'CNY' | 'USD' = 'CNY'

  if (provider === 'deepseek') {
    currency = 'CNY'
    if (m.includes('reasoner') || m.includes('r1') || m.includes('pro')) {
      inRate = 4.0
      cacheRate = 1.0
      outRate = 16.0
    } else {
      inRate = 1.0
      cacheRate = 0.02
      outRate = 2.0
    }
  } else if (provider === 'glm') {
    currency = 'CNY'
    if (m.includes('flash')) {
      inRate = 0.1
      cacheRate = 0.1
      outRate = 0.1
    } else if (m.includes('air')) {
      inRate = 1
      cacheRate = 0.5
      outRate = 1
    } else {
      inRate = 5
      cacheRate = 2.5
      outRate = 5
    }
  } else if (provider === 'qwen') {
    currency = 'CNY'
    if (m.includes('turbo')) {
      inRate = 0.3
      cacheRate = 0.15
      outRate = 0.6
    } else if (m.includes('max')) {
      inRate = 2.4
      cacheRate = 1.2
      outRate = 9.6
    } else {
      inRate = 0.8
      cacheRate = 0.4
      outRate = 2
    }
  } else if (provider === 'openai') {
    currency = 'USD'
    if (m.includes('mini')) {
      inRate = 0.4
      cacheRate = 0.1
      outRate = 1.6
    } else if (m.includes('4o')) {
      inRate = 2.5
      cacheRate = 1.25
      outRate = 10
    } else {
      inRate = 2
      cacheRate = 0.5
      outRate = 8
    }
  } else if (provider === 'gemini') {
    currency = 'USD'
    if (m.includes('pro')) {
      inRate = 1.25
      cacheRate = 0.31
      outRate = 10
    } else {
      inRate = 0.15
      cacheRate = 0.04
      outRate = 0.6
    }
  } else if (provider === 'claude') {
    currency = 'USD'
    if (m.includes('haiku')) {
      inRate = 0.8
      cacheRate = 0.08
      outRate = 4
    } else {
      inRate = 3
      cacheRate = 0.3
      outRate = 15
    }
  } else if (provider === 'openrouter') {
    currency = 'USD'
    inRate = 1.5
    cacheRate = 0.5
    outRate = 6
  } else {
    currency = 'USD'
    inRate = 1
    cacheRate = 0.5
    outRate = 3
  }

  const cost =
    (nonCachedInput / 1_000_000) * inRate +
    (cacheHitTokens / 1_000_000) * cacheRate +
    (outputTokens / 1_000_000) * outRate

  return { estimatedCost: cost, currency }
}

/**
 * 扫描本机常见本地大模型服务（不依赖 LM Studio）：
 * Ollama (:11434) / llama.cpp (:8080) / LM Studio (:1234) / vLLM/LocalAI (:8000) + 可选自定义本地地址
 */
export async function scanLocalLlmModels(customBaseUrl?: string): Promise<LocalScanResult> {
  const probes: Array<{
    source: string
    probeUrl: string
    baseUrl: string
    kind: 'ollama' | 'openai'
  }> = [
    {
      source: 'Ollama',
      probeUrl: 'http://127.0.0.1:11434/api/tags',
      baseUrl: 'http://127.0.0.1:11434/v1',
      kind: 'ollama'
    },
    {
      source: 'llama.cpp',
      probeUrl: 'http://127.0.0.1:8080/v1/models',
      baseUrl: 'http://127.0.0.1:8080/v1',
      kind: 'openai'
    },
    {
      source: 'LM Studio',
      probeUrl: 'http://127.0.0.1:1234/v1/models',
      baseUrl: 'http://127.0.0.1:1234/v1',
      kind: 'openai'
    },
    {
      source: 'vLLM/LocalAI',
      probeUrl: 'http://127.0.0.1:8000/v1/models',
      baseUrl: 'http://127.0.0.1:8000/v1',
      kind: 'openai'
    }
  ]

  const trimmedCustom = customBaseUrl?.trim().replace(/\/+$/, '')
  if (trimmedCustom && !probes.some((p) => p.baseUrl === trimmedCustom)) {
    const modelsUrl = trimmedCustom.endsWith('/models')
      ? trimmedCustom
      : trimmedCustom.endsWith('/v1')
        ? `${trimmedCustom}/models`
        : `${trimmedCustom}/v1/models`
    probes.unshift({
      source: 'Custom',
      probeUrl: modelsUrl,
      baseUrl: trimmedCustom,
      kind: 'openai'
    })
  }

  const results: LocalScannedModel[] = []
  const scannedSources: string[] = []

  await Promise.all(
    probes.map(async (probe) => {
      scannedSources.push(probe.source)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 1600)
      try {
        const res = await fetch(probe.probeUrl, { signal: controller.signal })
        if (!res.ok) return
        const json = (await res.json()) as any

        if (probe.kind === 'ollama' && Array.isArray(json?.models)) {
          for (const m of json.models) {
            const name = String(m?.name || m?.model || '').trim()
            if (!name) continue
            results.push({
              id: name,
              label: `[Ollama] ${name}`,
              source: probe.source,
              baseUrl: probe.baseUrl
            })
          }
        } else if (Array.isArray(json?.data)) {
          for (const m of json.data) {
            const id = String(m?.id || '').trim()
            if (!id) continue
            results.push({
              id,
              label: `[${probe.source}] ${id}`,
              source: probe.source,
              baseUrl: probe.baseUrl
            })
          }
        }
      } catch {
        /* service not running on this port */
      } finally {
        clearTimeout(timer)
      }
    })
  )

  const seen = new Set<string>()
  const unique = results.filter((item) => {
    const key = `${item.baseUrl}::${item.id}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  return { models: unique, scannedSources }
}
