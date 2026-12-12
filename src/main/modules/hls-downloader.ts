import { type ChildProcess } from 'child_process'
import { createDecipheriv } from 'crypto'
import * as fs from 'fs/promises'
import { basename, join, resolve as resolvePath, sep } from 'path'
import {
  computeHlsCacheKey,
  parseM3u8,
  sanitizeHlsFileName,
  stripUrlQuery,
  type HlsSegment,
  type ParsedMediaPlaylist
} from './hls-playlist'
import { FALLBACK_BROWSER_UA, formatBytesPerSec, shouldShareCookieForStream } from './hls-sniffer-utils'
import { killProcessTree, spawnManaged } from './process-utils'

export const DEFAULT_CONCURRENCY = 12
export const MIN_CONCURRENCY = 1
export const MAX_CONCURRENCY = 16
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000
export const DEFAULT_RETRY_DELAYS_MS = [300, 800, 1800, 3500] as const
export const PROGRESS_INTERVAL_MS = 250
export const HLS_CACHE_DIR_NAME = '.hls-cache'

export interface HlsFetchResponse {
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
  arrayBuffer(): Promise<ArrayBuffer>
}

export type HlsFetchLike = (
  url: string,
  init?: {
    headers?: Record<string, string>
    signal?: AbortSignal
    redirect?: 'follow' | 'error' | 'manual'
  }
) => Promise<HlsFetchResponse>

export interface HlsDownloadRequest {
  id: string
  m3u8Url: string
  referer: string
  savePath: string
  title: string
  isAudioOnly?: boolean
  expectedDurationSec?: number
  userAgent?: string
  cookie?: string
  concurrency?: number
  requestTimeoutMs?: number
  retryDelaysMs?: readonly number[]
}

export interface HlsCacheMeta {
  version: 1
  cacheKey: string
  title: string
  safeTitle: string
  outExt: 'mp4' | 'mp3'
  outPath: string
  stablePlaylistPath: string
  segmentCount: number
  segmentExt: 'ts' | 'm4s'
  hasInitMap: boolean
  updatedAt: string
}

export interface HlsProgressPayload {
  id: string
  log: string
  percent: number
  totalSize: string
  downloadedSize: string
  speed?: string
  speedMb: number
}

export interface HlsDownloadCallbacks {
  onProgress?: (payload: HlsProgressPayload) => void
  onFile?: (payload: { id: string; path: string }) => void
  onComplete?: (payload: { id: string; code: number; error?: string }) => void
  onError?: (payload: { id: string; error: string }) => void
  onCanceled?: (payload: { id: string; removed: number }) => void
  onMergeProcess?: (child: ChildProcess | null) => void
}

export interface HlsMergeParams {
  ffmpegPath: string
  args: string[]
  cwd: string
  signal?: AbortSignal
  onSpawn?: (child: ChildProcess | null) => void
}

export interface HlsMergeResult {
  code: number | null
  stderr: string
  canceled?: boolean
}

export interface HlsDownloaderDeps {
  fetchImpl?: HlsFetchLike
  ffmpegPath: string
  probeDuration?: (filePath: string) => Promise<number>
  localize?: (zh: string, en: string) => string
  signal?: AbortSignal
  mergeRunner?: (params: HlsMergeParams) => Promise<HlsMergeResult>
}

export type HlsDownloadResult =
  | {
      status: 'completed'
      outPath: string
      cacheDir: string
      resumedSegments: number
      downloadedSegments: number
    }
  | {
      status: 'fallback'
      fallback: true
      reason: string
      detail?: string
    }
  | {
      status: 'canceled'
      removed: number
      cacheDir?: string
    }
  | {
      status: 'error'
      error: string
      cacheDir?: string
      cachePreserved: boolean
      httpStatus?: number
    }

class DownloadAbortedError extends Error {
  constructor(message = 'Download canceled') {
    super(message)
    this.name = 'DownloadAbortedError'
  }
}

class HttpStatusError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpStatusError'
    this.status = status
  }
}

function defaultLocalize(_zh: string, en: string): string {
  return en
}

function clampConcurrency(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_CONCURRENCY
  return Math.max(MIN_CONCURRENCY, Math.min(MAX_CONCURRENCY, Math.floor(value)))
}

function formatSizeText(bytes: number, localize: (zh: string, en: string) => string): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return localize('计算中...', 'Calculating...')
  const mb = bytes / 1024 / 1024
  if (mb < 0.1) return '<0.1 MB'
  return `${mb.toFixed(1)} MB`
}

function formatDurationClock(sec: number): string {
  const s = Math.max(0, Math.round(sec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const rem = s % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`
  return `${m}:${String(rem).padStart(2, '0')}`
}

export function formatSegmentFilename(index: number, ext: 'ts' | 'm4s'): string {
  return `seg_${String(index).padStart(6, '0')}.${ext}`
}

/**
 * Build request headers matching the browser sniff session and scope cookies to the same registrable site.
 */
export function buildHlsRequestHeaders(
  req: Pick<HlsDownloadRequest, 'referer' | 'userAgent' | 'cookie'>,
  targetUrl: string
): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': (req.userAgent || '').trim() || FALLBACK_BROWSER_UA,
    Accept: '*/*'
  }
  const referer = String(req.referer || '').trim()
  if (referer) {
    headers.Referer = referer
    try {
      headers.Origin = new URL(referer).origin
    } catch {
      /* ignore invalid referer */
    }
  }
  if (req.cookie && shouldShareCookieForStream(referer, targetUrl)) {
    headers.Cookie = req.cookie
  }
  return headers
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new DownloadAbortedError()
  if (ms <= 0) return
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DownloadAbortedError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function fetchWithTimeout(
  fetchImpl: HlsFetchLike,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<HlsFetchResponse> {
  if (signal?.aborted) throw new DownloadAbortedError()

  const reqController = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    reqController.abort()
  }, timeoutMs)

  const onExternalAbort = () => {
    reqController.abort()
  }
  signal?.addEventListener('abort', onExternalAbort, { once: true })

  try {
    return await fetchImpl(url, {
      headers,
      signal: reqController.signal,
      redirect: 'follow'
    })
  } catch (err) {
    if (signal?.aborted) {
      throw new DownloadAbortedError()
    }
    if (timedOut) {
      throw new Error(`Request timeout after ${timeoutMs}ms`)
    }
    throw err
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onExternalAbort)
  }
}

async function resolveSupportedMediaPlaylist(
  req: HlsDownloadRequest,
  fetchImpl: HlsFetchLike,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<
  | { ok: true; media: Extract<ParsedMediaPlaylist, { supported: true }> }
  | { ok: false; canceled: true }
  | { ok: false; canceled: false; expiredStatus: number }
  | { ok: false; canceled: false; reason: string; detail?: string }
> {
  let currentUrl = req.m3u8Url
  for (let depth = 0; depth < 3; depth++) {
    if (signal?.aborted) {
      return { ok: false, canceled: true }
    }

    let res: HlsFetchResponse
    let text: string
    try {
      res = await fetchWithTimeout(
        fetchImpl,
        currentUrl,
        buildHlsRequestHeaders(req, currentUrl),
        timeoutMs,
        signal
      )
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          return {
            ok: false,
            canceled: false,
            expiredStatus: res.status
          }
        }
        return {
          ok: false,
          canceled: false,
          reason: 'playlist_http_error',
          detail: `HTTP ${res.status}`
        }
      }
      text = await res.text()
    } catch (err) {
      if (err instanceof DownloadAbortedError || signal?.aborted) {
        return { ok: false, canceled: true }
      }
      return {
        ok: false,
        canceled: false,
        reason: 'playlist_fetch_failed',
        detail: err instanceof Error ? err.message : String(err)
      }
    }

    const parsed = parseM3u8(text, currentUrl)
    if (parsed.kind === 'master') {
      if (!parsed.bestVariant) {
        return { ok: false, canceled: false, reason: 'no_variants', detail: 'Empty master playlist' }
      }
      if (parsed.hasExternalAudioForBest) {
        return {
          ok: false,
          canceled: false,
          reason: 'separate_audio_rendition',
          detail: 'Master playlist uses separate external audio rendition'
        }
      }
      currentUrl = parsed.bestVariant.url
      continue
    }

    if (!parsed.supported) {
      return {
        ok: false,
        canceled: false,
        reason: parsed.reason,
        detail: parsed.detail
      }
    }

    return { ok: true, media: parsed }
  }

  return {
    ok: false,
    canceled: false,
    reason: 'master_redirect_limit',
    detail: 'Too many nested master playlists'
  }
}

async function cleanTempFilesInCacheDir(cacheDir: string): Promise<number> {
  const entries = await fs.readdir(cacheDir, { withFileTypes: true }).catch(() => [])
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.tmp')) continue
    try {
      await fs.unlink(join(cacheDir, entry.name))
      removed++
    } catch {
      /* ignore */
    }
  }
  return removed
}

async function unlinkIfExists(targetPath: string): Promise<boolean> {
  try {
    await fs.unlink(targetPath)
    return true
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code
    if (code === 'ENOENT') return false
    return false
  }
}

async function readValidMeta(metaPath: string): Promise<HlsCacheMeta | null> {
  try {
    const raw = await fs.readFile(metaPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<HlsCacheMeta>
    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.cacheKey === 'string' &&
      typeof parsed.segmentCount === 'number' &&
      typeof parsed.hasInitMap === 'boolean' &&
      (parsed.outExt === 'mp4' || parsed.outExt === 'mp3') &&
      (parsed.segmentExt === 'ts' || parsed.segmentExt === 'm4s')
    ) {
      return parsed as HlsCacheMeta
    }
    return null
  } catch {
    return null
  }
}

async function writeFileAtomic(targetPath: string, data: Buffer | string): Promise<void> {
  const tmpPath = `${targetPath}.tmp`
  await fs.writeFile(tmpPath, data)
  await renameWithOverwrite(tmpPath, targetPath)
}

async function renameWithOverwrite(srcPath: string, destPath: string): Promise<void> {
  try {
    await fs.rename(srcPath, destPath)
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code
    if (code === 'EEXIST' || code === 'EPERM' || code === 'EBUSY') {
      await fs.unlink(destPath).catch(() => {})
      await fs.rename(srcPath, destPath)
      return
    }
    throw err
  }
}

/**
 * Generate a plain local VOD M3U8 playlist referencing cached local segments without any encryption tags.
 */
export function buildLocalVodPlaylist(media: Extract<ParsedMediaPlaylist, { supported: true }>): string {
  const maxDur = media.segments.reduce((m, s) => Math.max(m, s.duration), 1)
  const targetDuration = Math.max(1, Math.ceil(maxDur))
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD'
  ]
  if (media.initSegmentUrl) {
    lines.push('#EXT-X-MAP:URI="init.mp4"')
  }
  for (const seg of media.segments) {
    if (seg.discontinuity) {
      lines.push('#EXT-X-DISCONTINUITY')
    }
    const dur = Number.isFinite(seg.duration) && seg.duration > 0 ? seg.duration : 1
    lines.push(`#EXTINF:${dur.toFixed(6)},`)
    lines.push(formatSegmentFilename(seg.index, media.segmentExt))
  }
  lines.push('#EXT-X-ENDLIST')
  return `${lines.join('\n')}\n`
}

async function defaultMergeRunner(params: HlsMergeParams): Promise<HlsMergeResult> {
  if (params.signal?.aborted) {
    return { code: null, stderr: '', canceled: true }
  }

  return await new Promise<HlsMergeResult>((resolve, reject) => {
    let stderr = ''
    let settled = false
    let canceled = false

    let child: ChildProcess
    try {
      child = spawnManaged(params.ffmpegPath, params.args, {
        cwd: params.cwd,
        windowsHide: true
      })
    } catch (err) {
      reject(err)
      return
    }

    params.onSpawn?.(child)

    const onAbort = () => {
      canceled = true
      killProcessTree(child)
    }
    params.signal?.addEventListener('abort', onAbort, { once: true })

    const cleanup = () => {
      params.signal?.removeEventListener('abort', onAbort)
      params.onSpawn?.(null)
    }

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-8000)
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ code, stderr, canceled })
    })
  })
}

function decryptAes128Segment(ciphertext: Buffer, key: Buffer, iv: Buffer): Buffer {
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error(`Invalid AES-128 ciphertext length: ${ciphertext.length}`)
  }
  const decipher = createDecipheriv('aes-128-cbc', key, iv)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/**
 * Download an HLS stream using multi-connection segment workers, AES-128-CBC decryption,
 * `.hls-cache` segment-level resume, and local ffmpeg lossless remuxing.
 */
export async function downloadHlsConcurrent(
  req: HlsDownloadRequest,
  callbacks: HlsDownloadCallbacks,
  deps: HlsDownloaderDeps
): Promise<HlsDownloadResult> {
  const localize = deps.localize || defaultLocalize
  const fetchImpl: HlsFetchLike =
    deps.fetchImpl ||
    ((url, init) => globalThis.fetch(url, init) as unknown as Promise<HlsFetchResponse>)
  const timeoutMs = req.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const retryDelays = req.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
  const maxConcurrency = clampConcurrency(req.concurrency)
  const signal = deps.signal

  const outExt: 'mp4' | 'mp3' = req.isAudioOnly ? 'mp3' : 'mp4'
  const safeTitle = sanitizeHlsFileName(req.title)
  const outPath = resolvePath(req.savePath, `${safeTitle}.${outExt}`)
  const cacheKey = computeHlsCacheKey(req.title, outExt, req.m3u8Url)
  const cacheRoot = resolvePath(req.savePath, HLS_CACHE_DIR_NAME)
  const cacheDir = resolvePath(cacheRoot, cacheKey)

  const resolvedPlaylist = await resolveSupportedMediaPlaylist(req, fetchImpl, timeoutMs, signal)
  if (!resolvedPlaylist.ok) {
    if (resolvedPlaylist.canceled) {
      callbacks.onCanceled?.({ id: req.id, removed: 0 })
      return { status: 'canceled', removed: 0 }
    }
    if ('expiredStatus' in resolvedPlaylist) {
      const expiredMsg = localize(
        '分片链接已过期或被拒绝（HTTP 401/403），已保留已下载分片，请点击「重试」重新嗅探后继续下载',
        'Segment link expired or was rejected (HTTP 401/403). Downloaded segments have been kept; click Retry to re-sniff and continue.'
      )
      callbacks.onError?.({ id: req.id, error: expiredMsg })
      callbacks.onComplete?.({ id: req.id, code: 1, error: expiredMsg })
      return {
        status: 'error',
        error: expiredMsg,
        cacheDir,
        cachePreserved: true,
        httpStatus: resolvedPlaylist.expiredStatus
      }
    }
    return {
      status: 'fallback',
      fallback: true,
      reason: resolvedPlaylist.reason,
      detail: resolvedPlaylist.detail
    }
  }

  const media = resolvedPlaylist.media
  const metaPath = join(cacheDir, 'meta.json')

  const existingMeta = await readValidMeta(metaPath)
  const metaMatches =
    existingMeta !== null &&
    existingMeta.segmentCount === media.segments.length &&
    existingMeta.hasInitMap === Boolean(media.initSegmentUrl) &&
    existingMeta.outExt === outExt &&
    existingMeta.segmentExt === media.segmentExt

  if (!metaMatches) {
    await fs.rm(cacheDir, { recursive: true, force: true }).catch(() => {})
  }

  await fs.mkdir(cacheDir, { recursive: true })
  await cleanTempFilesInCacheDir(cacheDir)

  const nextMeta: HlsCacheMeta = {
    version: 1,
    cacheKey,
    title: req.title,
    safeTitle,
    outExt,
    outPath,
    stablePlaylistPath: stripUrlQuery(req.m3u8Url),
    segmentCount: media.segments.length,
    segmentExt: media.segmentExt,
    hasInitMap: Boolean(media.initSegmentUrl),
    updatedAt: new Date().toISOString()
  }
  await writeFileAtomic(metaPath, JSON.stringify(nextMeta, null, 2))

  let preexistingBytes = 0
  let sessionNewBytes = 0
  let resumedSegments = 0
  let downloadedSegments = 0
  let completedCount = 0

  let needInit = false
  const initPath = join(cacheDir, 'init.mp4')
  if (media.initSegmentUrl) {
    const initStat = await fs.stat(initPath).catch(() => null)
    if (initStat && initStat.isFile() && initStat.size > 0) {
      preexistingBytes += initStat.size
    } else {
      needInit = true
    }
  }

  const pendingSegments: HlsSegment[] = []
  for (const seg of media.segments) {
    const segPath = join(cacheDir, formatSegmentFilename(seg.index, media.segmentExt))
    const st = await fs.stat(segPath).catch(() => null)
    if (st && st.isFile() && st.size > 0) {
      preexistingBytes += st.size
      completedCount++
      resumedSegments++
    } else {
      pendingSegments.push(seg)
    }
  }

  const totalSegments = media.segments.length
  let lastProgressAt = 0
  let lastSpeedSampleAt = Date.now()
  let lastSpeedSampleBytes = 0
  let smoothedBps = 0
  let lastSpeedText = ''
  let lastSpeedMb = 0

  const emitProgress = (force: boolean, override?: Partial<HlsProgressPayload>) => {
    const now = Date.now()
    if (!force && now - lastProgressAt < PROGRESS_INTERVAL_MS) return
    lastProgressAt = now

    const downloadedBytes = preexistingBytes + sessionNewBytes
    const estimatedTotalBytes =
      completedCount >= 3
        ? Math.max(downloadedBytes, Math.round((downloadedBytes / completedCount) * totalSegments))
        : 0

    // Compute transfer speed solely from bytes downloaded in the current session so
    // skipping pre-existing cached segments never inflates reported network speed.
    const dtMs = now - lastSpeedSampleAt
    if (sessionNewBytes > lastSpeedSampleBytes && dtMs >= 100) {
      const instBps = ((sessionNewBytes - lastSpeedSampleBytes) * 1000) / dtMs
      smoothedBps = smoothedBps > 0 ? smoothedBps * 0.6 + instBps * 0.4 : instBps
      lastSpeedSampleBytes = sessionNewBytes
      lastSpeedSampleAt = now
      const formatted = formatBytesPerSec(smoothedBps)
      lastSpeedText = formatted.text
      lastSpeedMb = formatted.mbPerSec
    }

    const percent = Math.min(95, Math.max(0, Math.round((completedCount / totalSegments) * 95)))
    callbacks.onProgress?.({
      id: req.id,
      log: localize(
        `分片下载中 ${completedCount}/${totalSegments}`,
        `Downloading segments ${completedCount}/${totalSegments}`
      ),
      percent,
      totalSize: estimatedTotalBytes > 0 ? formatSizeText(estimatedTotalBytes, localize) : localize('计算中...', 'Calculating...'),
      downloadedSize: downloadedBytes > 0 ? formatSizeText(downloadedBytes, localize) : '0.0 MB',
      speed: lastSpeedText || undefined,
      speedMb: lastSpeedMb,
      ...override
    })
  }

  if (resumedSegments > 0) {
    emitProgress(true, {
      log: localize(
        `已恢复 ${resumedSegments}/${totalSegments} 个缓存分片`,
        `Resumed ${resumedSegments}/${totalSegments} cached segments`
      )
    })
  }

  const workerAc = new AbortController()
  const onExternalAbortForWorkers = () => workerAc.abort()
  signal?.addEventListener('abort', onExternalAbortForWorkers, { once: true })

  const keyCache = new Map<string, Promise<Buffer>>()
  let effectiveConcurrency = maxConcurrency
  let consecutiveSuccesses = 0
  let throttleUntil = 0

  const onRateLimited = () => {
    const floor = maxConcurrency > 1 ? 2 : 1
    effectiveConcurrency = Math.max(floor, Math.floor(effectiveConcurrency / 2))
    consecutiveSuccesses = 0
    throttleUntil = Math.max(throttleUntil, Date.now() + 800)
  }

  const onTransferSuccess = () => {
    consecutiveSuccesses++
    if (effectiveConcurrency < maxConcurrency && consecutiveSuccesses >= 24) {
      effectiveConcurrency = Math.min(maxConcurrency, effectiveConcurrency + 1)
      consecutiveSuccesses = 0
    }
  }

  const fetchBufferWithRetries = async (
    targetUrl: string,
    verifyContentLength: boolean
  ): Promise<Buffer> => {
    const maxAttempts = retryDelays.length + 1
    let lastError: unknown = null

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (workerAc.signal.aborted || signal?.aborted) {
        throw new DownloadAbortedError()
      }

      const waitThrottleMs = throttleUntil - Date.now()
      if (waitThrottleMs > 0) {
        await sleepAbortable(waitThrottleMs, workerAc.signal)
      }

      try {
        const res = await fetchWithTimeout(
          fetchImpl,
          targetUrl,
          buildHlsRequestHeaders(req, targetUrl),
          timeoutMs,
          workerAc.signal
        )

        if (!res.ok) {
          if (res.status === 429 || res.status === 503) {
            onRateLimited()
          }
          throw new HttpStatusError(res.status, `HTTP ${res.status} for ${targetUrl}`)
        }

        const rawBuf = Buffer.from(await res.arrayBuffer())
        if (rawBuf.length === 0) {
          throw new Error(`Empty response body for ${targetUrl}`)
        }

        if (verifyContentLength) {
          const contentEncoding = (res.headers.get('content-encoding') || '').trim().toLowerCase()
          const rawLen = res.headers.get('content-length')
          const expectedLen = rawLen ? Number.parseInt(rawLen, 10) : NaN
          if (!contentEncoding && Number.isFinite(expectedLen) && expectedLen > 0) {
            if (rawBuf.length !== expectedLen) {
              throw new Error(
                `Truncated segment body: got ${rawBuf.length} bytes, expected ${expectedLen}`
              )
            }
          }
        }

        onTransferSuccess()
        return rawBuf
      } catch (err) {
        if (err instanceof DownloadAbortedError || workerAc.signal.aborted || signal?.aborted) {
          throw new DownloadAbortedError()
        }
        lastError = err
        if (attempt < retryDelays.length) {
          const baseDelay = retryDelays[attempt]
          const jitter = Math.floor(Math.random() * Math.max(1, Math.round(baseDelay * 0.25)))
          await sleepAbortable(baseDelay + jitter, workerAc.signal)
        }
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  const getAesKey = (keyUri: string): Promise<Buffer> => {
    const existing = keyCache.get(keyUri)
    if (existing) return existing

    const pending = (async () => {
      const keyBuf = await fetchBufferWithRetries(keyUri, false)
      if (keyBuf.length !== 16) {
        throw new Error(`Invalid AES-128 key length (${keyBuf.length} bytes) from ${keyUri}`)
      }
      return keyBuf
    })().catch((err) => {
      keyCache.delete(keyUri)
      throw err
    })

    keyCache.set(keyUri, pending)
    return pending
  }

  const downloadOneSegment = async (seg: HlsSegment): Promise<void> => {
    const rawBuf = await fetchBufferWithRetries(seg.url, !seg.key)
    let finalBuf = rawBuf
    if (seg.key) {
      const keyBuf = await getAesKey(seg.key.uri)
      finalBuf = decryptAes128Segment(rawBuf, keyBuf, seg.key.iv)
      if (finalBuf.length === 0) {
        throw new Error(`Decrypted segment ${seg.index} is empty`)
      }
    }

    if (workerAc.signal.aborted || signal?.aborted) {
      throw new DownloadAbortedError()
    }

    const segPath = join(cacheDir, formatSegmentFilename(seg.index, media.segmentExt))
    await writeFileAtomic(segPath, finalBuf)
    sessionNewBytes += finalBuf.length
    downloadedSegments++
    completedCount++
    emitProgress(false)
  }

  let fatalError: unknown = null

  try {
    if (needInit && media.initSegmentUrl) {
      const initBuf = await fetchBufferWithRetries(media.initSegmentUrl, true)
      if (workerAc.signal.aborted || signal?.aborted) {
        throw new DownloadAbortedError()
      }
      await writeFileAtomic(initPath, initBuf)
      sessionNewBytes += initBuf.length
      emitProgress(false)
    }

    if (pendingSegments.length > 0) {
      let nextIdx = 0
      let activeWorkers = 0

      await new Promise<void>((resolve) => {
        const maybeResolve = () => {
          if (activeWorkers === 0 && (nextIdx >= pendingSegments.length || fatalError !== null || workerAc.signal.aborted)) {
            resolve()
          }
        }

        const schedule = () => {
          while (
            !fatalError &&
            !workerAc.signal.aborted &&
            activeWorkers < effectiveConcurrency &&
            nextIdx < pendingSegments.length
          ) {
            const seg = pendingSegments[nextIdx++]
            activeWorkers++
            downloadOneSegment(seg)
              .catch((err) => {
                if (!fatalError && !(err instanceof DownloadAbortedError)) {
                  fatalError = err
                  workerAc.abort()
                }
              })
              .finally(() => {
                activeWorkers--
                schedule()
                maybeResolve()
              })
          }
          maybeResolve()
        }

        schedule()
      })
    }
  } catch (err) {
    if (!(err instanceof DownloadAbortedError)) {
      fatalError = err
    }
  } finally {
    signal?.removeEventListener('abort', onExternalAbortForWorkers)
  }

  if (signal?.aborted) {
    const removed = await cleanTempFilesInCacheDir(cacheDir)
    callbacks.onCanceled?.({ id: req.id, removed })
    return { status: 'canceled', removed, cacheDir }
  }

  if (fatalError) {
    await cleanTempFilesInCacheDir(cacheDir)
    const httpStatus = fatalError instanceof HttpStatusError ? fatalError.status : undefined
    const errorMsg =
      httpStatus === 401 || httpStatus === 403
        ? localize(
            '分片链接已过期或被拒绝（HTTP 401/403），已保留已下载分片，请点击「重试」重新嗅探后继续下载',
            'Segment link expired or was rejected (HTTP 401/403). Downloaded segments have been kept; click Retry to re-sniff and continue.'
          )
        : fatalError instanceof Error
          ? fatalError.message
          : String(fatalError)

    callbacks.onError?.({ id: req.id, error: errorMsg })
    callbacks.onComplete?.({ id: req.id, code: 1, error: errorMsg })
    return {
      status: 'error',
      error: errorMsg,
      cacheDir,
      cachePreserved: true,
      httpStatus
    }
  }

  emitProgress(true, {
    percent: 99,
    log: localize('正在合并分片...', 'Merging segments...'),
    speed: undefined,
    speedMb: 0
  })

  const localPlaylistPath = join(cacheDir, 'local.m3u8')
  await fs.writeFile(localPlaylistPath, buildLocalVodPlaylist(media), 'utf8')
  await fs.mkdir(req.savePath, { recursive: true })

  const mergingPath = resolvePath(`${outPath}.merging.${outExt}`)
  await unlinkIfExists(mergingPath)

  const mergeArgs = [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-allowed_extensions',
    'ALL',
    '-protocol_whitelist',
    'file',
    '-i',
    'local.m3u8'
  ]
  if (req.isAudioOnly) {
    mergeArgs.push('-vn', '-c:a', 'libmp3lame', '-b:a', '192k')
  } else {
    mergeArgs.push('-c', 'copy', '-movflags', '+faststart')
  }
  mergeArgs.push(mergingPath)

  const mergeRunner = deps.mergeRunner || defaultMergeRunner
  let mergeResult: HlsMergeResult
  try {
    mergeResult = await mergeRunner({
      ffmpegPath: deps.ffmpegPath,
      args: mergeArgs,
      cwd: cacheDir,
      signal,
      onSpawn: callbacks.onMergeProcess
    })
  } catch (err) {
    await unlinkIfExists(mergingPath)
    if (signal?.aborted) {
      const removed = await cleanTempFilesInCacheDir(cacheDir)
      callbacks.onCanceled?.({ id: req.id, removed })
      return { status: 'canceled', removed, cacheDir }
    }
    const msg = localize(
      `无法启动 ffmpeg 合并: ${err instanceof Error ? err.message : String(err)}`,
      `Failed to start ffmpeg merge: ${err instanceof Error ? err.message : String(err)}`
    )
    callbacks.onError?.({ id: req.id, error: msg })
    callbacks.onComplete?.({ id: req.id, code: 1, error: msg })
    return { status: 'error', error: msg, cacheDir, cachePreserved: true }
  }

  if (mergeResult.canceled || signal?.aborted) {
    let removed = (await unlinkIfExists(mergingPath)) ? 1 : 0
    removed += await cleanTempFilesInCacheDir(cacheDir)
    callbacks.onCanceled?.({ id: req.id, removed })
    return { status: 'canceled', removed, cacheDir }
  }

  if (mergeResult.code !== 0) {
    await unlinkIfExists(mergingPath)
    const reason =
      mergeResult.stderr
        .split(/[\r\n]+/)
        .filter((l) => /error|invalid|failed|unable|could not/i.test(l))
        .slice(-3)
        .join(' ')
        .trim() ||
      localize(`ffmpeg 合并退出码 ${mergeResult.code}`, `ffmpeg merge exited with code ${mergeResult.code}`)
    callbacks.onError?.({ id: req.id, error: reason })
    callbacks.onComplete?.({ id: req.id, code: mergeResult.code ?? 1, error: reason })
    return { status: 'error', error: reason, cacheDir, cachePreserved: true }
  }

  await renameWithOverwrite(mergingPath, outPath)
  callbacks.onFile?.({ id: req.id, path: outPath })

  const expected = req.expectedDurationSec || 0
  if (expected > 0 && !req.isAudioOnly && deps.probeDuration) {
    const actual = await deps.probeDuration(outPath)
    if (actual > 0 && actual < expected * 0.95) {
      const msg = localize(
        `下载不完整：实际 ${formatDurationClock(actual)}，应为 ${formatDurationClock(expected)}。文件已保留，可点「重新下载」重试。`,
        `Incomplete download: got ${formatDurationClock(actual)}, expected ${formatDurationClock(expected)}. File kept for retry.`
      )
      callbacks.onError?.({ id: req.id, error: msg })
      callbacks.onComplete?.({ id: req.id, code: 1, error: msg })
      return { status: 'error', error: msg, cacheDir, cachePreserved: true }
    }
  }

  const finalBytes = preexistingBytes + sessionNewBytes
  callbacks.onProgress?.({
    id: req.id,
    log: localize('下载完成', 'Download completed'),
    percent: 100,
    totalSize: finalBytes > 0 ? formatSizeText(finalBytes, localize) : localize('计算中...', 'Calculating...'),
    downloadedSize: finalBytes > 0 ? formatSizeText(finalBytes, localize) : '0.0 MB',
    speed: undefined,
    speedMb: 0
  })
  callbacks.onComplete?.({ id: req.id, code: 0 })

  await fs.rm(cacheDir, { recursive: true, force: true }).catch(() => {})
  await fs.rmdir(cacheRoot).catch(() => {})

  return {
    status: 'completed',
    outPath,
    cacheDir,
    resumedSegments,
    downloadedSegments
  }
}

function normalizePathForCompare(p: string): string {
  const resolved = resolvePath(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isStrictChildDir(parentDir: string, childDir: string): boolean {
  const parentNorm = normalizePathForCompare(parentDir)
  const childNorm = normalizePathForCompare(childDir)
  const prefix = parentNorm.endsWith(sep) ? parentNorm : `${parentNorm}${sep}`
  return childNorm.startsWith(prefix) && childNorm.length > prefix.length
}

function normalizeTitleMatch(value: string): string {
  return String(value || '')
    .replace(/[<>:"/\\|?*｜：？＂＊＜＞⧸⧹\u0000-\u001F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function stripTempAndMediaExt(fileName: string): string {
  return fileName
    .replace(/\.merging\.(mp4|mp3)$/i, '')
    .replace(/\.part-frag\d+$/i, '')
    .replace(/\.(part|ytdl|temp)$/i, '')
    .replace(/\.(mp4|webm|mkv|m4a|mp3|opus|flv|ts|srt|vtt)$/i, '')
}

/**
 * Scan `<dir>/.hls-cache/*` directories and remove cache entries whose `meta.json`
 * matches any deleted file path or task title, strictly constrained inside `.hls-cache`.
 */
export async function cleanupHlsCacheEntries(params: {
  searchDirs: string[]
  targetPaths?: string[]
  titles?: string[]
}): Promise<number> {
  const uniqueDirs = Array.from(
    new Set(params.searchDirs.map((d) => String(d || '').trim()).filter(Boolean).map((d) => resolvePath(d)))
  )
  const normalizedTargetPaths = new Set<string>()
  const titleCandidates = new Set<string>()
  const normalizedTitleCandidates = new Set<string>()

  for (const rawTitle of params.titles || []) {
    const trimmed = String(rawTitle || '').trim()
    if (!trimmed) continue
    titleCandidates.add(sanitizeHlsFileName(trimmed))
    const norm = normalizeTitleMatch(trimmed)
    if (norm) normalizedTitleCandidates.add(norm)
  }

  for (const rawPath of params.targetPaths || []) {
    const cleaned = String(rawPath || '').trim()
    if (!cleaned) continue
    const resolved = resolvePath(cleaned)
    normalizedTargetPaths.add(normalizePathForCompare(resolved))
    const stripped = resolved
      .replace(/\.merging\.(mp4|mp3)$/i, '')
      .replace(/\.(part|ytdl|temp)$/i, '')
    normalizedTargetPaths.add(normalizePathForCompare(stripped))

    const stem = stripTempAndMediaExt(basename(resolved))
    if (stem) {
      titleCandidates.add(sanitizeHlsFileName(stem))
      const norm = normalizeTitleMatch(stem)
      if (norm) normalizedTitleCandidates.add(norm)
    }
  }

  let removedCount = 0

  for (const dir of uniqueDirs) {
    const cacheRoot = resolvePath(dir, HLS_CACHE_DIR_NAME)
    const rootStat = await fs.lstat(cacheRoot).catch(() => null)
    if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) continue

    const entries = await fs.readdir(cacheRoot, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (entry.name.includes('/') || entry.name.includes('\\') || entry.name.includes('..')) continue

      const entryDir = resolvePath(cacheRoot, entry.name)
      if (!isStrictChildDir(cacheRoot, entryDir)) continue

      const entryStat = await fs.lstat(entryDir).catch(() => null)
      if (!entryStat || !entryStat.isDirectory() || entryStat.isSymbolicLink()) continue

      const meta = await readValidMeta(join(entryDir, 'meta.json'))
      if (!meta) continue

      const metaOutNorm = meta.outPath ? normalizePathForCompare(meta.outPath) : ''
      const metaSafe = meta.safeTitle || sanitizeHlsFileName(meta.title || '')
      const metaNorm = normalizeTitleMatch(meta.title || metaSafe)

      const pathMatched = Boolean(metaOutNorm && normalizedTargetPaths.has(metaOutNorm))
      const safeTitleMatched = Boolean(metaSafe && titleCandidates.has(metaSafe))
      const normTitleMatched = Boolean(metaNorm && metaNorm.length >= 6 && normalizedTitleCandidates.has(metaNorm))

      if (pathMatched || safeTitleMatched || normTitleMatched) {
        await fs.rm(entryDir, { recursive: true, force: true }).catch(() => {})
        removedCount++
      }
    }

    await fs.rmdir(cacheRoot).catch(() => {})
  }

  return removedCount
}
