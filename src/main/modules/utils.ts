import { app } from 'electron'
import { spawnSync } from 'child_process'
import { chmodSync, existsSync } from 'fs'
import { join } from 'path'
import { getProxyArgsAsync, getProxyArgsSync } from './network-config'
import { getEffectiveWhisperModelDir } from './runtime-config'

export { getProxyArgsAsync }

function getPlatformBinSubdir(): string {
  if (process.platform === 'win32') return 'win-x64'
  if (process.platform === 'darwin') return 'darwin-arm64'
  return `${process.platform}-${process.arch}`
}

export const getBinaryPath = (binaryName: string): string => {
  const basePath = app.isPackaged
    ? join(process.resourcesPath, 'bin')
    : join(app.getAppPath(), 'resources', 'bin')
  const isWin = process.platform === 'win32'
  const fileName = `${binaryName}${isWin ? '.exe' : ''}`

  const platformCandidate = join(basePath, getPlatformBinSubdir(), fileName)
  if (existsSync(platformCandidate)) {
    return platformCandidate
  }
  return join(basePath, fileName)
}

/**
 * Ensures bundled binaries have executable permissions on POSIX platforms.
 */
export const ensureBinariesExecutable = (): void => {
  if (process.platform === 'win32') return

  const basePath = app.isPackaged
    ? join(process.resourcesPath, 'bin')
    : join(app.getAppPath(), 'resources', 'bin')
  const platformDir = join(basePath, getPlatformBinSubdir())
  const binaryNames = ['yt-dlp', 'ffmpeg', 'ffprobe', 'whisper-cli']

  for (const dir of [platformDir, basePath]) {
    for (const name of binaryNames) {
      const target = join(dir, name)
      if (!existsSync(target)) continue
      try {
        chmodSync(target, 0o755)
      } catch {
        /* ignore permission adjustment error */
      }
    }
  }
}

/** whisper 模型目录 — 支持自定义配置，默认放在 userData/whisper-models */
export const getModelDir = (): string => {
  return getEffectiveWhisperModelDir()
}

export const getProxyArgs = (): string[] => {
  return getProxyArgsSync()
}

let cachedJsRuntimeArgs: string[] | null = null

function canExecute(cmd: string): boolean {
  try {
    const res = spawnSync(cmd, ['--version'], {
      windowsHide: true,
      timeout: 1500,
      stdio: 'ignore'
    })
    return res.status === 0
  } catch {
    return false
  }
}

/**
 * Dynamically detects an available JS runtime for yt-dlp YouTube challenge solving.
 * Checks managed userData/runtimes first, then system PATH (deno -> node).
 * Returns [] if none are available rather than forcing a missing runtime.
 */
export const getJsRuntimeArgs = (forceRefresh = false): string[] => {
  if (cachedJsRuntimeArgs && !forceRefresh) {
    return [...cachedJsRuntimeArgs]
  }

  const isWin = process.platform === 'win32'
  try {
    const managedDir = join(app.getPath('userData'), 'runtimes')
    const managedDeno = join(managedDir, isWin ? 'deno.exe' : 'deno')
    if (existsSync(managedDeno) && canExecute(managedDeno)) {
      cachedJsRuntimeArgs = ['--js-runtimes', `deno:${managedDeno}`]
      return [...cachedJsRuntimeArgs]
    }
    const managedNode = join(managedDir, isWin ? 'node.exe' : 'node')
    if (existsSync(managedNode) && canExecute(managedNode)) {
      cachedJsRuntimeArgs = ['--js-runtimes', `node:${managedNode}`]
      return [...cachedJsRuntimeArgs]
    }
  } catch {
    /* ignore userData lookup failure */
  }

  if (canExecute('deno')) {
    cachedJsRuntimeArgs = ['--js-runtimes', 'deno']
    return [...cachedJsRuntimeArgs]
  }

  if (canExecute('node')) {
    cachedJsRuntimeArgs = ['--js-runtimes', 'node']
    return [...cachedJsRuntimeArgs]
  }

  cachedJsRuntimeArgs = []
  return []
}
