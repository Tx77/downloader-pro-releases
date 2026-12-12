export const FALLBACK_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const COMMON_CC_SLDS = new Set(['co', 'com', 'org', 'net', 'edu', 'gov'])

/**
 * Strip Electron/app tokens from Chromium's default User-Agent while preserving
 * the real Chrome/<version> token so Sec-CH-UA client hints remain consistent.
 */
export function buildBrowserUserAgent(defaultUa?: string): string {
  const raw = String(defaultUa || '').trim()
  if (!raw || !/Chrome\/[^\s]+/i.test(raw)) {
    return FALLBACK_BROWSER_UA
  }
  const cleaned = raw
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(/\s*downloader-pro\/[^\s]+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  return /Chrome\/[^\s]+/i.test(cleaned) ? cleaned : FALLBACK_BROWSER_UA
}

/**
 * Unescape JSON slashes and HTML entities in an extracted URL and validate http(s).
 */
export function normalizeExtractedUrl(raw: string): string {
  let value = String(raw || '').trim()
  if (!value) return ''
  value = value
    .replace(/\\\//g, '/')
    .replace(/&amp;/gi, '&')
    .replace(/&#38;/gi, '&')
    .replace(/&#x26;/gi, '&')
    .replace(/['"`\\),;]+$/g, '')
    .trim()
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    return parsed.toString()
  } catch {
    return ''
  }
}

function appendUniqueUrls(target: string[], seen: Set<string>, urls: Iterable<string>) {
  for (const raw of urls) {
    const normalized = normalizeExtractedUrl(raw)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    target.push(normalized)
  }
}

/**
 * Extract all http(s) .m3u8 URLs from raw HTML/inline script markup, preserving order.
 */
export function extractM3u8UrlsFromHtml(html: string): string[] {
  if (!html) return []
  const out: string[] = []
  const seen = new Set<string>()
  const re = /https?:\\?\/\\?\/[^"'\s<>`]+?\.m3u8(?:[^"'\s<>`\\]|\\\/)*/gi
  for (const m of html.matchAll(re)) {
    appendUniqueUrls(out, seen, [m[0]])
  }
  return out
}

function decodeHtmlAttr(raw: string): string {
  return raw
    .replace(/&quot;/gi, '"')
    .replace(/&#34;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#38;/gi, '&')
    .replace(/&#x26;/gi, '&')
}

/**
 * Extract high-confidence player config .m3u8 URLs (DPlayer data-config, JS player vars,
 * and <video>/<source> elements). Falls back to extractM3u8UrlsFromHtml only if needed by caller.
 */
export function extractConfigM3u8UrlsFromHtml(html: string): string[] {
  if (!html) return []
  const out: string[] = []
  const seen = new Set<string>()

  // 1) DPlayer or similar data-config="..." / data-config='...'
  const dataConfigRe = /data-config\s*=\s*(?:'([^']*)'|"([^"]*)")/gi
  for (const m of html.matchAll(dataConfigRe)) {
    const rawAttr = m[1] ?? m[2] ?? ''
    if (!rawAttr) continue
    const decoded = decodeHtmlAttr(rawAttr)
    let parsedJson = false
    try {
      const cfg = JSON.parse(decoded)
      parsedJson = true
      const candidates = [cfg?.video?.url, cfg?.video_h265?.url, cfg?.video_h264?.url]
      for (const c of candidates) {
        if (typeof c === 'string' && /\.m3u8/i.test(c)) {
          appendUniqueUrls(out, seen, [c])
        }
      }
    } catch {
      /* fallback to regex extraction inside attribute */
    }
    if (!parsedJson) {
      appendUniqueUrls(out, seen, extractM3u8UrlsFromHtml(decoded))
    }
  }

  // 2) Common JS player assignments (var hlsUrl = 'https://...m3u8', etc.)
  const jsVarRe =
    /(?:var|let|const|window\.)?\s*(?:hlsUrl|videoUrl|playUrl|streamUrl|m3u8Url)\s*[:=]\s*['"](https?:\\?\/\\?\/[^'"]+?\.m3u8[^'"]*)['"]/gi
  for (const m of html.matchAll(jsVarRe)) {
    appendUniqueUrls(out, seen, [m[1]])
  }

  // 3) <video src="...m3u8"> / <source src="...m3u8">
  const mediaTagRe = /<(?:source|video)\b[^>]*\bsrc\s*=\s*['"](https?:[^'"]+?\.m3u8[^'"]*)['"]/gi
  for (const m of html.matchAll(mediaTagRe)) {
    appendUniqueUrls(out, seen, [m[1]])
  }

  return out
}

/**
 * Detect Cloudflare / anti-bot verification challenge pages so the sniffer can
 * surface the window to the user and pause play-kicking until verification completes.
 */
export function detectChallengePage(snapshot: {
  title?: string
  url?: string
  htmlSnippet?: string
}): boolean {
  const title = String(snapshot.title || '').trim()
  const url = String(snapshot.url || '').trim()
  const html = String(snapshot.htmlSnippet || '')

  if (/^(just a moment|attention required|checking your browser|verify you are human|请稍候|正在检查)/i.test(title)) {
    return true
  }
  if (/\/cdn-cgi\/challenge-platform/i.test(url)) {
    return true
  }
  if (
    /_cf_chl_opt|challenges\.cloudflare\.com|cf-turnstile|id=["']challenge-(?:running|stage|form)["']|cdn-cgi\/challenge-platform/i.test(
      html
    )
  ) {
    return true
  }
  return false
}

/**
 * Derive an approximate registrable site key (eTLD+1) from a URL for same-site cookie scoping.
 */
export function getRegistrableSiteKey(urlStr: string): string {
  try {
    const host = new URL(urlStr).hostname.toLowerCase().replace(/\.+$/, '')
    if (!host) return ''
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host === 'localhost') return host
    const parts = host.split('.').filter(Boolean)
    if (parts.length <= 2) return parts.join('.')
    const last = parts[parts.length - 1]
    const secondLast = parts[parts.length - 2]
    if (last.length === 2 && COMMON_CC_SLDS.has(secondLast) && parts.length >= 3) {
      return parts.slice(-3).join('.')
    }
    return parts.slice(-2).join('.')
  } catch {
    return ''
  }
}

/**
 * Share site cookies with a stream URL only when both share the same registrable site.
 */
export function shouldShareCookieForStream(pageUrl: string, streamUrl: string): boolean {
  const pageKey = getRegistrableSiteKey(pageUrl)
  const streamKey = getRegistrableSiteKey(streamUrl)
  return Boolean(pageKey && streamKey && pageKey === streamKey)
}

/**
 * Build CRLF-delimited HTTP headers for ffmpeg's -headers option.
 */
export function buildFfmpegHeaders(params: {
  referer: string
  userAgent?: string
  cookie?: string
}): string {
  const lines: string[] = []
  const referer = String(params.referer || '').trim()
  if (referer) {
    lines.push(`Referer: ${referer}`)
    try {
      lines.push(`Origin: ${new URL(referer).origin}`)
    } catch {
      /* ignore invalid referer */
    }
  }
  const ua = String(params.userAgent || '').trim() || FALLBACK_BROWSER_UA
  lines.push(`User-Agent: ${ua}`)
  const cookie = String(params.cookie || '').trim()
  if (cookie) {
    lines.push(`Cookie: ${cookie}`)
  }
  return `${lines.join('\r\n')}\r\n`
}

/**
 * Strip Electron's `Error invoking remote method '...':` wrapper for cleaner UI toasts.
 */
export function stripElectronIpcErrorPrefix(raw: string): string {
  return String(raw || '')
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
    .replace(/^Error:\s*/i, '')
    .trim()
}

/**
 * Parse ffmpeg's `size=` or `Lsize=` field (e.g. `size= 37888KiB`, `size=37888kB`, `Lsize=12.5MiB`).
 * Returns bytes, or null when missing / `N/A`.
 */
export function parseFfmpegSizeBytes(line: string): number | null {
  const m = String(line || '').match(/(?:^|\s)L?size=\s*([\d.]+)\s*(KiB|MiB|GiB|kB|KB|MB|GB|B)\b/i)
  if (!m) return null
  const value = parseFloat(m[1])
  if (!Number.isFinite(value) || value < 0) return null
  const unit = m[2].toLowerCase()
  const factor =
    unit === 'gib' || unit === 'gb'
      ? 1024 ** 3
      : unit === 'mib' || unit === 'mb'
        ? 1024 ** 2
        : unit === 'kib' || unit === 'kb'
          ? 1024
          : 1
  return value * factor
}

/**
 * Format bytes/sec into unified `KB/s` or `MB/s` matching the renderer UI convention.
 */
export function formatBytesPerSec(bytesPerSec: number): { text: string; mbPerSec: number } {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return { text: '', mbPerSec: 0 }
  }
  const mbPerSec = bytesPerSec / (1024 * 1024)
  const text = mbPerSec < 1 ? `${(mbPerSec * 1024).toFixed(1)} KB/s` : `${mbPerSec.toFixed(1)} MB/s`
  return { text, mbPerSec }
}

/**
 * Strip forbidden fetch headers (`Referer`, `Origin`) from an Electron `session.fetch`
 * header map so Chromium's SimpleURLLoader does not reject with `ERR_BLOCKED_BY_CLIENT` / `ERR_FAILED`.
 */
export function splitElectronFetchHeaders(headers?: Record<string, string>): {
  safeHeaders: Record<string, string>
  referer?: string
  origin?: string
} {
  const safeHeaders: Record<string, string> = {}
  let referer: string | undefined
  let origin: string | undefined

  for (const [k, v] of Object.entries(headers || {})) {
    const lower = k.toLowerCase()
    if (lower === 'referer') {
      if (v) referer = v
      continue
    }
    if (lower === 'origin') {
      if (v) origin = v
      continue
    }
    safeHeaders[k] = v
  }

  return { safeHeaders, referer, origin }
}
