import { app, session } from 'electron'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import type { NetworkConfig, NetworkProxyMode } from '../../shared/app-meta'
import { atomicWriteFileSecureSync } from './secure-fs'
import { L } from './main-i18n'

const VALID_MODES: NetworkProxyMode[] = ['direct', 'system', 'custom']
const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks4:', 'socks5:', 'socks5h:'])

const DEFAULT_CONFIG: NetworkConfig = {
  mode: 'direct',
  customUrl: ''
}

let cachedConfig: NetworkConfig | null = null

function getConfigPath(): string {
  return join(app.getPath('userData'), 'network-config.json')
}

export function validateProxyUrl(rawUrl: string): { ok: true; normalized: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return {
      ok: false,
      error: L(
        '请输入代理地址（例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080）',
        'Please enter a proxy URL (e.g. http://127.0.0.1:7890 or socks5://127.0.0.1:1080)'
      )
    }
  }
  try {
    const parsed = new URL(trimmed)
    if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
      return {
        ok: false,
        error: L(
          '仅支持 http://、https://、socks4://、socks5:// 协议',
          'Only http://, https://, socks4://, and socks5:// protocols are supported'
        )
      }
    }
    if (!parsed.hostname) {
      return {
        ok: false,
        error: L('代理地址缺少主机名', 'Proxy URL is missing a hostname')
      }
    }
    return { ok: true, normalized: trimmed }
  } catch {
    return {
      ok: false,
      error: L(
        '代理地址格式无效，请检查协议、主机与端口',
        'Invalid proxy URL format; check protocol, host, and port'
      )
    }
  }
}

function loadNetworkConfig(): NetworkConfig {
  if (cachedConfig) return { ...cachedConfig }

  const filePath = getConfigPath()
  if (!existsSync(filePath)) {
    cachedConfig = { ...DEFAULT_CONFIG }
    return { ...cachedConfig }
  }

  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw) as Partial<NetworkConfig>
    const mode = VALID_MODES.includes(parsed.mode as NetworkProxyMode)
      ? (parsed.mode as NetworkProxyMode)
      : 'direct'
    const customUrl = typeof parsed.customUrl === 'string' ? parsed.customUrl.trim() : ''
    cachedConfig = { mode, customUrl }
    return { ...cachedConfig }
  } catch {
    cachedConfig = { ...DEFAULT_CONFIG }
    return { ...cachedConfig }
  }
}

export function getNetworkConfig(): NetworkConfig {
  return loadNetworkConfig()
}

export function saveNetworkConfig(
  patch: Partial<NetworkConfig>
): { ok: boolean; config: NetworkConfig; error?: string } {
  const current = loadNetworkConfig()
  const nextMode = VALID_MODES.includes(patch.mode as NetworkProxyMode)
    ? (patch.mode as NetworkProxyMode)
    : current.mode
  let nextCustomUrl =
    patch.customUrl !== undefined ? String(patch.customUrl).trim() : current.customUrl

  if (nextMode === 'custom') {
    const checked = validateProxyUrl(nextCustomUrl)
    if (!checked.ok) {
      return { ok: false, config: current, error: checked.error }
    }
    nextCustomUrl = checked.normalized
  } else if (nextCustomUrl) {
    const checked = validateProxyUrl(nextCustomUrl)
    if (!checked.ok) {
      return { ok: false, config: current, error: checked.error }
    }
    nextCustomUrl = checked.normalized
  }

  const next: NetworkConfig = {
    mode: nextMode,
    customUrl: nextCustomUrl
  }

  try {
    atomicWriteFileSecureSync(getConfigPath(), JSON.stringify(next, null, 2))
    cachedConfig = next
    return { ok: true, config: { ...next } }
  } catch (error) {
    return {
      ok: false,
      config: current,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

function getEnvProxyUrl(): string {
  return (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    ''
  ).trim()
}

function parseElectronResolvedProxy(pacString: string): string {
  if (!pacString) return ''
  for (const part of pacString.split(';')) {
    const item = part.trim()
    if (!item || /^DIRECT$/i.test(item)) continue
    const match = item.match(/^(PROXY|HTTPS|SOCKS5|SOCKS4|SOCKS)\s+(.+)$/i)
    if (!match) continue
    const schemeRaw = match[1].toUpperCase()
    const hostPort = match[2].trim()
    if (!hostPort) continue
    if (schemeRaw === 'HTTPS') return `https://${hostPort}`
    if (schemeRaw === 'SOCKS5' || schemeRaw === 'SOCKS') return `socks5://${hostPort}`
    if (schemeRaw === 'SOCKS4') return `socks4://${hostPort}`
    return `http://${hostPort}`
  }
  return ''
}

export async function resolveEffectiveProxyUrl(targetUrl = 'https://www.youtube.com'): Promise<string> {
  const cfg = loadNetworkConfig()
  if (cfg.mode === 'direct') return ''
  if (cfg.mode === 'custom') return cfg.customUrl

  try {
    if (session?.defaultSession) {
      const pac = await session.defaultSession.resolveProxy(targetUrl)
      const resolved = parseElectronResolvedProxy(pac)
      if (resolved) return resolved
    }
  } catch {
    /* fallback to env */
  }
  return getEnvProxyUrl()
}

export function getProxyArgsSync(): string[] {
  const cfg = loadNetworkConfig()
  if (cfg.mode === 'direct') return []
  if (cfg.mode === 'custom') {
    return cfg.customUrl ? ['--proxy', cfg.customUrl] : []
  }
  const envProxy = getEnvProxyUrl()
  return envProxy ? ['--proxy', envProxy] : []
}

export async function getProxyArgsAsync(targetUrl = 'https://www.youtube.com'): Promise<string[]> {
  const proxy = await resolveEffectiveProxyUrl(targetUrl)
  return proxy ? ['--proxy', proxy] : []
}

export function getElectronProxyConfig(overrideProxy?: string): Electron.ProxyConfig {
  const trimmedOverride = overrideProxy?.trim()
  if (trimmedOverride) {
    return { mode: 'fixed_servers', proxyRules: trimmedOverride }
  }
  const cfg = loadNetworkConfig()
  if (cfg.mode === 'custom' && cfg.customUrl) {
    return { mode: 'fixed_servers', proxyRules: cfg.customUrl }
  }
  if (cfg.mode === 'system') {
    return { mode: 'system' }
  }
  return { mode: 'direct' }
}
