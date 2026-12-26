import { ipcMain, BrowserWindow, session, type WebContents } from 'electron'
import { type ChildProcess } from 'child_process'
import { join } from 'path'
import * as fs from 'fs/promises'
import { getBinaryPath } from './utils'
import { getElectronProxyConfig, resolveEffectiveProxyUrl } from './network-config'
import { spawnManaged, killProcessTree } from './process-utils'
import { L } from './main-i18n'
import { downloadHlsConcurrent, type HlsFetchLike } from './hls-downloader'
import {
  FALLBACK_BROWSER_UA,
  buildBrowserUserAgent,
  buildFfmpegHeaders,
  detectChallengePage,
  extractConfigM3u8UrlsFromHtml,
  extractM3u8UrlsFromHtml,
  formatBytesPerSec,
  parseFfmpegSizeBytes,
  shouldShareCookieForStream,
  splitElectronFetchHeaders
} from './hls-sniffer-utils'
import {
  extractHtmlTitleSignals,
  isUnusableTitle,
  resolveBestVideoTitle
} from './video-title-utils'

/**
 * 通用 HLS 嗅探兜底
 *
 * 背景：yt-dlp 依赖站点 extractor。对于没有 extractor 的站点（典型是 WordPress + DPlayer
 * + MSE 的站点），yt-dlp 只会返回 "Unsupported URL"，因为视频地址不在普通 <video src> 里，
 * 而是在 JS 配置中以签名 .m3u8 的形式存在，播放器再用 MSE 灌进 blob: URL。
 * blob: URL 是内存句柄，任何下载器都取不到。
 *
 * 本模块用隐藏 BrowserWindow 真实加载页面，在网络层监听 .m3u8 请求（即"嗅探"），
 * 拿到真实流地址后交给内置 ffmpeg 下载（ffmpeg 会自动处理 AES-128 解密）。
 *
 * 与 download.ts 完全解耦：它只用独立的 IPC 通道，但向前端发送与 yt-dlp 下载
 * 完全相同的事件（download-progress / download-file / download-complete /
 * download-error / download-canceled），因此渲染进程的任务机制无需改动。
 */

/** 嗅探到第一个流之后，再收集候选的时间（过滤前置广告流） */
const CANDIDATE_GRACE_MS = 2500
/** 捕获流后若 dom-ready 或有效标题尚未就绪，最多额外等待的时长 */
const TITLE_READY_WAIT_MS = 2500
const SNIFF_TIMEOUT_MS = 30000
/** 主文档加载完成后若迟迟未发起 .m3u8 网络请求，尽快改走 DOM/HTML 配置兜底 */
const DOM_FALLBACK_WAIT_MS = 4500
/** 人机验证窗口展示后给用户的最长等待时间 */
const CHALLENGE_TIMEOUT_MS = 90000

/**
 * 主动触发播放。不少站点把播放器 autoplay 关掉了，不点一下就不会去拉 m3u8。
 * 依次尝试：DPlayer 实例 → DPlayer/Plyr/Video.js 播放按钮 → 原生 video.play()
 */
const KICK_PLAY_SCRIPT = `(() => {
  try {
    const el = document.querySelector('.dplayer')
    if (el && el.dplayer && typeof el.dplayer.play === 'function') { el.dplayer.play(); return 'dplayer' }
  } catch (e) {}
  try {
    const icon =
      document.querySelector('.dplayer-play-icon') ||
      document.querySelector('.dplayer-video-wrap') ||
      document.querySelector('.plyr__control--overlaid') ||
      document.querySelector('button[data-plyr="play"]') ||
      document.querySelector('.vjs-big-play-button')
    if (icon && typeof icon.click === 'function') { icon.click(); return 'click' }
  } catch (e) {}
  try {
    const v = document.querySelector('video')
    if (v) { v.muted = true; const p = v.play(); if (p && p.catch) p.catch(() => {}); return 'video' }
  } catch (e) {}
  return 'none'
})()`

let sniffInFlight = false
let handlersRegistered = false

interface HlsActiveDownload {
  abortController?: AbortController
  ffmpegChild?: ChildProcess | null
}

const hlsDownloads = new Map<string, HlsActiveDownload>()
const hlsCanceled = new Set<string>()

/** 一个可下载的视频（同一内容的多个编码变体已合并） */
export interface HlsVideo {
  id: string
  title: string
  url: string
  durationSec: number
  durationText: string
  resolution: string | null
  codec: string
  isH265: boolean
  sizeText: string
  /** 合并了多少个编码变体（如 H.264 + H.265） */
  variantCount: number
  /** 是否来自页面播放器配置（即正片） */
  fromConfig: boolean
  /** playlist 还没结束（仍在转码/直播），下载可能不完整 */
  incomplete: boolean
}

export interface HlsSniffResult {
  pageTitle: string
  pageUrl: string
  referer: string
  thumbnail: string
  videos: HlsVideo[]
  candidates: number
  userAgent?: string
  cookie?: string
}

interface ProbedStream {
  url: string
  durationSec: number
  resolution: string | null
  bandwidth: number | null
  isH265: boolean
  codec: string
  /** playlist 是否已经有 ENDLIST（false = 还在生长，下载可能不完整） */
  hasEndList: boolean
}

interface HlsDownloadRequest {
  id: string
  m3u8Url: string
  referer: string
  savePath: string
  title: string
  isAudioOnly?: boolean
  /** 嗅探时 playlist 里声明的总时长（秒），用于下载后校验是否被截断 */
  expectedDurationSec?: number
  userAgent?: string
  cookie?: string
}

/** 用 ffprobe 读实际时长（秒），失败返回 0 */
function probeDuration(filePath: string): Promise<number> {
  return new Promise((resolve) => {
    let out = ''
    let settled = false
    const finish = (v: number) => {
      if (settled) return
      settled = true
      resolve(v)
    }
    try {
      const p = spawnManaged(
        getBinaryPath('ffprobe'),
        [
          '-v',
          'error',
          '-show_entries',
          'format=duration',
          '-of',
          'default=noprint_wrappers=1:nokey=1',
          filePath
        ],
        { windowsHide: true }
      )
      p.stdout?.on('data', (d) => {
        out += d.toString('utf8')
      })
      p.on('close', () => {
        const v = parseFloat(out.trim())
        finish(isNaN(v) ? 0 : v)
      })
      p.on('error', () => finish(0))
    } catch {
      finish(0)
    }
  })
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function isM3u8Url(url: string) {
  return /\.m3u8(\?|$)/i.test(url) || /\.m3u8/i.test(url)
}

/**
 * 根据应用网络代理配置与可选调用方覆盖参数生成 Chromium 代理配置
 */
function resolveSessionProxyConfig(proxyFromCaller?: string): Electron.ProxyConfig {
  return getElectronProxyConfig(proxyFromCaller)
}

function sanitizeFileName(name: string) {
  const cleaned = name
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  return cleaned.slice(0, 120) || 'video'
}

function countPlaylistSeconds(playlist: string) {
  let total = 0
  for (const m of playlist.matchAll(/#EXTINF:\s*([\d.]+)/g)) {
    const v = parseFloat(m[1])
    if (!isNaN(v)) total += v
  }
  return total
}

function pathOf(url: string) {
  try {
    return new URL(url).pathname
  } catch {
    return ''
  }
}

/** H.265 变体：兼容性差，同等条件下不优先 */
function looksH265(url: string) {
  return /\/(m3m|h265)\//i.test(url) || /-h\.m3u8/i.test(url)
}

interface VariantInfo {
  url: string
  bandwidth: number
  resolution: string | null
  codecs: string | null
}

function parseVariants(playlist: string, base: string): VariantInfo[] {
  const lines = playlist.split(/\r?\n/)
  const out: VariantInfo[] = []
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue
    const attrs = lines[i]
    let uri: string | null = null
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j].trim()
      if (!line || line.startsWith('#')) continue
      uri = line
      break
    }
    if (!uri) continue
    let abs = uri
    try {
      abs = new URL(uri, base).toString()
    } catch {
      /* 保留相对地址 */
    }
    out.push({
      url: abs,
      bandwidth: Number((attrs.match(/BANDWIDTH=(\d+)/i) || [])[1] || 0),
      resolution: (attrs.match(/RESOLUTION=([0-9]+x[0-9]+)/i) || [])[1] || null,
      codecs: (attrs.match(/CODECS="([^"]+)"/i) || [])[1] || null
    })
  }
  return out
}

/** 比 URL 猜测更可靠：master playlist 的 CODECS 属性 */
function codecFromCodecs(codecs: string | null): string | null {
  if (!codecs) return null
  const c = codecs.toLowerCase()
  if (c.includes('hvc1') || c.includes('hev1') || c.includes('h265') || c.includes('hevc')) return 'H.265'
  if (c.includes('avc1') || c.includes('h264')) return 'H.264'
  if (c.includes('av01')) return 'AV1'
  return null
}

function formatDuration(sec: number) {
  if (!sec || sec <= 0) return L('未知时长', 'Unknown duration')
  const total = Math.round(sec)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`
}

/** 读取一个候选流的时长/分辨率/码率；master 会自动下钻到最高码率变体 */
async function probeStream(
  url: string,
  referer: string,
  session: Electron.Session,
  userAgent: string
): Promise<ProbedStream | null> {
  const text = await fetchText(url, referer, session, 7000, userAgent)
  if (!text || !text.includes('#EXTM3U')) return null

  let durationSec = 0
  let resolution: string | null = null
  let bandwidth: number | null = null
  let codecs: string | null = null
  // 没有 #EXT-X-ENDLIST 说明这个 playlist 还在生长（直播/转码中），
  // 此时下载到的是"当前已就绪的部分"，很可能不完整。
  let hasEndList = false

  if (text.includes('#EXT-X-STREAM-INF')) {
    const variants = parseVariants(text, url)
    if (!variants.length) return null
    variants.sort((a, b) => b.bandwidth - a.bandwidth)
    const best = variants[0]
    const variantText = await fetchText(best.url, referer, session, 7000, userAgent)
    durationSec = variantText ? countPlaylistSeconds(variantText) : 0
    hasEndList = variantText ? variantText.includes('#EXT-X-ENDLIST') : false
    resolution = best.resolution
    bandwidth = best.bandwidth || null
    codecs = best.codecs
  } else {
    durationSec = countPlaylistSeconds(text)
    hasEndList = text.includes('#EXT-X-ENDLIST')
  }

  const codec = codecFromCodecs(codecs) || (looksH265(url) ? 'H.265' : L('未知', 'Unknown'))
  return {
    url,
    durationSec,
    resolution,
    bandwidth,
    codec,
    isH265: codec === 'H.265',
    hasEndList
  }
}

/**
 * 同一内容的多个编码变体（H.264 / H.265）时长完全一致，
 * 但它们的地址、码率都不同 —— 合并成一条，避免弹窗里出现重复项。
 * 只有"时长相同且编码不同"才合并，防止把两个时长恰好相同的视频误判为变体。
 */
function groupVariants(items: ProbedStream[]): ProbedStream[][] {
  const groups: ProbedStream[][] = []
  for (const item of items) {
    const target = groups.find(
      (g) =>
        item.durationSec > 0 &&
        Math.round(g[0].durationSec) === Math.round(item.durationSec) &&
        g.every((x) => x.isH265 !== item.isH265)
    )
    if (target) target.push(item)
    else groups.push([item])
  }
  return groups
}

function buildVideos(
  probed: ProbedStream[],
  pageTitle: string,
  configPaths: Set<string>
): HlsVideo[] {
  const entries = groupVariants(probed).map((group) => {
    // 代表变体：优先 H.264（兼容性最好），其次码率最高
    const sorted = [...group].sort((a, b) => {
      if (a.isH265 !== b.isH265) return a.isH265 ? 1 : -1
      return (b.bandwidth || 0) - (a.bandwidth || 0)
    })
    const rep = sorted[0]
    const resolution = sorted.find((s) => s.resolution)?.resolution || null
    const bytes = rep.bandwidth && rep.durationSec ? (rep.bandwidth / 8) * rep.durationSec : 0
    // 媒体播放列表常常不带 CODECS，此时若它有一个 H.265 孪生变体，就能确定它是 H.264
    const codec =
      (rep.codec === '未知' || rep.codec === 'Unknown') && !rep.isH265 && group.some((s) => s.isH265)
        ? 'H.264'
        : rep.codec
    return {
      rep: { ...rep, codec },
      resolution,
      sizeText: bytes > 0 ? formatSize(bytes) : L('未知', 'Unknown'),
      fromConfig: sorted.some((s) => configPaths.has(pathOf(s.url))),
      variantCount: group.length,
      incomplete: !sorted.some((s) => s.hasEndList)
    }
  })

  // 正片优先，其次按可信时长从长到短（短的多半是前置广告）
  entries.sort((a, b) => {
    if (a.fromConfig !== b.fromConfig) return a.fromConfig ? -1 : 1
    return b.rep.durationSec - a.rep.durationSec
  })

  const multi = entries.length > 1
  return entries.map((e, i) => ({
    id: `hls-${i}-${pathOf(e.rep.url).slice(-12)}`,
    title: multi ? `${pageTitle} · ${L(`视频 ${i + 1}`, `Video ${i + 1}`)}` : pageTitle,
    url: e.rep.url,
    durationSec: e.rep.durationSec,
    durationText: formatDuration(e.rep.durationSec),
    resolution: e.resolution,
    codec: e.rep.codec,
    isH265: e.rep.isH265,
    sizeText: e.sizeText,
    variantCount: e.variantCount,
    fromConfig: e.fromConfig,
    incomplete: e.incomplete
  }))
}

interface PageDomTitleSignals {
  documentTitle?: string
  ogTitle?: string
  twitterTitle?: string
  metaTitle?: string
  siteName?: string
  playerTitle?: string
  headingTitle?: string
}

interface ExtractedPageMeta {
  streams: string[]
  configStreams: string[]
  thumbnail: string
  html: string
  domSignals: PageDomTitleSignals
}

const EXTRACT_PAGE_META_SCRIPT = `(() => {
  const clean = (v) => String(v || '').replace(/[\\s\\u00A0]+/g, ' ').trim();
  const metaContent = (selectors) => {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) {
        const val = clean(el.getAttribute('content'));
        if (val) return val;
      }
    }
    return '';
  };
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    if (el.closest('header, nav, footer, aside')) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const pickPlayerTitle = () => {
    const dp = document.querySelector('.dplayer[data-config]');
    if (dp) {
      try {
        const cfg = JSON.parse(dp.getAttribute('data-config') || '{}');
        const c = clean((cfg.video && (cfg.video.title || cfg.video.name)) || cfg.title);
        if (c) return c;
      } catch (e) {}
    }
    const videos = document.querySelectorAll('video');
    for (const v of videos) {
      for (const attr of ['title', 'aria-label', 'data-title', 'data-name']) {
        const val = clean(v.getAttribute(attr));
        if (val) return val;
      }
    }
    return '';
  };
  const pickHeadingTitle = () => {
    const groups = [
      'main h1, article h1, [role="main"] h1',
      '.video-title, .entry-title, .post-title, .article-title, h1[class*="title" i]',
      'h1'
    ];
    for (const sel of groups) {
      const nodes = document.querySelectorAll(sel);
      for (const el of nodes) {
        if (!isVisible(el)) continue;
        const text = clean(el.textContent);
        if (text) return text;
      }
    }
    return '';
  };
  return {
    html: document.documentElement ? document.documentElement.outerHTML : '',
    domSignals: {
      documentTitle: clean(document.title),
      ogTitle: metaContent(['meta[property="og:title"]', 'meta[name="og:title"]']),
      twitterTitle: metaContent(['meta[name="twitter:title"]', 'meta[property="twitter:title"]']),
      metaTitle: metaContent(['meta[name="title"]', 'meta[name="dc.title"]']),
      siteName: metaContent(['meta[property="og:site_name"]', 'meta[name="application-name"]']),
      playerTitle: pickPlayerTitle(),
      headingTitle: pickHeadingTitle()
    }
  };
})()`

/**
 * 页面自己会同时给出 H.264 和 H.265 两个流（也可能有相关推荐/广告流、或懒加载未发起请求的流）。
 * 优先提取播放器配置中的地址作为正片标记，同时收集 HTML 中出现的全部 .m3u8 作为候选兜底，
 * 并顺带采集 DOM 可见标题信号（og:title / twitter:title / 播放器属性 / 正文 h1 / document.title）。
 */
async function extractPageMeta(win: BrowserWindow): Promise<ExtractedPageMeta> {
  const empty: ExtractedPageMeta = {
    streams: [],
    configStreams: [],
    thumbnail: '',
    html: '',
    domSignals: {}
  }
  try {
    if (win.isDestroyed()) return empty
    const snapshot = (await Promise.race([
      win.webContents.executeJavaScript(EXTRACT_PAGE_META_SCRIPT, true),
      delay(4000).then(() => null)
    ])) as { html?: string; domSignals?: PageDomTitleSignals } | null
    const html = String(snapshot?.html || '')
    if (!html) return empty

    const streams = extractM3u8UrlsFromHtml(html)
    const configStreams = extractConfigM3u8UrlsFromHtml(html)

    const thumbnail =
      (html.match(/<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)["']/i) || [])[1] ||
      (html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:image["']/i) || [])[1] ||
      ''

    return {
      streams,
      configStreams,
      thumbnail,
      html,
      domSignals: snapshot?.domSignals || {}
    }
  } catch {
    return empty
  }
}

async function inspectChallengeState(win: BrowserWindow): Promise<boolean> {
  try {
    if (win.isDestroyed()) return false
    const snap = (await Promise.race([
      win.webContents.executeJavaScript(
        '({ title: document.title || "", url: location.href || "", htmlSnippet: (document.documentElement ? document.documentElement.innerHTML : "").slice(0, 6000) })',
        true
      ),
      delay(1500).then(() => null)
    ])) as { title?: string; url?: string; htmlSnippet?: string } | null
    if (!snap) return false
    return detectChallengePage(snap)
  } catch {
    return false
  }
}

const sessionOriginHooks = new WeakMap<
  Electron.Session,
  Map<string, { origin?: string; count: number }>
>()

function getSessionOriginMap(targetSession: Electron.Session) {
  let map = sessionOriginHooks.get(targetSession)
  if (!map) {
    map = new Map()
    sessionOriginHooks.set(targetSession, map)
    targetSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const entry = map?.get(details.url)
      if (entry?.origin) {
        callback({
          requestHeaders: {
            ...details.requestHeaders,
            Origin: entry.origin
          }
        })
        return
      }
      callback({ requestHeaders: details.requestHeaders })
    })
  }
  return map
}

/**
 * Wrap Electron's `session.fetch` so `Referer` uses Fetch's `referrer`/`referrerPolicy`
 * and `Origin` is injected via `onBeforeSendHeaders`, avoiding Electron 39 `ERR_BLOCKED_BY_CLIENT`.
 */
function createElectronSessionFetch(targetSession: Electron.Session): HlsFetchLike {
  const originMap = getSessionOriginMap(targetSession)
  return async (url, init) => {
    const { safeHeaders, referer, origin } = splitElectronFetchHeaders(init?.headers)
    if (origin) {
      const existing = originMap.get(url)
      if (existing) {
        existing.origin = origin
        existing.count++
      } else {
        originMap.set(url, { origin, count: 1 })
      }
    }

    try {
      return await targetSession.fetch(url, {
        headers: safeHeaders,
        signal: init?.signal,
        redirect: init?.redirect ?? 'follow',
        bypassCustomProtocolHandlers: true,
        ...(referer ? { referrer: referer, referrerPolicy: 'unsafe-url' as ReferrerPolicy } : {})
      })
    } finally {
      if (origin) {
        const entry = originMap.get(url)
        if (entry) {
          entry.count--
          if (entry.count <= 0) {
            originMap.delete(url)
          }
        }
      }
    }
  }
}

/**
 * 用 Chromium `session.fetch` 取文本，沿用 sniff session 代理与 Cookie。
 */
async function fetchText(
  url: string,
  referer: string,
  targetSession: Electron.Session,
  timeoutMs = 8000,
  userAgent = FALLBACK_BROWSER_UA
): Promise<string | null> {
  const fetchImpl = createElectronSessionFetch(targetSession)
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = {
      'User-Agent': userAgent,
      Referer: referer,
      Accept: '*/*'
    }
    try {
      headers.Origin = new URL(referer).origin
    } catch {
      /* ignore invalid referer */
    }
    const res = await fetchImpl(url, {
      headers,
      signal: ac.signal,
      redirect: 'follow'
    })
    if (!res.ok) return null
    const text = await res.text()
    return text.length > 512 * 1024 ? text.slice(0, 512 * 1024) : text
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function sniffHls(
  pageUrl: string,
  options: { proxy?: string; timeoutMs?: number } = {}
): Promise<HlsSniffResult> {
  if (sniffInFlight) {
    throw new Error(L('已有嗅探正在进行，请稍后再试', 'Another HLS sniff is already running; please wait'))
  }
  sniffInFlight = true

  let win: BrowserWindow | null = null
  let listenerAttached = false
  let sessionRef: Electron.Session | null = null

  try {
    win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 720,
      webPreferences: {
        partition: 'persist:hls-sniff',
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        autoplayPolicy: 'no-user-gesture-required'
      }
    })
    win.webContents.setAudioMuted(true)

    const session = win.webContents.session
    sessionRef = session
    const effectiveUa = buildBrowserUserAgent(session.getUserAgent())
    session.setUserAgent(effectiveUa)

    const proxyConfig = resolveSessionProxyConfig(options.proxy)
    await session.setProxy(proxyConfig).catch(() => undefined)
    const proxyLabel =
      proxyConfig.mode === 'fixed_servers'
        ? proxyConfig.proxyRules || ''
        : proxyConfig.mode === 'system'
          ? 'SYSTEM'
          : ''

    const candidates: string[] = []
    let firstHitAt = 0

    const pushCandidate = (candidateUrl: string) => {
      if (!candidateUrl || candidates.includes(candidateUrl) || candidates.length >= 12) return false
      candidates.push(candidateUrl)
      if (!firstHitAt) firstHitAt = Date.now()
      return true
    }

    const onBeforeRequest = (
      details: Electron.OnBeforeRequestListenerDetails,
      callback: (response: Electron.CallbackResponse) => void
    ) => {
      try {
        if (isM3u8Url(details.url)) {
          pushCandidate(details.url)
        }
      } catch {
        /* ignore */
      }
      callback({})
    }

    session.webRequest.onBeforeRequest(onBeforeRequest)
    listenerAttached = true

    const timeoutMs = options.timeoutMs ?? SNIFF_TIMEOUT_MS
    let deadline = Date.now() + timeoutMs

    // 页面加载失败要单独记录：仅关注主框架，避免第三方广告/统计 iframe 误伤；并用于提前结束无意义的等待
    let loadError = ''
    let mainFrameFailed = false
    let mainFrameLoadedAt = 0
    let userClosedWindow = false
    let domReady = false
    let latestEventTitle = ''
    let challengeActive = false

    const recordEventTitle = (raw: string) => {
      if (challengeActive || !win || win.isDestroyed()) return
      const currentUrl = win.webContents.getURL() || pageUrl
      const candidate = String(raw || '').trim()
      if (candidate && !isUnusableTitle(candidate, currentUrl)) {
        latestEventTitle = candidate
      }
    }

    win.on('closed', () => {
      userClosedWindow = true
    })
    win.webContents.on('dom-ready', () => {
      domReady = true
      if (win && !win.isDestroyed()) {
        recordEventTitle(win.webContents.getTitle())
      }
    })
    win.webContents.on('page-title-updated', (_e, newTitle) => {
      recordEventTitle(newTitle)
    })
    win.webContents.on('did-fail-load', (_e, errorCode, errorDesc, _validatedUrl, isMainFrame) => {
      if (errorCode === -3 || !isMainFrame) return
      loadError = `${errorDesc} (${errorCode})`
      mainFrameFailed = true
    })
    win.webContents.on('did-finish-load', () => {
      if (!mainFrameLoadedAt) mainFrameLoadedAt = Date.now()
      domReady = true
      if (!latestEventTitle && win && !win.isDestroyed()) {
        recordEventTitle(win.webContents.getTitle())
      }
    })

    win.loadURL(pageUrl, { userAgent: effectiveUa }).catch((e: any) => {
      if (!loadError) {
        loadError = String(e?.message || e)
        mainFrameFailed = true
      }
    })

    // 等到"有候选 + 静默收集窗口结束 + DOM/标题就绪（带上限）"，或提前遇到主文档失败/人机验证/DOM 兜底命中。
    let lastKick = 0
    let lastChallengeCheck = 0
    let challengeShown = false
    let domFallbackTried = false
    let prefetchedMeta: ExtractedPageMeta | null = null

    while (Date.now() < deadline) {
      await delay(200)
      if (userClosedWindow) break
      if (
        candidates.length &&
        Date.now() - firstHitAt >= CANDIDATE_GRACE_MS &&
        ((domReady && Boolean(latestEventTitle)) ||
          mainFrameFailed ||
          Date.now() - firstHitAt >= CANDIDATE_GRACE_MS + TITLE_READY_WAIT_MS)
      ) {
        break
      }
      if (mainFrameFailed && !candidates.length && !challengeActive) break

      if (!candidates.length && Date.now() - lastChallengeCheck >= 600) {
        lastChallengeCheck = Date.now()
        const isChallenge = await inspectChallengeState(win)
        if (isChallenge) {
          challengeActive = true
          if (!challengeShown && win && !win.isDestroyed()) {
            challengeShown = true
            deadline = Math.max(deadline, Date.now() + CHALLENGE_TIMEOUT_MS)
            win.setTitle(
              L('请完成站点安全验证，通过后将自动继续...', 'Complete site verification to continue...')
            )
            win.center()
            win.show()
            win.focus()
          }
          continue
        }
        if (challengeActive) {
          challengeActive = false
          domReady = false
          latestEventTitle = ''
          mainFrameLoadedAt = Date.now()
          deadline = Date.now() + timeoutMs
          if (win && !win.isDestroyed()) {
            win.hide()
          }
        }
      }

      if (
        !challengeActive &&
        !candidates.length &&
        !domFallbackTried &&
        mainFrameLoadedAt > 0 &&
        Date.now() - mainFrameLoadedAt >= DOM_FALLBACK_WAIT_MS
      ) {
        domFallbackTried = true
        prefetchedMeta = await extractPageMeta(win)
        const seeded = prefetchedMeta.configStreams.length
          ? prefetchedMeta.configStreams
          : prefetchedMeta.streams
        for (const u of seeded) pushCandidate(u)
        if (candidates.length) break
      }

      if (!challengeActive && !candidates.length && Date.now() - lastKick >= 1200) {
        lastKick = Date.now()
        try {
          if (win && !win.isDestroyed()) {
            await Promise.race([
              win.webContents.executeJavaScript(KICK_PLAY_SCRIPT, true),
              delay(1500)
            ])
          }
        } catch {
          /* 页面还没就绪，下一轮再试 */
        }
      }
    }

    if (userClosedWindow && !candidates.length) {
      throw new Error(L('已取消站点安全验证', 'Site verification canceled by user'))
    }

    if (!candidates.length) {
      if (challengeActive) {
        throw new Error(
          L(
            '站点安全验证超时，请重试并在弹出的验证窗口中完成验证',
            'Site verification timed out; please retry and complete the challenge in the popup window'
          )
        )
      }
      if (loadError) {
        throw new Error(
          L(
            `页面加载失败：${loadError}` +
              (proxyLabel
                ? `（当前代理：${proxyLabel}）`
                : '（当前直连未使用代理，如需代理请在系统配置中开启）'),
            `Page failed to load: ${loadError}` +
              (proxyLabel
                ? ` (Proxy: ${proxyLabel})`
                : ' (Direct mode; enable a proxy in CONFIG if required)')
          )
        )
      }
      throw new Error(
        L(
          '未在该页面捕获到 m3u8 视频流（页面可能未自动播放，或视频非 HLS）',
          'No m3u8 stream captured on this page (video may not be HLS or failed to auto-play)'
        )
      )
    }

    const finalPageUrl = (!win.isDestroyed() && win.webContents.getURL()) || pageUrl
    const liveWebContentsTitle = !win.isDestroyed() ? win.webContents.getTitle() : ''

    // 优先用页面自己的播放器配置（正片），并合并懒加载未触发网络的页面流、og:image 缩略图与多源标题信号。
    // 若预抓取的 DOM 快照尚无可用标题，则重新抓取一次以避免复用 SPA 标题写入前的过期快照。
    const prefetchedHasUsableTitle = Boolean(
      prefetchedMeta &&
        [
          prefetchedMeta.domSignals.playerTitle,
          prefetchedMeta.domSignals.ogTitle,
          prefetchedMeta.domSignals.twitterTitle,
          prefetchedMeta.domSignals.headingTitle,
          prefetchedMeta.domSignals.metaTitle,
          prefetchedMeta.domSignals.documentTitle
        ].some(
          (t) => t && !isUnusableTitle(t, finalPageUrl, prefetchedMeta?.domSignals.siteName)
        )
    )
    const meta =
      prefetchedMeta && (prefetchedHasUsableTitle || !domReady)
        ? prefetchedMeta
        : await extractPageMeta(win)
    const prioritizedConfig = meta.configStreams.length ? meta.configStreams : meta.streams
    const configPaths = new Set(prioritizedConfig.map(pathOf).filter(Boolean))

    const seenCandidatePaths = new Set(candidates.map(pathOf).filter(Boolean))
    for (const u of prioritizedConfig) {
      const p = pathOf(u)
      if (p && seenCandidatePaths.has(p)) continue
      if (pushCandidate(u) && p) seenCandidatePaths.add(p)
    }

    // 逐个探测，拿到时长/分辨率/码率，才能给出可选择的列表。
    // 注意：单个探测失败不能拖垮整次嗅探（否则一个网络抖动就变成"没嗅到视频"）
    const probed = (
      await Promise.race([
        Promise.all(
          candidates.slice(0, 10).map(async (url) => {
            try {
              return await probeStream(url, finalPageUrl, session, effectiveUa)
            } catch {
              return null
            }
          })
        ),
        delay(12000).then(() => [] as (ProbedStream | null)[])
      ])
    ).filter((p): p is ProbedStream => Boolean(p))

    // 探测全失败（CDN 不通）时仍把原始候选还给用户，让他们自己试
    const fallback: ProbedStream[] = probed.length
      ? probed
      : candidates.map((url) => ({
          url,
          durationSec: 0,
          resolution: null,
          bandwidth: null,
          codec: looksH265(url) ? 'H.265' : L('未知', 'Unknown'),
          isH265: looksH265(url),
          // 探测失败时无从判断，按"已完成"处理，避免误报不完整
          hasEndList: true
        }))

    const htmlSignals = extractHtmlTitleSignals(meta.html)
    const pageTitle = resolveBestVideoTitle({
      jsonLdVideoTitle: htmlSignals.jsonLdVideoTitle,
      jsonLdArticleTitle: htmlSignals.jsonLdArticleTitle,
      playerTitle: meta.domSignals.playerTitle || htmlSignals.playerTitle,
      ogTitle: meta.domSignals.ogTitle || htmlSignals.ogTitle,
      twitterTitle: meta.domSignals.twitterTitle || htmlSignals.twitterTitle,
      headingTitle: meta.domSignals.headingTitle || htmlSignals.headingTitle,
      metaTitle: meta.domSignals.metaTitle || htmlSignals.metaTitle,
      documentTitle:
        meta.domSignals.documentTitle ||
        latestEventTitle ||
        liveWebContentsTitle ||
        htmlSignals.documentTitle,
      siteName: meta.domSignals.siteName || htmlSignals.siteName,
      pageUrl: finalPageUrl,
      mediaUrl: fallback[0]?.url
    })
    const videos = buildVideos(fallback, pageTitle, configPaths)

    if (!videos.length) {
      throw new Error(L('未能在页面中找到可下载的视频流', 'No downloadable video streams found on page'))
    }

    let cookieHeader = ''
    if (videos.some((v) => shouldShareCookieForStream(finalPageUrl, v.url))) {
      const cookies = await Promise.race([
        session.cookies.get({ url: finalPageUrl }).catch(() => []),
        delay(3000).then(() => [])
      ])
      cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ')
    }

    return {
      pageTitle,
      pageUrl: finalPageUrl,
      referer: finalPageUrl,
      thumbnail: meta.thumbnail,
      videos,
      candidates: candidates.length,
      userAgent: effectiveUa,
      cookie: cookieHeader || undefined
    }
  } finally {
    try {
      if (listenerAttached && sessionRef) sessionRef.webRequest.onBeforeRequest(null)
    } catch {
      /* ignore */
    }
    try {
      if (win && !win.isDestroyed()) {
        win.removeAllListeners()
        win.destroy()
      }
    } catch {
      /* ignore */
    }
    sniffInFlight = false
  }
}

function parseClock(text: string): number | null {
  const m = text.match(/(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/)
  if (!m) return null
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
}

/** 统一用 MB 显示（不用 KiB/MiB/GiB，保持和界面其它地方一致） */
function formatSize(bytes: number) {
  if (!bytes || bytes <= 0) return L('计算中...', 'Calculating...')
  const mb = bytes / 1024 / 1024
  if (mb < 0.1) return '<0.1 MB'
  return `${mb.toFixed(1)} MB`
}

function killTree(child: ChildProcess) {
  killProcessTree(child)
}

/** 用内置 ffmpeg 直接拉取 HLS 流（作为非常规流/直播/解析失败的自动回退路径） */
async function downloadHlsViaFfmpeg(
  sender: WebContents,
  req: HlsDownloadRequest,
  activeHandle: HlsActiveDownload
): Promise<void> {
  const ffmpegPath = getBinaryPath('ffmpeg')
  const outExt = req.isAudioOnly ? 'mp3' : 'mp4'
  const outPath = join(req.savePath, `${sanitizeFileName(req.title)}.${outExt}`)

  const effectiveUa = req.userAgent || FALLBACK_BROWSER_UA
  const scopedCookie =
    req.cookie && shouldShareCookieForStream(req.referer, req.m3u8Url) ? req.cookie : undefined
  const headerStr = buildFfmpegHeaders({
    referer: req.referer,
    userAgent: effectiveUa,
    cookie: scopedCookie
  })

  const args = [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-headers',
    headerStr,
    '-user_agent',
    effectiveUa,
    '-i',
    req.m3u8Url
  ]

  if (req.isAudioOnly) {
    args.push('-vn', '-c:a', 'libmp3lame', '-b:a', '192k')
  } else {
    args.push('-c', 'copy', '-movflags', '+faststart')
  }
  args.push(outPath)

  const send = (channel: string, payload: unknown) => {
    try {
      if (!sender.isDestroyed()) sender.send(channel, payload)
    } catch {
      /* ignore */
    }
  }

  const proxyUrl = await resolveEffectiveProxyUrl(req.m3u8Url)
  if (hlsCanceled.has(req.id) || activeHandle.abortController?.signal.aborted) {
    hlsDownloads.delete(req.id)
    hlsCanceled.delete(req.id)
    send('download-canceled', { id: req.id, removed: 0 })
    return
  }

  const spawnEnv = proxyUrl
    ? {
        ...process.env,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl
      }
    : process.env

  const child = spawnManaged(ffmpegPath, args, { windowsHide: true, env: spawnEnv })
  activeHandle.ffmpegChild = child
  hlsDownloads.set(req.id, activeHandle)

  const startedAt = Date.now()
  let stderrTail = ''
  let durationSec = 0
  let lastPercent = 0
  let lastTotalSize = L('计算中...', 'Calculating...')
  let estimatedTotalBytes = 0
  let lastBytes = 0
  let lastSampleAt = startedAt
  let smoothedBps = 0
  let lastDownloadedSize = '0.0 MB'
  let lastSpeedText = ''
  let lastSpeedMb = 0

  const onChunk = (buf: Buffer) => {
    const text = buf.toString('utf8')
    stderrTail = (stderrTail + text).slice(-8000)

    if (!durationSec) {
      const d = parseClock((text.match(/Duration:\s*(\d+:\d{2}:\d{2}(?:\.\d+)?)/) || [])[1] || '')
      if (d) durationSec = d
    }

    for (const line of text.split(/[\r\n]+/)) {
      if (!line.trim()) continue
      const cur = parseClock((line.match(/time=\s*(\d+:\d{2}:\d{2}(?:\.\d+)?)/) || [])[1] || '')
      if (cur == null) continue

      let percent = lastPercent
      if (durationSec > 0) {
        percent = Math.min(99, Math.max(0, Math.round((cur / durationSec) * 100)))
      }

      const sizeBytes = parseFfmpegSizeBytes(line)
      if (sizeBytes !== null) {
        lastDownloadedSize = sizeBytes > 0 ? formatSize(sizeBytes) : '0.0 MB'
        const now = Date.now()
        const dtMs = now - lastSampleAt
        if (sizeBytes > lastBytes && dtMs >= 200) {
          const instBps = ((sizeBytes - lastBytes) * 1000) / dtMs
          smoothedBps = smoothedBps > 0 ? smoothedBps * 0.6 + instBps * 0.4 : instBps
          lastBytes = sizeBytes
          lastSampleAt = now
          const formatted = formatBytesPerSec(smoothedBps)
          lastSpeedText = formatted.text
          lastSpeedMb = formatted.mbPerSec
        } else if (lastBytes === 0 && sizeBytes > 0) {
          const elapsedMs = Math.max(250, now - startedAt)
          smoothedBps = (sizeBytes * 1000) / elapsedMs
          lastBytes = sizeBytes
          lastSampleAt = now
          const formatted = formatBytesPerSec(smoothedBps)
          lastSpeedText = formatted.text
          lastSpeedMb = formatted.mbPerSec
        }
      }

      const bitrateMatch = line.match(/bitrate=\s*([\d.]+)\s*kbits\/s/i)
      if (durationSec > 0 && bitrateMatch) {
        estimatedTotalBytes = (parseFloat(bitrateMatch[1]) * 1000 * durationSec) / 8
        lastTotalSize = formatSize(
          sizeBytes !== null ? Math.max(estimatedTotalBytes, sizeBytes) : estimatedTotalBytes
        )
      }
      const lsize = line.match(/Lsize=\s*([\d.]+)\s*(KiB|MiB|GiB)/i)
      if (lsize) {
        const unit = lsize[2].toLowerCase()
        const factor = unit === 'gib' ? 1024 ** 3 : unit === 'mib' ? 1024 ** 2 : 1024
        estimatedTotalBytes = parseFloat(lsize[1]) * factor
        lastTotalSize = formatSize(
          sizeBytes !== null ? Math.max(estimatedTotalBytes, sizeBytes) : estimatedTotalBytes
        )
      }
      if (!bitrateMatch && !lsize && sizeBytes !== null && sizeBytes > estimatedTotalBytes) {
        lastTotalSize = formatSize(sizeBytes)
      }

      if (percent !== lastPercent) lastPercent = percent
      send('download-progress', {
        id: req.id,
        log: line.trim(),
        percent,
        totalSize: lastTotalSize,
        downloadedSize: lastDownloadedSize,
        speed: lastSpeedText || undefined,
        speedMb: lastSpeedMb
      })
    }
  }

  child.stdout?.on('data', onChunk)
  child.stderr?.on('data', onChunk)

  child.on('error', (err) => {
    hlsDownloads.delete(req.id)
    const msg = L(`无法启动 ffmpeg: ${err.message}`, `Failed to start ffmpeg: ${err.message}`)
    send('download-error', { id: req.id, error: msg })
    send('download-complete', { id: req.id, code: 1, error: msg })
  })

  child.on('close', async (code) => {
    hlsDownloads.delete(req.id)

    if (hlsCanceled.has(req.id)) {
      hlsCanceled.delete(req.id)
      let removed = 0
      try {
        await fs.unlink(outPath)
        removed = 1
      } catch {
        /* ignore */
      }
      send('download-canceled', { id: req.id, removed })
      return
    }

    if (code === 0) {
      send('download-file', { id: req.id, path: outPath })

      // 🔍 校验是否被截断：HLS 分段流如果中途拉流失败，ffmpeg 有时仍以 0 退出，
      // 结果就是一个"看起来成功"但只有几十分钟的残缺文件。用 ffprobe 对一下时长。
      const expected = req.expectedDurationSec || 0
      if (expected > 0 && !req.isAudioOnly) {
        const actual = await probeDuration(outPath)
        // 允许 5% 误差（首尾对齐、容器时长精度等）
        if (actual > 0 && actual < expected * 0.95) {
          const msg = L(
            `下载不完整：实际 ${formatDuration(actual)}，应为 ${formatDuration(expected)}。文件已保留，可点「重新下载」重试。`,
            `Incomplete download: got ${formatDuration(actual)}, expected ${formatDuration(expected)}. File kept for retry.`
          )
          send('download-error', { id: req.id, error: msg })
          send('download-complete', { id: req.id, code: 1, error: msg })
          return
        }
      }

      send('download-complete', { id: req.id, code: 0 })
      return
    }

    const reason =
      stderrTail
        .split(/[\r\n]+/)
        .filter((l) => /error|invalid|failed|unable|could not/i.test(l))
        .slice(-3)
        .join(' ')
        .trim() || `ffmpeg 退出码 ${code}`

    send('download-error', { id: req.id, error: reason })
    send('download-complete', { id: req.id, code: code ?? 1, error: reason })
  })
}

/** 优先使用多线程并发拉片与分片断点续传，不支持的流自动回退到原 ffmpeg 直拉 */
async function downloadHls(
  sender: WebContents,
  req: HlsDownloadRequest
): Promise<void> {
  const abortController = new AbortController()
  const activeHandle: HlsActiveDownload = { abortController, ffmpegChild: null }
  hlsDownloads.set(req.id, activeHandle)

  const send = (channel: string, payload: unknown) => {
    try {
      if (!sender.isDestroyed()) sender.send(channel, payload)
    } catch {
      /* ignore */
    }
  }

  try {
    const dlSession = session.fromPartition('persist:hls-sniff')
    await dlSession.setProxy(getElectronProxyConfig())

    if (hlsCanceled.has(req.id) || abortController.signal.aborted) {
      hlsDownloads.delete(req.id)
      hlsCanceled.delete(req.id)
      send('download-canceled', { id: req.id, removed: 0 })
      return
    }

    const result = await downloadHlsConcurrent(
      req,
      {
        onProgress: (payload) => send('download-progress', payload),
        onFile: (payload) => send('download-file', payload),
        onComplete: (payload) => send('download-complete', payload),
        onError: (payload) => send('download-error', payload),
        onCanceled: (payload) => send('download-canceled', payload),
        onMergeProcess: (child) => {
          activeHandle.ffmpegChild = child
        }
      },
      {
        fetchImpl: createElectronSessionFetch(dlSession),
        ffmpegPath: getBinaryPath('ffmpeg'),
        probeDuration,
        localize: L,
        signal: abortController.signal
      }
    )

    if (result.status === 'fallback') {
      if (hlsCanceled.has(req.id) || abortController.signal.aborted) {
        hlsDownloads.delete(req.id)
        hlsCanceled.delete(req.id)
        send('download-canceled', { id: req.id, removed: 0 })
        return
      }
      console.warn(
        `[hls-downloader] fallback to ffmpeg (${result.reason}${result.detail ? `: ${result.detail}` : ''})`
      )
      await downloadHlsViaFfmpeg(sender, req, activeHandle)
      return
    }

    hlsDownloads.delete(req.id)
    hlsCanceled.delete(req.id)
  } catch (err) {
    if (hlsCanceled.has(req.id) || abortController.signal.aborted) {
      hlsDownloads.delete(req.id)
      hlsCanceled.delete(req.id)
      send('download-canceled', { id: req.id, removed: 0 })
      return
    }
    console.warn(
      '[hls-downloader] unexpected error, fallback to ffmpeg:',
      err instanceof Error ? err.message : String(err)
    )
    await downloadHlsViaFfmpeg(sender, req, activeHandle)
  }
}

export function setupHlsHandlers(mainWindow: BrowserWindow) {
  if (handlersRegistered) return
  handlersRegistered = true

  ipcMain.handle('analyze-url-hls', async (_event, payload: { url: string; proxy?: string }) => {
    if (!payload?.url) throw new Error(L('缺少 URL', 'URL is required'))
    return sniffHls(payload.url, { proxy: payload.proxy })
  })

  ipcMain.on('start-download-hls', (_event, payload: HlsDownloadRequest) => {
    if (!payload?.id || !payload?.m3u8Url) return
    hlsCanceled.delete(payload.id)
    downloadHls(mainWindow.webContents, payload)
  })

  ipcMain.handle('cancel-download-hls', (_event, id: string) => {
    const active = hlsDownloads.get(id)
    if (!active) return false
    hlsCanceled.add(id)
    active.abortController?.abort()
    if (active.ffmpegChild) {
      killTree(active.ffmpegChild)
    }
    return true
  })
}
