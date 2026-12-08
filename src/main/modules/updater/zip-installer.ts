import { execFile, spawn } from 'child_process'
import { existsSync } from 'fs'
import { mkdir, readdir, rename, rm } from 'fs/promises'
import { join } from 'path'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

function createAbortError(message = 'Update extraction cancelled'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function runDittoExtract(zipPath: string, extractDir: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError())
      return
    }
    const child = spawn('/usr/bin/ditto', ['-xk', zipPath, extractDir], {
      stdio: ['ignore', 'ignore', 'pipe']
    })
    let stderr = ''
    let settled = false
    let aborted = false
    let killTimer: ReturnType<typeof setTimeout> | null = null

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })

    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort)
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
    }

    const onAbort = (): void => {
      if (aborted || settled) return
      aborted = true
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, 2_000)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(aborted || signal?.aborted ? createAbortError() : err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      if (aborted || signal?.aborted) {
        reject(createAbortError())
        return
      }
      if (code === 0) resolve()
      else reject(new Error(`ditto extraction failed (exit ${code}): ${stderr.trim()}`))
    })
  })
}

async function findAppBundle(rootDir: string): Promise<string | null> {
  const entries = await readdir(rootDir, { withFileTypes: true })
  const direct = entries.find((e) => e.isDirectory() && e.name.endsWith('.app'))
  if (direct) return join(rootDir, direct.name)
  return null
}

async function readPlistKey(plistPath: string, key: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('/usr/bin/defaults', ['read', plistPath, key], {
      timeout: 10_000
    })
    return stdout.trim() || null
  } catch {
    return null
  }
}

export async function verifyExtractedMacApp(
  appPath: string,
  expectedVersion: string,
  expectedArch: string
): Promise<void> {
  const infoPlist = join(appPath, 'Contents', 'Info.plist')
  if (!existsSync(infoPlist)) {
    throw new Error('Extracted bundle is missing Contents/Info.plist')
  }

  const bundleVersion = await readPlistKey(infoPlist, 'CFBundleShortVersionString')
  if (bundleVersion !== expectedVersion) {
    throw new Error(
      `Extracted app version (${bundleVersion || 'unknown'}) does not match expected (${expectedVersion})`
    )
  }

  const executableName = (await readPlistKey(infoPlist, 'CFBundleExecutable')) || 'Downloader Pro'
  const executablePath = join(appPath, 'Contents', 'MacOS', executableName)
  if (!existsSync(executablePath)) {
    throw new Error(`Extracted app executable not found: ${executableName}`)
  }

  const { stdout: archsOut } = await execFileAsync('/usr/bin/lipo', ['-archs', executablePath], {
    timeout: 10_000
  })
  const archList = archsOut.trim().split(/\s+/).filter(Boolean)
  if (!archList.includes(expectedArch)) {
    throw new Error(
      `Extracted app architectures (${archList.join(', ')}) do not include ${expectedArch}`
    )
  }

  await execFileAsync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], {
    timeout: 30_000
  })
}

export async function cleanupStaleExtracts(targetParentDir: string): Promise<void> {
  if (!existsSync(targetParentDir)) return
  const entries = await readdir(targetParentDir, { withFileTypes: true }).catch(() => [])
  await Promise.all(
    entries
      .filter((e) => e.isDirectory() && /^DownloaderPro-.*\.extract-.*\.tmp$/.test(e.name))
      .map((e) => rm(join(targetParentDir, e.name), { recursive: true, force: true }).catch(() => {}))
  )
}

export async function extractAndVerifyMacApp(params: {
  zipPath: string
  targetParentDir: string
  version: string
  expectedArch: string
  signal?: AbortSignal
}): Promise<string> {
  await mkdir(params.targetParentDir, { recursive: true })
  const tmpExtractDir = join(
    params.targetParentDir,
    `DownloaderPro-${params.version}.extract-${process.pid}-${Date.now()}.tmp`
  )
  const finalFolder = join(params.targetParentDir, `DownloaderPro-${params.version}`)

  try {
    await runDittoExtract(params.zipPath, tmpExtractDir, params.signal)
    if (params.signal?.aborted) {
      throw createAbortError()
    }
    const extractedApp = await findAppBundle(tmpExtractDir)
    if (!extractedApp) {
      throw new Error('No .app bundle found inside extracted update archive')
    }
    await verifyExtractedMacApp(extractedApp, params.version, params.expectedArch)
    if (params.signal?.aborted) {
      throw createAbortError()
    }

    if (existsSync(finalFolder)) {
      await rm(finalFolder, { recursive: true, force: true })
    }
    await rename(tmpExtractDir, finalFolder)

    const finalApp = await findAppBundle(finalFolder)
    if (!finalApp) {
      throw new Error('Extracted Downloader Pro.app missing after atomic rename')
    }
    return finalApp
  } catch (err) {
    await rm(tmpExtractDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}
