import { createHash } from 'crypto'
import { createReadStream, existsSync } from 'fs'
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  statfs,
  unlink,
  writeFile
} from 'fs/promises'
import { join, posix } from 'path'
import type { WindowsCacheDetail } from '../../../shared/updater-types'
import { type BlockMapV2, parseAndValidateBlockMap } from './blockmap'

export interface CachedPackageMeta {
  version: string
  arch: string
  fileName: string
  size: number
  sha512: string
  savedAt: string
}

export type BaseCacheInspectResult =
  | {
      status: 'hit'
      baseVersion: string
      baseZipPath: string
      blockMap: BlockMapV2
      meta: CachedPackageMeta
    }
  | {
      status: 'miss'
      baseVersion: null
    }
  | {
      status: 'corrupted'
      baseVersion: string | null
      reason: string
    }

const BASE_ZIP = 'base.zip'
const BASE_BLOCKMAP = 'base.zip.blockmap'
const BASE_META = 'base-meta.json'
const PENDING_ZIP = 'pending.zip'
const PENDING_BLOCKMAP = 'pending.zip.blockmap'
const PENDING_META = 'pending-meta.json'
const LOCK_FILE = 'updater.lock'
const LOCK_STALE_MS = 30 * 60 * 1000
const PENDING_STALE_MS = 14 * 24 * 60 * 60 * 1000

export function resolveMacUpdaterCacheDir(platform: string, homeDir: string): string | null {
  if (platform !== 'darwin') return null
  return posix.join(homeDir, 'Library', 'Caches', 'downloader-pro-updater')
}

export async function computeFileSha512Base64(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha512')
    const stream = createReadStream(filePath, { highWaterMark: 1024 * 1024 })
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('base64')))
  })
}

async function atomicWriteFile(targetPath: string, data: string | Buffer): Promise<void> {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmpPath, data)
  await rename(tmpPath, targetPath)
}

async function safeMoveFile(srcPath: string, destPath: string): Promise<void> {
  try {
    await rename(srcPath, destPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'EXDEV') {
      const tmpDest = `${destPath}.${process.pid}.${Date.now()}.tmp`
      await copyFile(srcPath, tmpDest)
      await rename(tmpDest, destPath)
      await unlink(srcPath).catch(() => {})
      return
    }
    throw err
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export async function acquireCacheLock(cacheDir: string): Promise<string> {
  await mkdir(cacheDir, { recursive: true })
  const lockPath = join(cacheDir, LOCK_FILE)
  const payload = JSON.stringify({ pid: process.pid, createdAt: Date.now() })

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(lockPath, payload, { flag: 'wx' })
      return lockPath
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
      let stale = false
      try {
        const raw = await readFile(lockPath, 'utf8')
        const info = JSON.parse(raw) as { pid?: number; createdAt?: number }
        const age = Date.now() - (info.createdAt || 0)
        if (!info.pid || !isPidAlive(info.pid) || age > LOCK_STALE_MS) {
          stale = true
        }
      } catch {
        stale = true
      }
      if (stale && attempt === 0) {
        await unlink(lockPath).catch(() => {})
        continue
      }
      throw new Error('Another Downloader Pro updater task is currently running.')
    }
  }
  throw new Error('Failed to acquire updater cache lock.')
}

export async function releaseCacheLock(lockPath: string | null): Promise<void> {
  if (!lockPath) return
  await unlink(lockPath).catch(() => {})
}

async function readMetaFile(metaPath: string): Promise<CachedPackageMeta | null> {
  if (!existsSync(metaPath)) return null
  const raw = await readFile(metaPath, 'utf8')
  const parsed = JSON.parse(raw) as Partial<CachedPackageMeta>
  if (
    typeof parsed.version !== 'string' ||
    typeof parsed.arch !== 'string' ||
    typeof parsed.fileName !== 'string' ||
    typeof parsed.size !== 'number' ||
    typeof parsed.sha512 !== 'string'
  ) {
    throw new Error('Invalid cache metadata format')
  }
  return {
    version: parsed.version,
    arch: parsed.arch,
    fileName: parsed.fileName,
    size: parsed.size,
    sha512: parsed.sha512,
    savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : new Date().toISOString()
  }
}

export async function clearBaseCache(cacheDir: string): Promise<void> {
  await Promise.all([
    unlink(join(cacheDir, BASE_ZIP)).catch(() => {}),
    unlink(join(cacheDir, BASE_BLOCKMAP)).catch(() => {}),
    unlink(join(cacheDir, BASE_META)).catch(() => {})
  ])
}

export async function clearPendingCache(cacheDir: string): Promise<void> {
  await Promise.all([
    unlink(join(cacheDir, PENDING_ZIP)).catch(() => {}),
    unlink(join(cacheDir, PENDING_BLOCKMAP)).catch(() => {}),
    unlink(join(cacheDir, PENDING_META)).catch(() => {})
  ])
}

export async function cleanupStaleTempFiles(cacheDir: string): Promise<void> {
  if (!existsSync(cacheDir)) return
  const entries = await readdir(cacheDir).catch(() => [])
  await Promise.all(
    entries
      .filter((name) => name.endsWith('.tmp'))
      .map((name) => unlink(join(cacheDir, name)).catch(() => {}))
  )
}

export async function prepareCacheOnStartup(
  cacheDir: string,
  currentVersion: string
): Promise<{ promoted: boolean }> {
  await mkdir(cacheDir, { recursive: true })
  await cleanupStaleTempFiles(cacheDir)

  const pendingMetaPath = join(cacheDir, PENDING_META)
  const pendingZipPath = join(cacheDir, PENDING_ZIP)
  const pendingBmPath = join(cacheDir, PENDING_BLOCKMAP)

  if (!existsSync(pendingMetaPath)) {
    if (existsSync(pendingZipPath) || existsSync(pendingBmPath)) {
      await clearPendingCache(cacheDir)
    }
    return { promoted: false }
  }

  let meta: CachedPackageMeta | null = null
  try {
    meta = await readMetaFile(pendingMetaPath)
  } catch {
    await clearPendingCache(cacheDir)
    return { promoted: false }
  }

  if (!meta) {
    await clearPendingCache(cacheDir)
    return { promoted: false }
  }

  if (meta.version === currentVersion) {
    try {
      if (!existsSync(pendingZipPath) || !existsSync(pendingBmPath)) {
        throw new Error('Missing pending zip or blockmap')
      }
      const st = await stat(pendingZipPath)
      if (st.size !== meta.size) {
        throw new Error('Pending zip size mismatch')
      }
      const actualSha = await computeFileSha512Base64(pendingZipPath)
      if (actualSha !== meta.sha512) {
        throw new Error('Pending zip sha512 mismatch')
      }
      const bmBuf = await readFile(pendingBmPath)
      parseAndValidateBlockMap(bmBuf, meta.size)

      await safeMoveFile(pendingZipPath, join(cacheDir, BASE_ZIP))
      await safeMoveFile(pendingBmPath, join(cacheDir, BASE_BLOCKMAP))
      await safeMoveFile(pendingMetaPath, join(cacheDir, BASE_META))
      return { promoted: true }
    } catch {
      await clearPendingCache(cacheDir)
      return { promoted: false }
    }
  }

  const savedTs = Date.parse(meta.savedAt)
  if (!Number.isFinite(savedTs) || Date.now() - savedTs > PENDING_STALE_MS) {
    await clearPendingCache(cacheDir)
  }
  return { promoted: false }
}

export async function inspectBaseCache(
  cacheDir: string,
  options?: { verifySha512?: boolean }
): Promise<BaseCacheInspectResult> {
  const baseZipPath = join(cacheDir, BASE_ZIP)
  const baseBmPath = join(cacheDir, BASE_BLOCKMAP)
  const baseMetaPath = join(cacheDir, BASE_META)

  const hasAny =
    existsSync(baseZipPath) || existsSync(baseBmPath) || existsSync(baseMetaPath)
  if (!hasAny) {
    return { status: 'miss', baseVersion: null }
  }

  let meta: CachedPackageMeta | null = null
  try {
    if (!existsSync(baseZipPath) || !existsSync(baseBmPath) || !existsSync(baseMetaPath)) {
      throw new Error('Incomplete cached base files')
    }
    meta = await readMetaFile(baseMetaPath)
    if (!meta) {
      throw new Error('Missing base metadata')
    }
    const st = await stat(baseZipPath)
    if (st.size !== meta.size) {
      throw new Error(`Cached base zip size mismatch (${st.size} != ${meta.size})`)
    }
    const bmBuf = await readFile(baseBmPath)
    const blockMap = parseAndValidateBlockMap(bmBuf, meta.size)
    if (options?.verifySha512) {
      const actualSha = await computeFileSha512Base64(baseZipPath)
      if (actualSha !== meta.sha512) {
        throw new Error('Cached base zip sha512 mismatch')
      }
    }
    return {
      status: 'hit',
      baseVersion: meta.version,
      baseZipPath,
      blockMap,
      meta
    }
  } catch (err) {
    await clearBaseCache(cacheDir)
    return {
      status: 'corrupted',
      baseVersion: meta?.version || null,
      reason: err instanceof Error ? err.message : String(err)
    }
  }
}

export async function savePendingCache(
  cacheDir: string,
  tempZipPath: string,
  blockMapBuffer: Buffer | null,
  meta: CachedPackageMeta
): Promise<string> {
  await mkdir(cacheDir, { recursive: true })
  const pendingZipPath = join(cacheDir, PENDING_ZIP)
  const pendingBmPath = join(cacheDir, PENDING_BLOCKMAP)
  const pendingMetaPath = join(cacheDir, PENDING_META)

  await safeMoveFile(tempZipPath, pendingZipPath)
  if (blockMapBuffer && blockMapBuffer.length > 0) {
    await atomicWriteFile(pendingBmPath, blockMapBuffer)
  } else {
    await unlink(pendingBmPath).catch(() => {})
  }
  await atomicWriteFile(pendingMetaPath, JSON.stringify(meta, null, 2))
  return pendingZipPath
}

export async function getPendingCacheIfValid(
  cacheDir: string,
  expectedVersion: string,
  expectedSha512: string
): Promise<string | null> {
  const pendingZipPath = join(cacheDir, PENDING_ZIP)
  const pendingMetaPath = join(cacheDir, PENDING_META)
  try {
    const meta = await readMetaFile(pendingMetaPath)
    if (!meta || meta.version !== expectedVersion || meta.sha512 !== expectedSha512) {
      return null
    }
    if (!existsSync(pendingZipPath)) return null
    const st = await stat(pendingZipPath)
    if (st.size !== meta.size) return null
    const sha = await computeFileSha512Base64(pendingZipPath)
    if (sha !== expectedSha512) return null
    return pendingZipPath
  } catch {
    return null
  }
}

export async function seedBaseCacheForTest(
  cacheDir: string,
  zipPath: string,
  blockMapBuffer: Buffer,
  meta: CachedPackageMeta
): Promise<void> {
  await mkdir(cacheDir, { recursive: true })
  await copyFile(zipPath, join(cacheDir, BASE_ZIP))
  await writeFile(join(cacheDir, BASE_BLOCKMAP), blockMapBuffer)
  await writeFile(join(cacheDir, BASE_META), JSON.stringify(meta, null, 2))
}

export async function checkDiskSpace(
  dirPath: string,
  requiredBytes: number
): Promise<{ ok: boolean; availableBytes: number }> {
  await mkdir(dirPath, { recursive: true })
  const info = await statfs(dirPath)
  const availableBytes = Number(info.bavail) * Number(info.bsize)
  return {
    ok: availableBytes >= requiredBytes,
    availableBytes
  }
}

export function inspectWindowsUpdaterCache(
  localAppDataDir: string | undefined,
  updaterCacheDirName = 'downloader-pro-updater'
): WindowsCacheDetail {
  if (!localAppDataDir) return 'none'
  const baseDir = join(localAppDataDir, updaterCacheDirName)
  const hasInstaller = existsSync(join(baseDir, 'installer.exe'))
  if (!hasInstaller) return 'none'
  const hasBlockMap = existsSync(join(baseDir, 'current.blockmap'))
  return hasBlockMap ? 'installer+blockmap' : 'installer-only'
}
