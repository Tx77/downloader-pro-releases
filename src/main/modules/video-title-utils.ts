import { getRegistrableSiteKey } from './hls-sniffer-utils'

export interface TitleCandidates {
  jsonLdVideoTitle?: string
  jsonLdArticleTitle?: string
  playerTitle?: string
  ogTitle?: string
  twitterTitle?: string
  headingTitle?: string
  metaTitle?: string
  documentTitle?: string
  siteName?: string
  pageUrl?: string
  mediaUrl?: string
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  middot: '·',
  copy: '©'
}

const CHALLENGE_TITLE_RE =
  /^(just a moment|attention required|checking your browser|verify you are human|ddos-guard|one more step|请稍候|正在检查|安全验证|人机验证)/i

const PLACEHOLDER_TITLE_RE =
  /^(loading\.{0,3}|加载中\.{0,3}|正在加载\.{0,3}|untitled|document|new tab|about:blank|video|video player|player|embed|iframe|play|watch|index|master|playlist|stream|hls|m3u8|mp4|404|403|500|502|503|error|not found|access denied|forbidden|page not found|null|undefined)$/i

const READABLE_CHAR_RE = /[\p{L}\p{N}]/u

const SITE_SEPARATORS = [' - ', ' | ', ' — ', ' – ', ' _ ', ' :: ', ' · ', ' » ', ' « ', ' / ']

const GENERIC_PATH_SEGMENTS = new Set([
  'watch',
  'video',
  'videos',
  'play',
  'player',
  'embed',
  'e',
  'v',
  'p',
  'archives',
  'index',
  'default',
  'detail',
  'view',
  'article',
  'post',
  'page'
])

const GENERIC_MEDIA_STEMS = new Set([
  'index',
  'master',
  'playlist',
  'chunklist',
  'manifest',
  'stream',
  'video',
  'main',
  'hls',
  'prog_index',
  'play'
])

const PURE_DIGITS_RE = /^\d+$/
const LONG_HASH_RE = /^[a-f0-9-]{16,}$/i

/**
 * Decode common named HTML entities as well as decimal and hexadecimal numeric references.
 * Out-of-range Unicode code points are left untouched so invalid input never throws.
 */
export function decodeHtmlEntities(raw: string): string {
  const input = String(raw || '')
  if (!input || !input.includes('&')) return input

  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase()
    if (lower.startsWith('#x')) {
      const cp = Number.parseInt(lower.slice(2), 16)
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
        return String.fromCodePoint(cp)
      }
      return match
    }
    if (lower.startsWith('#')) {
      const cp = Number.parseInt(lower.slice(1), 10)
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
        return String.fromCodePoint(cp)
      }
      return match
    }
    return Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, lower)
      ? NAMED_HTML_ENTITIES[lower]
      : match
  })
}

/**
 * Decode HTML entities, strip control/zero-width characters, and collapse whitespace.
 */
export function normalizeTitleText(raw: string): string {
  return decodeHtmlEntities(raw)
    .replace(/[\u0000-\u001F\u200B-\u200D\uFEFF]/g, ' ')
    .replace(/[\s\u00A0]+/g, ' ')
    .trim()
}

function getUrlIdentity(rawUrl?: string): {
  hostname: string
  bareHost: string
  siteKey: string
  hostAndPath: string
} | null {
  if (!rawUrl) return null
  try {
    const parsed = new URL(rawUrl)
    const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '')
    const bareHost = hostname.replace(/^www\./, '')
    const siteKey = getRegistrableSiteKey(rawUrl)
    const hostAndPath = `${hostname}${parsed.pathname}`.toLowerCase().replace(/\/+$/, '')
    return { hostname, bareHost, siteKey, hostAndPath }
  } catch {
    return null
  }
}

/**
 * Determine whether a candidate title is empty, a URL, a challenge/loading placeholder,
 * or just the site name / domain itself.
 */
export function isUnusableTitle(raw: string, pageUrl?: string, siteName?: string): boolean {
  const title = normalizeTitleText(raw)
  if (!title || !READABLE_CHAR_RE.test(title)) return true

  const lower = title.toLowerCase()
  const lowerTrimmedSlash = lower.replace(/\/+$/, '')

  if (/^(?:https?:\/\/|www\.)/i.test(title)) return true
  if (CHALLENGE_TITLE_RE.test(title)) return true
  if (PLACEHOLDER_TITLE_RE.test(title)) return true

  const normSite = normalizeTitleText(siteName || '').toLowerCase()
  if (normSite && lower === normSite) return true

  const urlInfo = getUrlIdentity(pageUrl)
  if (urlInfo) {
    const { hostname, bareHost, siteKey, hostAndPath } = urlInfo
    if (
      lower === hostname ||
      lower === bareHost ||
      (siteKey && lower === siteKey) ||
      (hostAndPath && lowerTrimmedSlash === hostAndPath) ||
      (hostAndPath && lowerTrimmedSlash === hostAndPath.replace(/^www\./, ''))
    ) {
      return true
    }
  }

  return false
}

function buildExplicitSiteTokens(siteName?: string, pageUrl?: string): Set<string> {
  const tokens = new Set<string>()
  const add = (value?: string) => {
    const norm = normalizeTitleText(value || '').toLowerCase()
    if (norm) tokens.add(norm)
  }

  add(siteName)

  const urlInfo = getUrlIdentity(pageUrl)
  if (urlInfo) {
    add(urlInfo.hostname)
    add(urlInfo.bareHost)
    add(urlInfo.siteKey)
    if (urlInfo.siteKey) {
      const primaryLabel = urlInfo.siteKey.split('.')[0] || ''
      if (primaryLabel.length >= 3) add(primaryLabel)
    }
  }

  return tokens
}

/**
 * Conservatively strip explicit site-name prefixes/suffixes matching og:site_name or URL host tokens.
 * Never splits arbitrary hyphenated or piped titles unless the edge segment matches a known site token.
 */
export function stripSiteNameSuffix(title: string, siteName?: string, pageUrl?: string): string {
  let current = normalizeTitleText(title)
  if (!current) return ''

  const tokens = buildExplicitSiteTokens(siteName, pageUrl)
  if (tokens.size === 0) return current

  for (let pass = 0; pass < 2; pass++) {
    let changed = false

    for (const sep of SITE_SEPARATORS) {
      const lastIdx = current.lastIndexOf(sep)
      if (lastIdx > 0) {
        const head = current.slice(0, lastIdx).trim()
        const tail = current.slice(lastIdx + sep.length).trim()
        if (tail && tokens.has(tail.toLowerCase()) && !isUnusableTitle(head, pageUrl, siteName)) {
          current = head
          changed = true
          break
        }
      }

      const firstIdx = current.indexOf(sep)
      if (firstIdx > 0) {
        const head = current.slice(0, firstIdx).trim()
        const tail = current.slice(firstIdx + sep.length).trim()
        if (head && tokens.has(head.toLowerCase()) && !isUnusableTitle(tail, pageUrl, siteName)) {
          current = tail
          changed = true
          break
        }
      }
    }

    if (!changed) break
  }

  return current
}

function stripHtmlTags(raw: string): string {
  return String(raw || '').replace(/<[^>]+>/g, ' ')
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extractMetaContent(html: string, keys: string[]): string | undefined {
  for (const key of keys) {
    const escaped = escapeRegExp(key)
    const patterns = [
      new RegExp(
        `<meta\\b[^>]*\\b(?:property|name)\\s*=\\s*(?:"${escaped}"|'${escaped}')[^>]*\\bcontent\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
        'i'
      ),
      new RegExp(
        `<meta\\b[^>]*\\bcontent\\s*=\\s*(?:"([^"]*)"|'([^']*)')[^>]*\\b(?:property|name)\\s*=\\s*(?:"${escaped}"|'${escaped}')`,
        'i'
      )
    ]

    for (const re of patterns) {
      const m = html.match(re)
      const val = normalizeTitleText(m?.[1] ?? m?.[2] ?? '')
      if (val) return val
    }
  }
  return undefined
}

function getJsonLdTypes(node: Record<string, unknown>): string[] {
  const rawType = node['@type']
  if (typeof rawType === 'string') return [rawType]
  if (Array.isArray(rawType)) return rawType.filter((t): t is string => typeof t === 'string')
  return []
}

function pickJsonLdText(node: Record<string, unknown>, first: string, second: string): string | undefined {
  const a = typeof node[first] === 'string' ? normalizeTitleText(node[first] as string) : ''
  if (a) return a
  const b = typeof node[second] === 'string' ? normalizeTitleText(node[second] as string) : ''
  if (b) return b
  return undefined
}

const ARTICLE_LD_TYPES = new Set([
  'Article',
  'NewsArticle',
  'BlogPosting',
  'WebPage',
  'Movie',
  'Episode',
  'TVEpisode'
])

function extractJsonLdTitles(html: string): {
  jsonLdVideoTitle?: string
  jsonLdArticleTitle?: string
} {
  let jsonLdVideoTitle: string | undefined
  let jsonLdArticleTitle: string | undefined

  const visit = (value: unknown): void => {
    if (!value || (jsonLdVideoTitle && jsonLdArticleTitle)) return
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (typeof value !== 'object') return

    const obj = value as Record<string, unknown>
    const types = getJsonLdTypes(obj)

    if (!jsonLdVideoTitle && types.some((t) => t.toLowerCase() === 'videoobject')) {
      jsonLdVideoTitle = pickJsonLdText(obj, 'name', 'headline')
    }
    if (!jsonLdArticleTitle && types.some((t) => ARTICLE_LD_TYPES.has(t))) {
      jsonLdArticleTitle = pickJsonLdText(obj, 'headline', 'name')
    }

    if (obj['@graph']) visit(obj['@graph'])
    if (obj['video']) visit(obj['video'])
    if (obj['mainEntity']) visit(obj['mainEntity'])
  }

  const scriptRe = /<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  for (const m of html.matchAll(scriptRe)) {
    const raw = String(m[1] || '').trim()
    if (!raw) continue
    try {
      visit(JSON.parse(raw))
    } catch {
      /* ignore malformed JSON-LD blocks */
    }
    if (jsonLdVideoTitle && jsonLdArticleTitle) break
  }

  return { jsonLdVideoTitle, jsonLdArticleTitle }
}

function extractPlayerTitleFromHtml(html: string): string | undefined {
  // 1) DPlayer or similar data-config JSON attribute
  const dataConfigRe = /data-config\s*=\s*(?:'([^']*)'|"([^"]*)")/gi
  for (const m of html.matchAll(dataConfigRe)) {
    const rawAttr = m[1] ?? m[2] ?? ''
    if (!rawAttr) continue
    try {
      const cfg = JSON.parse(decodeHtmlEntities(rawAttr))
      const candidates = [cfg?.video?.title, cfg?.video?.name, cfg?.title]
      for (const c of candidates) {
        if (typeof c === 'string') {
          const norm = normalizeTitleText(c)
          if (norm) return norm
        }
      }
    } catch {
      /* ignore non-JSON data-config */
    }
  }

  // 2) <video title="..." | aria-label="..." | data-title="..." | data-name="...">
  const videoTagRe =
    /<video\b[^>]*\b(?:title|aria-label|data-title|data-name)\s*=\s*(?:"([^"]+)"|'([^']+)')/i
  const videoMatch = html.match(videoTagRe)
  const videoTitle = normalizeTitleText(videoMatch?.[1] ?? videoMatch?.[2] ?? '')
  if (videoTitle) return videoTitle

  return undefined
}

function extractHeadingTitleFromHtml(html: string): string | undefined {
  const cleaned = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, ' ')
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<aside\b[^>]*>[\s\S]*?<\/aside>/gi, ' ')

  const patterns = [
    /<h1\b[^>]*\bclass\s*=\s*["'][^"']*(?:title|headline|name)[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i,
    /<(?:h1|h2|div|p|span)\b[^>]*\bclass\s*=\s*["'][^"']*(?:video-title|entry-title|post-title|article-title)[^"']*["'][^>]*>([\s\S]*?)<\/(?:h1|h2|div|p|span)>/i,
    /<h1\b[^>]*>([\s\S]*?)<\/h1>/i
  ]

  for (const re of patterns) {
    const m = cleaned.match(re)
    if (!m?.[1]) continue
    const text = normalizeTitleText(stripHtmlTags(m[1]))
    if (text) return text
  }

  return undefined
}

/**
 * Extract structured, SEO, player, heading, and <title> signals from raw HTML.
 */
export function extractHtmlTitleSignals(html: string): Omit<TitleCandidates, 'pageUrl' | 'mediaUrl'> {
  if (!html) return {}

  const { jsonLdVideoTitle, jsonLdArticleTitle } = extractJsonLdTitles(html)
  const ogTitle = extractMetaContent(html, ['og:title'])
  const twitterTitle = extractMetaContent(html, ['twitter:title'])
  const metaTitle = extractMetaContent(html, ['title', 'dc.title'])
  const siteName = extractMetaContent(html, ['og:site_name', 'application-name'])
  const playerTitle = extractPlayerTitleFromHtml(html)
  const headingTitle = extractHeadingTitleFromHtml(html)

  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)
  const documentTitle = titleMatch?.[1] ? normalizeTitleText(stripHtmlTags(titleMatch[1])) : undefined

  return {
    jsonLdVideoTitle,
    jsonLdArticleTitle,
    playerTitle,
    ogTitle,
    twitterTitle,
    headingTitle,
    metaTitle,
    documentTitle,
    siteName
  }
}

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function formatTimestamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  )
}

/**
 * Build a readable fallback title when no usable page/video title exists.
 * Never returns a full http(s):// URL.
 */
export function buildFallbackTitleFromUrl(
  pageUrl?: string,
  mediaUrl?: string,
  now = new Date()
): string {
  // 1) Try readable slug from pageUrl path segments (last non-empty backwards)
  if (pageUrl) {
    try {
      const parsed = new URL(pageUrl)
      const segments = parsed.pathname.split('/').filter(Boolean)
      for (let i = segments.length - 1; i >= 0; i--) {
        const decoded = safeDecodeURIComponent(segments[i])
          .replace(/\.(?:html|htm|php|asp|aspx|jsp)$/i, '')
          .trim()
        const lower = decoded.toLowerCase()
        if (
          !decoded ||
          GENERIC_PATH_SEGMENTS.has(lower) ||
          PURE_DIGITS_RE.test(decoded) ||
          LONG_HASH_RE.test(decoded)
        ) {
          continue
        }
        const readable = normalizeTitleText(decoded.replace(/[-_]+/g, ' '))
        if (readable && !isUnusableTitle(readable, pageUrl)) {
          return readable
        }
      }
    } catch {
      /* ignore invalid pageUrl */
    }
  }

  // 2) Try readable basename from mediaUrl
  if (mediaUrl) {
    try {
      const parsed = new URL(mediaUrl)
      const last = parsed.pathname.split('/').filter(Boolean).pop() || ''
      const decoded = safeDecodeURIComponent(last)
        .replace(/\.[a-z0-9]{1,5}$/i, '')
        .trim()
      const lower = decoded.toLowerCase()
      if (
        decoded &&
        !GENERIC_MEDIA_STEMS.has(lower) &&
        !PURE_DIGITS_RE.test(decoded) &&
        !LONG_HASH_RE.test(decoded)
      ) {
        const readable = normalizeTitleText(decoded.replace(/[-_]+/g, ' '))
        if (readable && !isUnusableTitle(readable, pageUrl)) {
          return readable
        }
      }
    } catch {
      /* ignore invalid mediaUrl */
    }
  }

  // 3) Timestamped host fallback
  let hostLabel = 'video'
  const hostSource = pageUrl || mediaUrl
  if (hostSource) {
    try {
      const bareHost = new URL(hostSource).hostname.toLowerCase().replace(/^www\./, '')
      const sanitized = bareHost.replace(/[^a-z0-9.-]+/gi, '_').replace(/^[._-]+|[._-]+$/g, '')
      if (sanitized) hostLabel = sanitized
    } catch {
      /* keep 'video' */
    }
  }
  return `${hostLabel}_${formatTimestamp(now)}`
}

/**
 * Pick the highest-priority valid title after normalization and conservative site-suffix stripping.
 */
export function resolveBestVideoTitle(candidates: TitleCandidates, now = new Date()): string {
  const ordered = [
    candidates.jsonLdVideoTitle,
    candidates.playerTitle,
    candidates.ogTitle,
    candidates.twitterTitle,
    candidates.jsonLdArticleTitle,
    candidates.headingTitle,
    candidates.metaTitle,
    candidates.documentTitle
  ]

  for (const raw of ordered) {
    if (!raw) continue
    const normalized = normalizeTitleText(raw)
    if (!normalized) continue
    const cleaned = stripSiteNameSuffix(normalized, candidates.siteName, candidates.pageUrl)
    if (!isUnusableTitle(cleaned, candidates.pageUrl, candidates.siteName)) {
      return cleaned
    }
  }

  return buildFallbackTitleFromUrl(candidates.pageUrl, candidates.mediaUrl, now)
}

/**
 * Sanitize a video title into a cross-platform filesystem-safe filename stem (no extension).
 */
export function sanitizeDownloadFileStem(title: string): string {
  const cleaned = String(title || '')
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  return cleaned.slice(0, 120) || 'video'
}

/**
 * Escape `%` so yt-dlp's `-o` output template treats the stem as literal text.
 */
export function escapeYtdlpOutputTemplate(stem: string): string {
  return String(stem || '').replace(/%/g, '%%')
}
