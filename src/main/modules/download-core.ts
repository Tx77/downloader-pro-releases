import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { createReadStream, createWriteStream } from 'fs'
import * as fs from 'fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'path'
import type { DownloadSourceMode } from '../../shared/runtime-types'

export interface PartMeta {
  source: DownloadSourceMode
  url: string
  etag?: string
  totalBytes?: number
  updatedAt: string
}

export class DownloadCanceledError extends Error {
  constructor(message = '下载已取消') {
    super(message)
    this.name = 'DownloadCanceledError'
  }
}

export interface DownloadTransferProgress {
  phase: 'downloading' | 'verifying'
  downloadedBytes: number
  totalBytes: number
  percent: number
  speedBytesPerSec: number
  etaSec: number | null
}

export type FetchLike = (
  input: string,
  init?: {
    headers?: Record<string, string>
    signal?: AbortSignal
    redirect?: 'follow' | 'error' | 'manual'
  }
) => Promise<Response>

export interface DownloadFileOptions {
  url: string
  destPath: string
  source: DownloadSourceMode
  expectedSha256: string
  expectedTotalBytes?: number
  fetchImpl?: FetchLike
  signal?: AbortSignal
  onProgress?: (progress: DownloadTransferProgress) => void
}

export function isPathStrictlyInside(targetPath: string, rootDir: string): boolean {
  const resolvedRoot = resolve(rootDir)
  const resolvedTarget = resolve(targetPath)
  const normRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot
  const normTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`
  return normTarget.startsWith(prefix) && normTarget.length > prefix.length
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolveHash(hash.digest('hex').toLowerCase()))
    stream.on('error', rejectHash)
  })
}

export async function verifyFileSha256(
  filePath: string,
  expectedSha256: string
): Promise<{ ok: boolean; actual: string }> {
  const normalizedExpected = String(expectedSha256 || '').trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(normalizedExpected)) {
    throw new Error('缺少有效的 SHA256 校验值，已拒绝未校验下载')
  }
  const actual = await computeFileSha256(filePath)
  return { ok: actual === normalizedExpected, actual }
}

async function safeUnlink(targetPath: string): Promise<void> {
  try {
    await fs.unlink(targetPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err
    }
  }
}

export async function prepareSingleSourcePart(
  partPath: string,
  metaPath: string,
  source: DownloadSourceMode,
  url: string
): Promise<{ resumeFrom: number; clearedStale: boolean }> {
  const partStat = await fs.stat(partPath).catch(() => null)
  if (!partStat || !partStat.isFile()) {
    await safeUnlink(metaPath).catch(() => {})
    return { resumeFrom: 0, clearedStale: false }
  }

  let validMeta = false
  try {
    const raw = await fs.readFile(metaPath, 'utf8')
    const meta = JSON.parse(raw) as Partial<PartMeta>
    if (meta.source === source && meta.url === url) {
      validMeta = true
    }
  } catch {
    validMeta = false
  }

  if (!validMeta || partStat.size <= 0) {
    await safeUnlink(partPath).catch(() => {})
    await safeUnlink(metaPath).catch(() => {})
    return { resumeFrom: 0, clearedStale: true }
  }

  return { resumeFrom: partStat.size, clearedStale: false }
}

async function writePartMeta(metaPath: string, meta: PartMeta): Promise<void> {
  await fs.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8')
}

async function moveFileAtomically(srcPath: string, destPath: string): Promise<void> {
  await fs.mkdir(dirname(destPath), { recursive: true })
  try {
    await fs.rename(srcPath, destPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'EEXIST' || code === 'EPERM' || code === 'EBUSY') {
      await safeUnlink(destPath).catch(() => {})
      await fs.rename(srcPath, destPath)
      return
    }
    if (code === 'EXDEV') {
      const tempSibling = `${destPath}.tmp.${process.pid}.${Date.now()}`
      await fs.copyFile(srcPath, tempSibling)
      await safeUnlink(srcPath)
      await fs.rename(tempSibling, destPath)
      return
    }
    throw err
  }
}

function parseContentRangeTotal(headerValue: string | null): number {
  if (!headerValue) return 0
  const match = headerValue.match(/\/(\d+)$/)
  if (!match) return 0
  const n = Number(match[1])
  return Number.isFinite(n) && n > 0 ? n : 0
}

export async function downloadFileWithResume(options: DownloadFileOptions): Promise<{
  destPath: string
  sha256: string
  bytes: number
  resumedFrom: number
  clearedStalePart: boolean
}> {
  const {
    url,
    destPath,
    source,
    expectedSha256,
    expectedTotalBytes = 0,
    fetchImpl = (input, init) => fetch(input, init),
    signal,
    onProgress
  } = options

  const normalizedExpected = String(expectedSha256 || '').trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(normalizedExpected)) {
    throw new Error('缺少有效 SHA256 校验值，拒绝执行在线下载')
  }

  await fs.mkdir(dirname(destPath), { recursive: true })

  const partPath = `${destPath}.part`
  const metaPath = `${destPath}.part.meta.json`

  const prep = await prepareSingleSourcePart(partPath, metaPath, source, url)
  let resumeFrom = prep.resumeFrom

  if (signal?.aborted) {
    throw new DownloadCanceledError()
  }

  const requestHeaders: Record<string, string> = {}
  if (resumeFrom > 0) {
    requestHeaders['Range'] = `bytes=${resumeFrom}-`
  }

  let response: Response
  try {
    response = await fetchImpl(url, {
      headers: requestHeaders,
      signal,
      redirect: 'follow'
    })
  } catch (err) {
    if (signal?.aborted || (err as Error)?.name === 'AbortError') {
      throw new DownloadCanceledError()
    }
    throw err
  }

  if (response.status === 416) {
    // Either already complete or stale offset; check SHA256 if size matches, else restart cleanly
    if (resumeFrom > 0 && (!expectedTotalBytes || resumeFrom === expectedTotalBytes)) {
      onProgress?.({
        phase: 'verifying',
        downloadedBytes: resumeFrom,
        totalBytes: resumeFrom,
        percent: 100,
        speedBytesPerSec: 0,
        etaSec: 0
      })
      const check = await verifyFileSha256(partPath, normalizedExpected)
      if (check.ok) {
        await moveFileAtomically(partPath, destPath)
        await safeUnlink(metaPath).catch(() => {})
        return {
          destPath,
          sha256: check.actual,
          bytes: resumeFrom,
          resumedFrom: resumeFrom,
          clearedStalePart: prep.clearedStale
        }
      }
    }
    await safeUnlink(partPath).catch(() => {})
    await safeUnlink(metaPath).catch(() => {})
    resumeFrom = 0
    response = await fetchImpl(url, {
      headers: {},
      signal,
      redirect: 'follow'
    })
  }

  if (!response.ok) {
    throw new Error(`下载失败 (HTTP ${response.status} ${response.statusText || ''})`.trim())
  }

  const isPartial = response.status === 206 && resumeFrom > 0
  if (!isPartial) {
    resumeFrom = 0
  }

  const contentLength = Number(response.headers.get('content-length') || 0)
  const contentRangeTotal = parseContentRangeTotal(response.headers.get('content-range'))
  const totalBytes =
    contentRangeTotal ||
    (isPartial && contentLength > 0 ? resumeFrom + contentLength : contentLength) ||
    expectedTotalBytes

  const etag = response.headers.get('etag') || undefined
  await writePartMeta(metaPath, {
    source,
    url,
    etag,
    totalBytes: totalBytes || undefined,
    updatedAt: new Date().toISOString()
  })

  if (!response.body) {
    throw new Error('响应体为空，无法写入文件')
  }

  let downloadedBytes = resumeFrom
  const startedAt = Date.now()
  let lastReportAt = 0
  let lastSpeedSampleAt = startedAt
  let lastSpeedSampleBytes = downloadedBytes
  let currentSpeed = 0

  const emitProgress = (force = false) => {
    const now = Date.now()
    if (!force && now - lastReportAt < 150) return
    lastReportAt = now

    const dtMs = now - lastSpeedSampleAt
    if (dtMs >= 350) {
      currentSpeed = Math.max(0, ((downloadedBytes - lastSpeedSampleBytes) * 1000) / dtMs)
      lastSpeedSampleAt = now
      lastSpeedSampleBytes = downloadedBytes
    } else if (now - startedAt > 0 && currentSpeed === 0) {
      currentSpeed = Math.max(0, ((downloadedBytes - resumeFrom) * 1000) / (now - startedAt))
    }

    const percent =
      totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0
    const etaSec =
      totalBytes > 0 && currentSpeed > 0
        ? Math.max(0, Math.ceil((totalBytes - downloadedBytes) / currentSpeed))
        : null

    onProgress?.({
      phase: 'downloading',
      downloadedBytes,
      totalBytes,
      percent,
      speedBytesPerSec: Math.round(currentSpeed),
      etaSec
    })
  }

  const writeStream = createWriteStream(partPath, {
    flags: isPartial ? 'a' : 'w'
  })

  const closeStream = () =>
    new Promise<void>((res, rej) => {
      writeStream.end(() => res())
      writeStream.on('error', rej)
    })

  const reader = response.body.getReader()
  const onAbort = () => {
    void reader.cancel().catch(() => {})
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    emitProgress(true)
    while (true) {
      if (signal?.aborted) {
        throw new DownloadCanceledError()
      }
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue

      const canContinue = writeStream.write(value)
      downloadedBytes += value.byteLength
      if (!canContinue) {
        await new Promise<void>((res, rej) => {
          writeStream.once('drain', res)
          writeStream.once('error', rej)
        })
      }
      emitProgress(false)
    }
    await closeStream()
  } catch (err) {
    try {
      writeStream.destroy()
    } catch {
      /* noop */
    }
    if (signal?.aborted || (err as Error)?.name === 'AbortError' || err instanceof DownloadCanceledError) {
      throw new DownloadCanceledError()
    }
    throw err
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }

  onProgress?.({
    phase: 'verifying',
    downloadedBytes,
    totalBytes: totalBytes || downloadedBytes,
    percent: 100,
    speedBytesPerSec: 0,
    etaSec: 0
  })

  const verify = await verifyFileSha256(partPath, normalizedExpected)
  if (!verify.ok) {
    await safeUnlink(partPath).catch(() => {})
    await safeUnlink(metaPath).catch(() => {})
    throw new Error(
      `SHA256 校验失败，已清理损坏的临时文件。\n预期: ${normalizedExpected}\n实际: ${verify.actual}`
    )
  }

  await moveFileAtomically(partPath, destPath)
  await safeUnlink(metaPath).catch(() => {})

  return {
    destPath,
    sha256: verify.actual,
    bytes: downloadedBytes,
    resumedFrom: resumeFrom,
    clearedStalePart: prep.clearedStale
  }
}

export function validateArchiveEntries(
  entries: string[],
  destDir: string
): { ok: true } | { ok: false; unsafeEntry: string } {
  const resolvedDest = resolve(destDir)
  const normDest = process.platform === 'win32' ? resolvedDest.toLowerCase() : resolvedDest
  const destPrefix = normDest.endsWith(sep) ? normDest : `${normDest}${sep}`

  for (const rawEntry of entries) {
    const entry = String(rawEntry || '').replace(/\r?\n/g, '').trim()
    if (!entry) continue
    if (entry.includes('\0')) {
      return { ok: false, unsafeEntry: entry }
    }
    if (isAbsolute(entry) || entry.startsWith('/') || entry.startsWith('\\') || /^[a-zA-Z]:/.test(entry)) {
      return { ok: false, unsafeEntry: entry }
    }
    const parts = entry.split(/[/\\]+/)
    if (parts.includes('..')) {
      return { ok: false, unsafeEntry: entry }
    }
    const resolvedEntry = resolve(resolvedDest, entry)
    const normEntry = process.platform === 'win32' ? resolvedEntry.toLowerCase() : resolvedEntry
    if (normEntry !== normDest && !normEntry.startsWith(destPrefix)) {
      return { ok: false, unsafeEntry: entry }
    }
  }
  return { ok: true }
}

function runSubprocessCollect(command: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveProc, rejectProc) => {
    const child = spawn(command, args, { windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d) => {
      stdout += d.toString()
    })
    child.stderr?.on('data', (d) => {
      stderr += d.toString()
    })
    child.on('error', rejectProc)
    child.on('close', (code) => {
      resolveProc({ code: code ?? -1, stdout, stderr })
    })
  })
}

async function listZipEntries(zipPath: string): Promise<string[]> {
  const tarList = await runSubprocessCollect('tar', ['-tf', zipPath]).catch(() => null)
  if (tarList && tarList.code === 0) {
    return tarList.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  }

  if (process.platform === 'win32') {
    const escaped = zipPath.replace(/'/g, "''")
    const ps = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      `$zip = [System.IO.Compression.ZipFile]::OpenRead('${escaped}');`,
      'try { $zip.Entries | ForEach-Object { $_.FullName } } finally { $zip.Dispose() }'
    ].join(' ')
    const psList = await runSubprocessCollect('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      ps
    ])
    if (psList.code === 0) {
      return psList.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    }
    throw new Error(`无法读取压缩包目录: ${psList.stderr || tarList?.stderr || 'unknown error'}`)
  }

  throw new Error(`无法读取压缩包目录: ${tarList?.stderr || 'tar failed'}`)
}

async function extractZipToStaging(zipPath: string, stagingDir: string): Promise<void> {
  const tarExtract = await runSubprocessCollect('tar', ['-xf', zipPath, '-C', stagingDir]).catch(
    () => null
  )
  if (tarExtract && tarExtract.code === 0) return

  if (process.platform === 'win32') {
    const escapedZip = zipPath.replace(/'/g, "''")
    const escapedDest = stagingDir.replace(/'/g, "''")
    const ps = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      `[System.IO.Compression.ZipFile]::ExtractToDirectory('${escapedZip}', '${escapedDest}')`
    ].join(' ')
    const psRes = await runSubprocessCollect('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      ps
    ])
    if (psRes.code === 0) return
    throw new Error(`压缩包解压失败: ${psRes.stderr || tarExtract?.stderr || 'unknown error'}`)
  }

  throw new Error(`压缩包解压失败: ${tarExtract?.stderr || 'tar failed'}`)
}

async function copyDirContents(srcDir: string, destDir: string): Promise<void> {
  await fs.mkdir(destDir, { recursive: true })
  const entries = await fs.readdir(srcDir, { withFileTypes: true })
  for (const entry of entries) {
    const srcPath = join(srcDir, entry.name)
    const dstPath = join(destDir, entry.name)
    if (entry.isDirectory()) {
      await copyDirContents(srcPath, dstPath)
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, dstPath)
    }
  }
}

export async function extractZipSafely(
  zipPath: string,
  destDir: string,
  options: { cleanDest?: boolean } = {}
): Promise<void> {
  const entries = await listZipEntries(zipPath)
  const check = validateArchiveEntries(entries, destDir)
  if (!check.ok) {
    throw new Error(`压缩包存在不安全路径 (Zip-Slip 拦截): ${check.unsafeEntry}`)
  }

  const stagingDir = `${resolve(destDir)}.extracting.${process.pid}.${Date.now()}`
  await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
  await fs.mkdir(stagingDir, { recursive: true })

  try {
    await extractZipToStaging(zipPath, stagingDir)
    if (options.cleanDest) {
      await fs.rm(destDir, { recursive: true, force: true }).catch(() => {})
    }
    await copyDirContents(stagingDir, destDir)
  } finally {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
  }
}
