import { createHash } from 'crypto'
import { createWriteStream } from 'fs'
import { type FileHandle, open, stat, unlink } from 'fs/promises'
import { request as httpRequest, type IncomingMessage } from 'http'
import { request as httpsRequest } from 'https'
import {
  DEFAULT_DELTA_CONFIG,
  type DeltaConfig,
  type DeltaOperation,
  type DeltaPlan,
  type DeltaRange,
  sanitizeUpdaterUrl
} from './blockmap'
import { computeFileSha512Base64 } from './updater-cache'

export type UpdaterFetchLike = (
  input: string,
  init?: {
    method?: string
    headers?: Record<string, string>
    signal?: AbortSignal
    redirect?: 'follow' | 'manual'
  }
) => Promise<Response>

export type DeltaFallbackCode =
  | 'blockmap_unavailable'
  | 'blockmap_invalid'
  | 'range_not_supported'
  | 'range_invalid'
  | 'range_failed'
  | 'sha512_mismatch'
  | 'cache_corrupted'
  | 'too_many_ranges'
  | 'low_savings'

export class DeltaFallbackError extends Error {
  readonly code: DeltaFallbackCode
  constructor(code: DeltaFallbackCode, message: string) {
    super(sanitizeUpdaterUrl(message))
    this.name = 'DeltaFallbackError'
    this.code = code
  }
}

export interface ProgressSample {
  transferred: number
  total: number
  bytesPerSecond: number
  percent: number
  etaSeconds: number | null
}

class SpeedTracker {
  private samples: Array<{ at: number; bytes: number }> = []
  private lastEmit = 0

  record(transferred: number, total: number, force = false): ProgressSample | null {
    const now = Date.now()
    this.samples.push({ at: now, bytes: transferred })
    const cutoff = now - 3_000
    while (this.samples.length > 2 && this.samples[0].at < cutoff) {
      this.samples.shift()
    }
    if (!force && now - this.lastEmit < 150) return null
    this.lastEmit = now

    const first = this.samples[0]
    const dtSec = Math.max(0.2, (now - first.at) / 1000)
    const dBytes = Math.max(0, transferred - first.bytes)
    const bytesPerSecond = dBytes / dtSec
    const percent = total > 0 ? Math.min(99, Math.round((transferred / total) * 100)) : 0
    const etaSeconds =
      total > 0 && bytesPerSecond > 1024
        ? Math.max(1, Math.round((total - transferred) / bytesPerSecond))
        : null

    return { transferred, total, bytesPerSecond, percent, etaSeconds }
  }
}

function assertNotHttpsDowngrade(prevUrl: string, nextUrl: string): void {
  const prev = new URL(prevUrl)
  const next = new URL(nextUrl)
  if (prev.protocol === 'https:' && next.protocol === 'http:') {
    throw new Error('Blocked unsafe HTTPS to HTTP redirect')
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError'
}

function createAbortError(message = 'Update download cancelled'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function requestWithRedirects(
  initialUrl: string,
  options: {
    headers?: Record<string, string>
    timeoutMs: number
    signal?: AbortSignal
    userAgent?: string
    maxRedirects?: number
  },
  onResponse: (res: IncomingMessage, finalUrl: string) => void,
  onError: (err: Error) => void
): void {
  const maxRedirects = options.maxRedirects ?? 8

  const attempt = (currentUrl: string, hops: number): void => {
    if (options.signal?.aborted) {
      onError(createAbortError())
      return
    }
    const parsed = new URL(currentUrl)
    const client = parsed.protocol === 'https:' ? httpsRequest : httpRequest
    const headers: Record<string, string> = {
      'User-Agent': options.userAgent || 'DownloaderPro-Updater',
      'Accept-Encoding': 'identity',
      ...(options.headers || {})
    }

    let settled = false
    const req = client(
      currentUrl,
      { method: 'GET', headers },
      (res) => {
        if (settled) {
          res.resume()
          return
        }
        const status = res.statusCode || 0
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume()
          if (hops >= maxRedirects) {
            settled = true
            cleanup()
            onError(new Error('Too many redirects while downloading update'))
            return
          }
          try {
            const nextUrl = new URL(res.headers.location, currentUrl).toString()
            assertNotHttpsDowngrade(currentUrl, nextUrl)
            cleanup()
            attempt(nextUrl, hops + 1)
          } catch (err) {
            settled = true
            cleanup()
            onError(err instanceof Error ? err : new Error(String(err)))
          }
          return
        }

        settled = true
        cleanup()
        onResponse(res, currentUrl)
      }
    )

    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      req.destroy(createAbortError())
      onError(createAbortError())
    }

    const cleanup = (): void => {
      options.signal?.removeEventListener('abort', onAbort)
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })
    req.setTimeout(options.timeoutMs, () => {
      if (settled) return
      settled = true
      cleanup()
      req.destroy(new Error('Update network request timed out'))
      onError(new Error('Update network request timed out'))
    })
    req.on('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      onError(err)
    })
    req.end()
  }

  attempt(initialUrl, 0)
}

export async function fetchBuffer(
  url: string,
  opts?: {
    timeoutMs?: number
    maxBytes?: number
    signal?: AbortSignal
    userAgent?: string
    accept?: string
    fetchImpl?: UpdaterFetchLike
  }
): Promise<{ buffer: Buffer; finalUrl: string }> {
  const timeoutMs = opts?.timeoutMs ?? 20_000
  const maxBytes = opts?.maxBytes ?? 16 * 1024 * 1024

  if (opts?.fetchImpl) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('Update network request timed out')), timeoutMs)
    const onParentAbort = (): void => controller.abort(opts.signal?.reason || createAbortError())
    opts.signal?.addEventListener('abort', onParentAbort, { once: true })
    try {
      const res = await opts.fetchImpl(url, {
        method: 'GET',
        headers: {
          'User-Agent': opts.userAgent || 'DownloaderPro-Updater',
          ...(opts.accept ? { Accept: opts.accept } : {})
        },
        signal: controller.signal,
        redirect: 'follow'
      })
      if (res.status >= 400) {
        throw new Error(`HTTP ${res.status} while fetching ${sanitizeUpdaterUrl(res.url || url)}`)
      }
      const arr = Buffer.from(await res.arrayBuffer())
      if (arr.length > maxBytes) {
        throw new Error(`Response exceeded max size (${maxBytes} bytes)`)
      }
      return { buffer: arr, finalUrl: res.url || url }
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onParentAbort)
    }
  }

  return new Promise((resolve, reject) => {
    requestWithRedirects(
      url,
      {
        timeoutMs,
        signal: opts?.signal,
        userAgent: opts?.userAgent,
        headers: opts?.accept ? { Accept: opts.accept } : undefined
      },
      (res, finalUrl) => {
        const status = res.statusCode || 0
        if (status >= 400) {
          res.resume()
          reject(new Error(`HTTP ${status} while fetching ${sanitizeUpdaterUrl(finalUrl)}`))
          return
        }
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total > maxBytes) {
            res.destroy(new Error(`Response exceeded max size (${maxBytes} bytes)`))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => resolve({ buffer: Buffer.concat(chunks), finalUrl }))
        res.on('error', reject)
      },
      reject
    )
  })
}

export async function resolveRedirectTarget(
  url: string,
  opts?: {
    timeoutMs?: number
    signal?: AbortSignal
    userAgent?: string
    fetchImpl?: UpdaterFetchLike
  }
): Promise<string> {
  const timeoutMs = opts?.timeoutMs ?? 20_000
  if (opts?.fetchImpl) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('HEAD request timed out')), timeoutMs)
    const onParentAbort = (): void => controller.abort(opts.signal?.reason || createAbortError())
    opts.signal?.addEventListener('abort', onParentAbort, { once: true })
    try {
      const res = await opts.fetchImpl(url, {
        method: 'HEAD',
        headers: {
          'User-Agent': opts.userAgent || 'DownloaderPro-Updater',
          'Accept-Encoding': 'identity'
        },
        signal: controller.signal,
        redirect: 'follow'
      })
      return res.url || url
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onParentAbort)
    }
  }

  const maxRedirects = 8
  const probe = (currentUrl: string, hops: number): Promise<string> =>
    new Promise((resolve, reject) => {
      if (opts?.signal?.aborted) {
        reject(createAbortError())
        return
      }
      const parsed = new URL(currentUrl)
      const client = parsed.protocol === 'https:' ? httpsRequest : httpRequest
      const req = client(
        currentUrl,
        {
          method: 'HEAD',
          headers: {
            'User-Agent': opts?.userAgent || 'DownloaderPro-Updater',
            'Accept-Encoding': 'identity'
          }
        },
        (res) => {
          res.resume()
          const status = res.statusCode || 0
          if (status >= 300 && status < 400 && res.headers.location) {
            if (hops >= maxRedirects) {
              reject(new Error('Too many redirects resolving asset URL'))
              return
            }
            try {
              const nextUrl = new URL(res.headers.location, currentUrl).toString()
              assertNotHttpsDowngrade(currentUrl, nextUrl)
              void probe(nextUrl, hops + 1).then(resolve, reject)
            } catch (err) {
              reject(err)
            }
            return
          }
          resolve(currentUrl)
        }
      )
      const onAbort = (): void => {
        req.destroy(createAbortError())
        reject(createAbortError())
      }
      opts?.signal?.addEventListener('abort', onAbort, { once: true })
      req.setTimeout(timeoutMs, () => req.destroy(new Error('HEAD request timed out')))
      req.on('error', (err) => {
        opts?.signal?.removeEventListener('abort', onAbort)
        reject(err)
      })
      req.on('close', () => opts?.signal?.removeEventListener('abort', onAbort))
      req.end()
    })

  return probe(url, 0)
}

function linkDeadlineSignal(
  parentSignal: AbortSignal | undefined,
  deadlineMs: number
): { signal: AbortSignal; cleanup: () => void; timedOut: () => boolean } {
  const controller = new AbortController()
  let didTimeout = false
  const timer = setTimeout(() => {
    didTimeout = true
    controller.abort(new Error('Update download exceeded overall deadline'))
  }, deadlineMs)

  const onParentAbort = (): void => {
    controller.abort(parentSignal?.reason || createAbortError())
  }
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort()
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
  }

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    cleanup: () => {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', onParentAbort)
    }
  }
}

export async function downloadFullFile(params: {
  url: string
  destTmpPath: string
  expectedSize?: number
  expectedSha512?: string
  signal?: AbortSignal
  userAgent?: string
  fetchImpl?: UpdaterFetchLike
  onProgress?: (sample: ProgressSample) => void
  onStageChange?: (stage: 'downloading' | 'verifying') => void
  config?: DeltaConfig
}): Promise<{ size: number; sha512: string }> {
  const cfg = params.config || DEFAULT_DELTA_CONFIG
  const deadline = linkDeadlineSignal(params.signal, cfg.overallDeadlineMs)
  const tracker = new SpeedTracker()

  try {
    params.onStageChange?.('downloading')

    if (params.fetchImpl) {
      const res = await params.fetchImpl(params.url, {
        method: 'GET',
        headers: {
          'User-Agent': params.userAgent || 'DownloaderPro-Updater',
          'Accept-Encoding': 'identity'
        },
        signal: deadline.signal,
        redirect: 'follow'
      })
      if (res.status >= 400 || !res.body) {
        throw new Error(`Installer download failed (HTTP ${res.status})`)
      }
      const headerLen = parseInt(String(res.headers.get('content-length') || '0'), 10) || 0
      const total = params.expectedSize && params.expectedSize > 0 ? params.expectedSize : headerLen
      const hash = createHash('sha512')
      const ws = createWriteStream(params.destTmpPath)
      const reader = res.body.getReader()
      let transferred = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          const buf = Buffer.from(value)
          transferred += buf.length
          hash.update(buf)
          if (!ws.write(buf)) {
            await new Promise<void>((resolveWrite, rejectWrite) => {
              ws.once('drain', resolveWrite)
              ws.once('error', rejectWrite)
            })
          }
          const sample = tracker.record(transferred, total)
          if (sample) params.onProgress?.(sample)
        }
        await new Promise<void>((resolveEnd, rejectEnd) => {
          ws.end(resolveEnd)
          ws.on('error', rejectEnd)
        })
      } finally {
        ws.destroy()
      }

      params.onStageChange?.('verifying')
      const sha512 = hash.digest('base64')
      if (params.expectedSize && params.expectedSize > 0 && transferred !== params.expectedSize) {
        throw new Error(
          `Downloaded size (${transferred}) does not match expected size (${params.expectedSize})`
        )
      }
      if (params.expectedSha512 && sha512 !== params.expectedSha512) {
        throw new Error('SHA-512 verification failed after full download')
      }
      return { size: transferred, sha512 }
    }

    const result = await new Promise<{ size: number; sha512: string }>((resolve, reject) => {
      let fileStream: ReturnType<typeof createWriteStream> | null = null
      let settled = false
      const fail = (err: unknown): void => {
        if (settled) return
        settled = true
        if (fileStream) {
          fileStream.destroy()
        }
        reject(err instanceof Error ? err : new Error(String(err)))
      }

      requestWithRedirects(
        params.url,
        {
          timeoutMs: cfg.idleTimeoutMs,
          signal: deadline.signal,
          userAgent: params.userAgent
        },
        (res) => {
          const status = res.statusCode || 0
          if (status >= 400) {
            res.resume()
            fail(new Error(`Installer download failed (HTTP ${status})`))
            return
          }
          const headerLen = parseInt(String(res.headers['content-length'] || '0'), 10) || 0
          const total = params.expectedSize && params.expectedSize > 0 ? params.expectedSize : headerLen
          let transferred = 0
          const hash = createHash('sha512')
          fileStream = createWriteStream(params.destTmpPath)

          const onAbort = (): void => {
            res.destroy(createAbortError())
            fail(deadline.timedOut() ? new Error('Download timed out') : createAbortError())
          }
          deadline.signal.addEventListener('abort', onAbort, { once: true })

          res.on('data', (chunk: Buffer) => {
            transferred += chunk.length
            hash.update(chunk)
            const sample = tracker.record(transferred, total)
            if (sample) params.onProgress?.(sample)
          })
          res.pipe(fileStream)
          fileStream.on('finish', () => {
            deadline.signal.removeEventListener('abort', onAbort)
            fileStream?.close(() => {
              if (settled) return
              settled = true
              params.onStageChange?.('verifying')
              const sha512 = hash.digest('base64')
              if (params.expectedSize && params.expectedSize > 0 && transferred !== params.expectedSize) {
                reject(
                  new Error(
                    `Downloaded size (${transferred}) does not match expected size (${params.expectedSize})`
                  )
                )
                return
              }
              if (params.expectedSha512 && sha512 !== params.expectedSha512) {
                reject(new Error('SHA-512 verification failed after full download'))
                return
              }
              resolve({ size: transferred, sha512 })
            })
          })
          fileStream.on('error', (err) => {
            deadline.signal.removeEventListener('abort', onAbort)
            fail(err)
          })
          res.on('error', (err) => {
            deadline.signal.removeEventListener('abort', onAbort)
            fail(err)
          })
        },
        fail
      )
    })
    return result
  } catch (err) {
    await unlink(params.destTmpPath).catch(() => {})
    if (isAbortError(err) && !deadline.timedOut()) {
      throw err
    }
    if (deadline.timedOut()) {
      throw new Error('Full download exceeded 10-minute deadline')
    }
    throw err
  } finally {
    deadline.cleanup()
  }
}

function parseContentRange(
  header: string | undefined,
  expectedStart: number,
  expectedEndExclusive: number
): boolean {
  if (!header) return false
  const match = header.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i)
  if (!match) return false
  const start = parseInt(match[1], 10)
  const endInclusive = parseInt(match[2], 10)
  return start === expectedStart && endInclusive === expectedEndExclusive - 1
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(createAbortError())
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(createAbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function writeAllAtOffset(
  fileHandle: FileHandle,
  chunk: Buffer,
  offset: number
): Promise<void> {
  let written = 0
  while (written < chunk.length) {
    const res = await fileHandle.write(chunk, written, chunk.length - written, offset + written)
    if (res.bytesWritten <= 0) {
      throw new Error(`Short write to temporary update file at offset ${offset + written}`)
    }
    written += res.bytesWritten
  }
}

async function fetchRangeToFile(params: {
  url: string
  range: DeltaRange
  fileHandle: FileHandle
  timeoutMs: number
  signal: AbortSignal
  userAgent?: string
  fetchImpl?: UpdaterFetchLike
  onBytes: (n: number) => void
}): Promise<{ statusCode: number }> {
  const expectedLen = params.range.end - params.range.start
  const rangeHeader = `bytes=${params.range.start}-${params.range.end - 1}`

  if (params.fetchImpl) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('Range request timed out')), params.timeoutMs)
    const onAbort = (): void => controller.abort(params.signal.reason || createAbortError())
    params.signal.addEventListener('abort', onAbort, { once: true })
    try {
      const res = await params.fetchImpl(params.url, {
        method: 'GET',
        headers: {
          'User-Agent': params.userAgent || 'DownloaderPro-Updater',
          'Accept-Encoding': 'identity',
          Range: rangeHeader
        },
        signal: controller.signal,
        redirect: 'follow'
      })
      const status = res.status
      if (status === 200) {
        throw new DeltaFallbackError('range_not_supported', 'Server ignored Range request and returned HTTP 200')
      }
      if (status === 401 || status === 403) {
        const authErr = new Error(`HTTP ${status}`) as Error & { statusCode?: number }
        authErr.statusCode = status
        throw authErr
      }
      if (status !== 206 || !res.body) {
        throw new Error(`Unexpected HTTP ${status} for range ${rangeHeader}`)
      }
      const contentRange = res.headers.get('content-range') || undefined
      if (!parseContentRange(contentRange, params.range.start, params.range.end)) {
        throw new DeltaFallbackError(
          'range_invalid',
          `Invalid Content-Range "${contentRange || 'missing'}" for ${rangeHeader}`
        )
      }
      let received = 0
      let writeOffset = params.range.start
      const reader = res.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const buf = Buffer.from(value)
        received += buf.length
        if (received > expectedLen) {
          throw new DeltaFallbackError('range_invalid', `Range ${rangeHeader} returned more bytes than requested`)
        }
        await writeAllAtOffset(params.fileHandle, buf, writeOffset)
        writeOffset += buf.length
        params.onBytes(buf.length)
      }
      if (received !== expectedLen) {
        throw new Error(`Range ${rangeHeader} truncated (${received}/${expectedLen} bytes)`)
      }
      return { statusCode: status }
    } finally {
      clearTimeout(timer)
      params.signal.removeEventListener('abort', onAbort)
    }
  }

  return new Promise((resolve, reject) => {
    let settled = false
    let terminating = false
    let ended = false
    let currentIo: Promise<void> = Promise.resolve()
    let writeQueue: Promise<void> = Promise.resolve()
    let activeRes: IncomingMessage | null = null

    const finishReject = (err: unknown): void => {
      if (settled) return
      terminating = true
      const finalErr = err instanceof Error ? err : new Error(String(err))
      void currentIo
        .catch(() => {})
        .finally(() => {
          if (settled) return
          settled = true
          params.signal.removeEventListener('abort', onAbort)
          reject(finalErr)
        })
    }

    const onAbort = (): void => {
      terminating = true
      activeRes?.destroy()
      finishReject(createAbortError())
    }

    if (params.signal.aborted) {
      reject(createAbortError())
      return
    }
    params.signal.addEventListener('abort', onAbort, { once: true })

    requestWithRedirects(
      params.url,
      {
        timeoutMs: params.timeoutMs,
        signal: params.signal,
        userAgent: params.userAgent,
        headers: { Range: rangeHeader }
      },
      (res) => {
        activeRes = res
        const status = res.statusCode || 0
        if (status === 200) {
          res.destroy()
          finishReject(
            new DeltaFallbackError(
              'range_not_supported',
              `Server ignored Range request and returned HTTP 200`
            )
          )
          return
        }
        if (status === 401 || status === 403) {
          res.resume()
          const authErr = new Error(`HTTP ${status}`) as Error & { statusCode?: number }
          authErr.statusCode = status
          finishReject(authErr)
          return
        }
        if (status !== 206) {
          res.resume()
          finishReject(new Error(`Unexpected HTTP ${status} for range ${rangeHeader}`))
          return
        }
        const contentRange = Array.isArray(res.headers['content-range'])
          ? res.headers['content-range'][0]
          : res.headers['content-range']
        if (!parseContentRange(contentRange, params.range.start, params.range.end)) {
          res.destroy()
          finishReject(
            new DeltaFallbackError(
              'range_invalid',
              `Invalid Content-Range "${contentRange || 'missing'}" for ${rangeHeader}`
            )
          )
          return
        }

        let received = 0
        let writeOffset = params.range.start
        let pendingWrites = 0

        res.on('data', (chunk: Buffer) => {
          if (terminating || settled) return
          if (params.signal.aborted) {
            res.destroy()
            finishReject(createAbortError())
            return
          }
          received += chunk.length
          if (received > expectedLen) {
            res.destroy()
            finishReject(
              new DeltaFallbackError(
                'range_invalid',
                `Range ${rangeHeader} returned more bytes than requested`
              )
            )
            return
          }
          const offset = writeOffset
          writeOffset += chunk.length
          pendingWrites++
          res.pause()
          const ioTask = writeQueue.then(async () => {
            if (terminating || params.signal.aborted) return
            const io = writeAllAtOffset(params.fileHandle, chunk, offset)
            currentIo = io
            await io
            params.onBytes(chunk.length)
          })
          writeQueue = ioTask
            .catch((err) => {
              if (!terminating) {
                res.destroy()
                finishReject(err)
              }
            })
            .finally(() => {
              pendingWrites--
              if (!terminating && !settled && pendingWrites === 0 && !res.destroyed) {
                res.resume()
              }
            })
        })

        res.on('end', () => {
          ended = true
          if (terminating || settled) return
          void writeQueue
            .then(() => {
              if (terminating || settled) return
              if (received !== expectedLen) {
                finishReject(
                  new Error(`Range ${rangeHeader} truncated (${received}/${expectedLen} bytes)`)
                )
                return
              }
              settled = true
              params.signal.removeEventListener('abort', onAbort)
              resolve({ statusCode: status })
            })
            .catch(finishReject)
        })

        res.on('error', (err) => {
          finishReject(err)
        })

        res.on('close', () => {
          if (!ended && !terminating && !settled) {
            finishReject(
              params.signal.aborted
                ? createAbortError()
                : new Error(`Range ${rangeHeader} stream closed prematurely`)
            )
          }
        })
      },
      finishReject
    )
  })
}

export async function downloadDeltaFile(params: {
  url: string
  oldZipPath: string
  plan: DeltaPlan
  destTmpPath: string
  expectedSize: number
  expectedSha512: string
  signal?: AbortSignal
  userAgent?: string
  fetchImpl?: UpdaterFetchLike
  onProgress?: (sample: ProgressSample) => void
  onStageChange?: (stage: 'downloading' | 'verifying') => void
  config?: DeltaConfig
}): Promise<{ size: number; sha512: string }> {
  const cfg = params.config || DEFAULT_DELTA_CONFIG
  if (params.plan.shouldFallbackToFull) {
    throw new DeltaFallbackError(
      params.plan.fallbackReasonCode || 'low_savings',
      params.plan.fallbackReason || 'Delta download skipped in favor of full download'
    )
  }

  const deadline = linkDeadlineSignal(params.signal, cfg.overallDeadlineMs)
  const tracker = new SpeedTracker()
  let oldFh: Awaited<ReturnType<typeof open>> | null = null
  let newFh: Awaited<ReturnType<typeof open>> | null = null

  try {
    params.onStageChange?.('downloading')
    oldFh = await open(params.oldZipPath, 'r')
    newFh = await open(params.destTmpPath, 'w+')

    const copyBuf = Buffer.allocUnsafe(256 * 1024)
    for (const op of params.plan.operations) {
      if (op.kind !== 'copy') continue
      let remaining = op.oldEnd - op.oldStart
      let readPos = op.oldStart
      let writePos = op.newStart
      while (remaining > 0) {
        if (deadline.signal.aborted) {
          throw deadline.timedOut()
            ? new DeltaFallbackError('range_failed', 'Delta assembly exceeded deadline')
            : createAbortError()
        }
        const toRead = Math.min(remaining, copyBuf.length)
        const { bytesRead } = await oldFh.read(copyBuf, 0, toRead, readPos)
        if (bytesRead !== toRead) {
          throw new DeltaFallbackError('cache_corrupted', 'Unexpected EOF reading cached base zip')
        }
        await newFh.write(copyBuf, 0, bytesRead, writePos)
        readPos += bytesRead
        writePos += bytesRead
        remaining -= bytesRead
      }
    }

    let activeUrl = await resolveRedirectTarget(params.url, {
      timeoutMs: cfg.idleTimeoutMs,
      signal: deadline.signal,
      userAgent: params.userAgent,
      fetchImpl: params.fetchImpl
    }).catch(() => params.url)

    let downloadedBytes = 0
    const dlOps = params.plan.operations.filter(
      (op): op is Extract<DeltaOperation, { kind: 'download' }> => op.kind === 'download'
    )

    const workerAbort = new AbortController()
    const onDeadlineAbort = (): void => {
      workerAbort.abort(deadline.signal.reason || createAbortError())
    }
    if (deadline.signal.aborted) {
      onDeadlineAbort()
    } else {
      deadline.signal.addEventListener('abort', onDeadlineAbort, { once: true })
    }

    let firstError: unknown = null
    const recordFatalError = (err: unknown): void => {
      if (firstError === null) {
        firstError = err
        workerAbort.abort(err instanceof Error ? err : new Error(String(err)))
      }
    }

    let cursor = 0
    const workerCount = Math.min(cfg.concurrency, Math.max(1, dlOps.length))
    const workers = Array.from({ length: workerCount }, async () => {
      try {
        while (!workerAbort.signal.aborted && cursor < dlOps.length) {
          const idx = cursor++
          const op = dlOps[idx]
          let lastErr: unknown = null
          let completed = false

          for (let attempt = 0; attempt <= cfg.maxRetries; attempt++) {
            if (workerAbort.signal.aborted) {
              throw deadline.timedOut()
                ? new DeltaFallbackError('range_failed', 'Delta download exceeded deadline')
                : createAbortError()
            }
            let attemptBytes = 0
            try {
              await fetchRangeToFile({
                url: activeUrl,
                range: { start: op.start, end: op.end },
                fileHandle: newFh!,
                timeoutMs: cfg.idleTimeoutMs,
                signal: workerAbort.signal,
                userAgent: params.userAgent,
                fetchImpl: params.fetchImpl,
                onBytes: (n) => {
                  attemptBytes += n
                  downloadedBytes += n
                  const sample = tracker.record(downloadedBytes, params.plan.downloadBytes)
                  if (sample) params.onProgress?.(sample)
                }
              })
              completed = true
              break
            } catch (err) {
              downloadedBytes = Math.max(0, downloadedBytes - attemptBytes)
              lastErr = err
              if (isAbortError(err)) throw err
              if (err instanceof DeltaFallbackError) throw err

              const statusCode = (err as { statusCode?: number })?.statusCode
              if ((statusCode === 401 || statusCode === 403) && attempt === 0) {
                activeUrl = await resolveRedirectTarget(params.url, {
                  timeoutMs: cfg.idleTimeoutMs,
                  signal: workerAbort.signal,
                  userAgent: params.userAgent,
                  fetchImpl: params.fetchImpl
                }).catch(() => params.url)
              }
              if (attempt < cfg.maxRetries) {
                const backoffMs = 500 * Math.pow(2, attempt)
                await sleepAbortable(backoffMs, workerAbort.signal)
              }
            }
          }

          if (!completed) {
            throw new DeltaFallbackError(
              'range_failed',
              `Range ${op.start}-${op.end - 1} failed after retries: ${
                lastErr instanceof Error ? lastErr.message : String(lastErr)
              }`
            )
          }
        }
      } catch (err) {
        recordFatalError(err)
      }
    })

    try {
      await Promise.allSettled(workers)
    } finally {
      deadline.signal.removeEventListener('abort', onDeadlineAbort)
    }

    if (firstError !== null) {
      if (deadline.timedOut()) {
        throw new DeltaFallbackError('range_failed', 'Delta download exceeded deadline')
      }
      throw firstError
    }
    if (deadline.signal.aborted) {
      throw deadline.timedOut()
        ? new DeltaFallbackError('range_failed', 'Delta download exceeded deadline')
        : createAbortError()
    }

    const finalSample = tracker.record(params.plan.downloadBytes, params.plan.downloadBytes, true)
    if (finalSample) {
      params.onProgress?.({ ...finalSample, percent: 100 })
    }

    await newFh.close()
    newFh = null
    await oldFh.close()
    oldFh = null

    params.onStageChange?.('verifying')
    const st = await stat(params.destTmpPath)
    if (st.size !== params.expectedSize) {
      throw new DeltaFallbackError(
        'sha512_mismatch',
        `Assembled zip size (${st.size}) does not match expected (${params.expectedSize})`
      )
    }

    const actualSha = await computeFileSha512Base64(params.destTmpPath)
    if (actualSha !== params.expectedSha512) {
      throw new DeltaFallbackError(
        'sha512_mismatch',
        'Assembled zip SHA-512 checksum did not match release manifest'
      )
    }

    return { size: st.size, sha512: actualSha }
  } catch (err) {
    if (newFh) await newFh.close().catch(() => {})
    if (oldFh) await oldFh.close().catch(() => {})
    await unlink(params.destTmpPath).catch(() => {})
    throw err
  } finally {
    if (newFh) await newFh.close().catch(() => {})
    if (oldFh) await oldFh.close().catch(() => {})
    deadline.cleanup()
  }
}
