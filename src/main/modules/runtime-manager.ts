import { app, dialog, ipcMain, type BrowserWindow } from 'electron'
import { type ChildProcess, spawnSync } from 'child_process'
import { chmodSync, existsSync, statSync } from 'fs'
import * as fs from 'fs/promises'
import { basename, join, resolve } from 'path'
import {
  DENO_RUNTIME_CATALOG,
  WHISPER_MODEL_CATALOG,
  WHISPER_MODEL_MAP,
  WHISPER_VULKAN_WIN_X64
} from '../../shared/runtime-catalog'
import {
  WHISPER_MODEL_IDS,
  type DownloadSourceMode,
  type JsRuntimeStatus,
  type OcrEnvStatus,
  type OcrInstallEvent,
  type RuntimeCenterSnapshot,
  type RuntimeConfigState,
  type WhisperEnginePreference,
  type WhisperEngineStatus,
  type WhisperModelId,
  type WhisperModelStatus
} from '../../shared/runtime-types'
import {
  DownloadCanceledError,
  extractZipSafely,
  isPathStrictlyInside
} from './download-core'
import { runtimeDownloadManager } from './download-manager'
import { killProcessTree, spawnManaged } from './process-utils'
import {
  getDevWhisperModelDir,
  getEffectiveWhisperModelDir,
  getRuntimeConfig,
  updateRuntimeConfig
} from './runtime-config'
import { getBinaryPath, getJsRuntimeArgs } from './utils'
import { L } from './main-i18n'

const MIN_MODEL_BYTES = 10 * 1024 * 1024 // 10 MB

let activeOcrInstallProc: ChildProcess | null = null
let activeOcrInstallCanceled = false

function getManagedVulkanDir(): string {
  return join(app.getPath('userData'), 'whisper-engines', 'vulkan-win-x64')
}

function getManagedRuntimeDir(): string {
  return join(app.getPath('userData'), 'runtimes')
}

function getManagedOcrVenvDir(): string {
  return join(app.getPath('userData'), 'ocr-venv')
}

function getManagedOcrVenvPython(): string {
  const venvDir = getManagedOcrVenvDir()
  return process.platform === 'win32'
    ? join(venvDir, 'Scripts', 'python.exe')
    : join(venvDir, 'bin', 'python')
}

function getBaseBinDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'bin')
    : join(app.getAppPath(), 'resources', 'bin')
}

export function resolveWhisperModelPath(modelId: WhisperModelId): {
  path: string | null
  source: 'configured' | 'dev-fallback' | null
  expectedPath: string
} {
  const fileName = `ggml-${modelId}.bin`
  const configuredDir = getEffectiveWhisperModelDir()
  const expectedPath = join(configuredDir, fileName)

  if (existsSync(expectedPath)) {
    try {
      if (statSync(expectedPath).size >= MIN_MODEL_BYTES) {
        return { path: expectedPath, source: 'configured', expectedPath }
      }
    } catch {
      /* ignore */
    }
  }

  if (!app.isPackaged) {
    const devPath = join(getDevWhisperModelDir(), fileName)
    if (resolve(devPath) !== resolve(expectedPath) && existsSync(devPath)) {
      try {
        if (statSync(devPath).size >= MIN_MODEL_BYTES) {
          return { path: devPath, source: 'dev-fallback', expectedPath }
        }
      } catch {
        /* ignore */
      }
    }
  }

  return { path: null, source: null, expectedPath }
}

export function resolveWhisperBinaries(): {
  cpuPath: string | null
  gpuPath: string | null
  gpuMode: WhisperEngineStatus['gpuMode']
  preference: WhisperEnginePreference
  gpuArchiveConfigured: boolean
} {
  const cfg = getRuntimeConfig()
  const baseBin = getBaseBinDir()

  if (process.platform === 'darwin') {
    const metalCli = getBinaryPath('whisper-cli')
    const available = existsSync(metalCli)
    return {
      cpuPath: available ? metalCli : null,
      gpuPath: available ? metalCli : null,
      gpuMode: available ? 'metal-builtin' : 'none',
      preference: cfg.whisperEnginePreference,
      gpuArchiveConfigured: false
    }
  }

  // Windows x64: check managed Vulkan engine, dev flat Vulkan engine, and CPU engine
  const managedVulkanExe = join(getManagedVulkanDir(), 'whisper-cli.exe')
  const managedVulkanDll = join(getManagedVulkanDir(), 'ggml-vulkan.dll')
  const hasManagedVulkan = existsSync(managedVulkanExe) && existsSync(managedVulkanDll)

  const flatExe = join(baseBin, 'whisper-cli.exe')
  const flatVulkanDll = join(baseBin, 'ggml-vulkan.dll')
  const winSubdirExe = join(baseBin, 'win-x64', 'whisper-cli.exe')
  const winSubdirVulkanDll = join(baseBin, 'win-x64', 'ggml-vulkan.dll')
  const backupCpuExe = join(baseBin, 'backup-cpu', 'whisper-cli.exe')

  let gpuPath: string | null = null
  let gpuMode: WhisperEngineStatus['gpuMode'] = 'none'

  if (hasManagedVulkan) {
    gpuPath = managedVulkanExe
    gpuMode = 'vulkan-managed'
  } else if (!app.isPackaged && existsSync(flatExe) && existsSync(flatVulkanDll)) {
    gpuPath = flatExe
    gpuMode = 'vulkan-dev'
  } else if (!app.isPackaged && existsSync(winSubdirExe) && existsSync(winSubdirVulkanDll)) {
    gpuPath = winSubdirExe
    gpuMode = 'vulkan-dev'
  }

  let cpuPath: string | null = null
  if (existsSync(winSubdirExe) && !existsSync(winSubdirVulkanDll)) {
    cpuPath = winSubdirExe
  } else if (!app.isPackaged && existsSync(backupCpuExe)) {
    cpuPath = backupCpuExe
  } else if (existsSync(flatExe) && !existsSync(flatVulkanDll)) {
    cpuPath = flatExe
  } else if (existsSync(winSubdirExe)) {
    cpuPath = winSubdirExe
  } else if (existsSync(flatExe)) {
    cpuPath = flatExe
  }

  const resolvedVulkanInfo = getVulkanArchiveConfig()
  return {
    cpuPath,
    gpuPath,
    gpuMode,
    preference: cfg.whisperEnginePreference,
    gpuArchiveConfigured: Boolean(resolvedVulkanInfo.url && /^[0-9a-f]{64}$/i.test(resolvedVulkanInfo.sha256))
  }
}

export function getWhisperEngineStatus(): WhisperEngineStatus {
  const bins = resolveWhisperBinaries()
  let effectiveBackend: WhisperEngineStatus['effectiveBackend'] = 'missing'

  if (process.platform === 'darwin') {
    effectiveBackend = bins.gpuPath ? 'metal' : 'missing'
  } else if (bins.preference === 'cpu') {
    effectiveBackend = bins.cpuPath ? 'cpu' : 'missing'
  } else if (bins.gpuPath) {
    effectiveBackend = 'vulkan'
  } else if (bins.cpuPath) {
    effectiveBackend = 'cpu'
  }

  return {
    platform: process.platform,
    arch: process.arch,
    preference: bins.preference,
    cpuAvailable: Boolean(bins.cpuPath),
    cpuPath: bins.cpuPath,
    gpuMode: bins.gpuMode,
    gpuAvailable: Boolean(bins.gpuPath),
    gpuPath: bins.gpuPath,
    effectiveBackend,
    gpuDownloadSupported: process.platform === 'win32',
    gpuArchiveConfigured: bins.gpuArchiveConfigured
  }
}

export function getWhisperModelsStatus(): WhisperModelStatus[] {
  const cfg = getRuntimeConfig()
  const primaryDir = getEffectiveWhisperModelDir()

  return WHISPER_MODEL_CATALOG.map((item) => {
    const resolved = resolveWhisperModelPath(item.id)
    const partPath = join(primaryDir, `${item.fileName}.part`)
    let actualSizeBytes = 0
    if (resolved.path) {
      try {
        actualSizeBytes = statSync(resolved.path).size
      } catch {
        actualSizeBytes = 0
      }
    }
    let hasPartFile = false
    let partBytes = 0
    if (existsSync(partPath)) {
      try {
        partBytes = statSync(partPath).size
        hasPartFile = partBytes > 0
      } catch {
        hasPartFile = false
      }
    }
    return {
      id: item.id,
      installed: Boolean(resolved.path),
      path: resolved.path,
      source: resolved.source,
      actualSizeBytes,
      isDefault: cfg.defaultWhisperModel === item.id,
      hasPartFile,
      partBytes
    }
  })
}

function getVulkanArchiveConfig(): { url: string; mirrorUrl: string; sha256: string } {
  const envUrl = (process.env.DOWNLOADER_VULKAN_URL || '').trim()
  const envSha = (process.env.DOWNLOADER_VULKAN_SHA256 || '').trim().toLowerCase()
  if (envUrl && envSha) {
    return {
      url: envUrl,
      mirrorUrl: envUrl,
      sha256: envSha
    }
  }
  return {
    url: WHISPER_VULKAN_WIN_X64.officialUrl,
    mirrorUrl: WHISPER_VULKAN_WIN_X64.mirrorUrl,
    sha256: WHISPER_VULKAN_WIN_X64.sha256
  }
}

async function checkGgmlMagic(filePath: string): Promise<boolean> {
  const fh = await fs.open(filePath, 'r')
  try {
    const buf = Buffer.alloc(4)
    const { bytesRead } = await fh.read(buf, 0, 4, 0)
    if (bytesRead < 4) return false
    // GGML files use little-endian magic 0x67676d6c ('lmgg' bytes) or ASCII 'ggml' / 'ggjt'
    const ascii = buf.toString('ascii')
    return ascii === 'lmgg' || ascii === 'ggml' || ascii === 'tjgg' || ascii === 'ggjt'
  } finally {
    await fh.close()
  }
}

export async function downloadWhisperModel(
  mainWindow: BrowserWindow | null,
  modelId: WhisperModelId
): Promise<{ path: string; sha256: string; bytes: number }> {
  const item = WHISPER_MODEL_MAP[modelId]
  if (!item) throw new Error(L(`未知模型 ID: ${modelId}`, `Unknown model ID: ${modelId}`))

  const cfg = getRuntimeConfig()
  const url = cfg.downloadSource === 'mirror' ? item.mirrorUrl : item.officialUrl
  const destPath = join(getEffectiveWhisperModelDir(), item.fileName)

  const res = await runtimeDownloadManager.downloadFile({
    mainWindow,
    taskId: `whisper:${modelId}`,
    kind: 'whisper-model',
    targetId: modelId,
    url,
    destPath,
    source: cfg.downloadSource,
    expectedSha256: item.sha256,
    expectedTotalBytes: item.sizeBytes
  })

  return { path: res.destPath, sha256: res.sha256, bytes: res.bytes }
}

export async function importLocalWhisperModel(
  sourceFilePath: string,
  targetModelId?: WhisperModelId
): Promise<{ modelId: WhisperModelId; path: string; bytes: number }> {
  const trimmed = String(sourceFilePath || '').trim()
  if (!trimmed) throw new Error(L('未选择模型文件', 'No model file selected'))

  const st = await fs.stat(trimmed).catch(() => null)
  if (!st || !st.isFile()) {
    throw new Error(L('所选模型文件不存在', 'Selected model file does not exist'))
  }
  if (st.size < MIN_MODEL_BYTES) {
    throw new Error(L('模型文件体积过小（需大于 10 MB），不是有效的 Whisper ggml 模型', 'Model file is too small (> 10 MB required) to be a valid Whisper GGML model'))
  }
  const validMagic = await checkGgmlMagic(trimmed)
  if (!validMagic) {
    throw new Error(L('文件头校验失败，所选文件不是有效的 GGML Whisper 模型 (.bin)', 'File header verification failed; not a valid GGML Whisper model (.bin)'))
  }

  let modelId: WhisperModelId | undefined = targetModelId
  if (!modelId) {
    const fileName = basename(trimmed).toLowerCase()
    const match = fileName.match(/^ggml-(tiny|base|small|medium|large-v3-turbo|large-v3)\.bin$/)
    if (match) {
      modelId = match[1] as WhisperModelId
    }
  }

  if (!modelId || !WHISPER_MODEL_IDS.includes(modelId)) {
    throw new Error(
      L(
        '无法从文件名自动识别模型规格，请将文件命名为 ggml-<tiny|base|small|medium|large-v3-turbo|large-v3>.bin 或在导入时指定目标模型',
        'Could not detect model size from filename. Name it ggml-<tiny|base|small|medium|large-v3-turbo|large-v3>.bin or specify the target model.'
      )
    )
  }

  const destDir = getEffectiveWhisperModelDir()
  await fs.mkdir(destDir, { recursive: true })
  const destPath = join(destDir, `ggml-${modelId}.bin`)

  if (resolve(trimmed) === resolve(destPath)) {
    return { modelId, path: destPath, bytes: st.size }
  }

  const tempPath = join(destDir, `.importing-${modelId}-${process.pid}-${Date.now()}.bin`)
  try {
    await fs.copyFile(trimmed, tempPath)
    await fs.unlink(destPath).catch(() => {})
    await fs.rename(tempPath, destPath)
  } catch (err) {
    await fs.unlink(tempPath).catch(() => {})
    throw err
  }

  return { modelId, path: destPath, bytes: st.size }
}

export async function deleteWhisperModel(modelId: WhisperModelId): Promise<boolean> {
  const item = WHISPER_MODEL_MAP[modelId]
  if (!item) throw new Error(L(`未知模型 ID: ${modelId}`, `Unknown model ID: ${modelId}`))

  const modelDir = getEffectiveWhisperModelDir()
  const target = resolve(join(modelDir, item.fileName))
  if (!isPathStrictlyInside(target, modelDir)) {
    throw new Error(L('拒绝删除模型目录之外的文件', 'Refusing to delete a file outside the model directory'))
  }

  await fs.unlink(target).catch((err) => {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  })
  await fs.unlink(`${target}.part`).catch(() => {})
  await fs.unlink(`${target}.part.meta.json`).catch(() => {})
  return true
}

export async function downloadWhisperVulkanEngine(
  mainWindow: BrowserWindow | null
): Promise<WhisperEngineStatus> {
  if (process.platform !== 'win32') {
    throw new Error(L('仅 Windows 平台支持按需下载 Vulkan GPU 引擎（macOS Apple Silicon 已原生内置 Metal）', 'On-demand Vulkan GPU engine download is only supported on Windows (macOS Apple Silicon has built-in Metal).'))
  }

  const archiveCfg = getVulkanArchiveConfig()
  if (!/^[0-9a-f]{64}$/i.test(archiveCfg.sha256)) {
    throw new Error(
      L(
        '当前尚未配置已发布的 Vulkan 引擎远端校验清单元，请点击“导入本地 Vulkan 引擎”选择含 whisper-cli.exe 与 ggml-vulkan.dll 的目录或 .zip 压缩包。',
        'No verified remote Vulkan engine manifest is configured yet. Click "Import Local Vulkan" and choose a folder or .zip archive containing whisper-cli.exe and ggml-vulkan.dll.'
      )
    )
  }

  const cfg = getRuntimeConfig()
  const url = cfg.downloadSource === 'mirror' ? archiveCfg.mirrorUrl : archiveCfg.url
  const engineDir = getManagedVulkanDir()
  const zipDest = join(app.getPath('userData'), 'whisper-engines', 'vulkan-win-x64.zip')
  const taskId = 'engine:vulkan-win-x64'

  await runtimeDownloadManager.downloadFile({
    mainWindow,
    taskId,
    kind: 'whisper-engine',
    targetId: 'vulkan-win-x64',
    url,
    destPath: zipDest,
    source: cfg.downloadSource,
    expectedSha256: archiveCfg.sha256,
    keepProgressOnDone: true
  })

  try {
    runtimeDownloadManager.emitExtracting(
      mainWindow,
      taskId,
      'whisper-engine',
      'vulkan-win-x64',
      cfg.downloadSource,
      L('正在解压并验证 Vulkan GPU 引擎...', 'Extracting and verifying Vulkan GPU engine...')
    )
    await extractZipSafely(zipDest, engineDir, { cleanDest: true })
    await normalizeExtractedVulkanDir(engineDir)
    await fs.unlink(zipDest).catch(() => {})
    runtimeDownloadManager.finishTask(
      mainWindow,
      taskId,
      'whisper-engine',
      'vulkan-win-x64',
      cfg.downloadSource,
      'done',
      L('Vulkan GPU 引擎安装完成', 'Vulkan GPU engine installed')
    )
    return getWhisperEngineStatus()
  } catch (err) {
    await fs.rm(engineDir, { recursive: true, force: true }).catch(() => {})
    const msg = err instanceof Error ? err.message : String(err)
    runtimeDownloadManager.finishTask(
      mainWindow,
      taskId,
      'whisper-engine',
      'vulkan-win-x64',
      cfg.downloadSource,
      'error',
      msg
    )
    throw err
  }
}

async function normalizeExtractedVulkanDir(engineDir: string): Promise<void> {
  // Handle single nested subdirectory inside zip if needed
  const directExe = join(engineDir, 'whisper-cli.exe')
  if (!existsSync(directExe)) {
    const entries = await fs.readdir(engineDir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const nestedExe = join(engineDir, entry.name, 'whisper-cli.exe')
      if (existsSync(nestedExe)) {
        const nestedFiles = await fs.readdir(join(engineDir, entry.name), { withFileTypes: true })
        for (const nf of nestedFiles) {
          if (nf.isFile()) {
            await fs.copyFile(join(engineDir, entry.name, nf.name), join(engineDir, nf.name))
          }
        }
        await fs.rm(join(engineDir, entry.name), { recursive: true, force: true }).catch(() => {})
        break
      }
    }
  }

  if (!existsSync(join(engineDir, 'whisper-cli.exe')) || !existsSync(join(engineDir, 'ggml-vulkan.dll'))) {
    throw new Error(L('引擎包缺少 whisper-cli.exe 或 ggml-vulkan.dll', 'Engine package is missing whisper-cli.exe or ggml-vulkan.dll'))
  }
}

export async function importWhisperVulkanEngine(sourcePath: string): Promise<WhisperEngineStatus> {
  if (process.platform !== 'win32') {
    throw new Error(L('仅 Windows 平台支持导入 Vulkan GPU 引擎', 'Importing Vulkan GPU engine is only supported on Windows'))
  }

  const trimmed = String(sourcePath || '').trim()
  if (!trimmed) throw new Error(L('未选择引擎包或目录', 'No engine archive or folder selected'))

  const st = await fs.stat(trimmed).catch(() => null)
  if (!st) throw new Error(L('所选路径不存在', 'Selected path does not exist'))

  const engineDir = getManagedVulkanDir()

  if (st.isFile() && /\.zip$/i.test(trimmed)) {
    await extractZipSafely(trimmed, engineDir, { cleanDest: true })
    await normalizeExtractedVulkanDir(engineDir)
    return getWhisperEngineStatus()
  }

  if (st.isDirectory()) {
    const srcExe = join(trimmed, 'whisper-cli.exe')
    const srcVulkan = join(trimmed, 'ggml-vulkan.dll')
    if (!existsSync(srcExe) || !existsSync(srcVulkan)) {
      throw new Error(L('所选目录必须包含 whisper-cli.exe 与 ggml-vulkan.dll', 'Selected folder must contain whisper-cli.exe and ggml-vulkan.dll'))
    }
    await fs.rm(engineDir, { recursive: true, force: true }).catch(() => {})
    await fs.mkdir(engineDir, { recursive: true })
    const entries = await fs.readdir(trimmed, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (
        entry.name === 'whisper-cli.exe' ||
        /^(whisper|ggml.*)\.dll$/i.test(entry.name)
      ) {
        await fs.copyFile(join(trimmed, entry.name), join(engineDir, entry.name))
      }
    }
    return getWhisperEngineStatus()
  }

  throw new Error(L('请选择包含 whisper-cli.exe 与 ggml-vulkan.dll 的目录，或 .zip 压缩包', 'Please select a folder containing whisper-cli.exe and ggml-vulkan.dll, or a .zip archive'))
}

export async function removeWhisperVulkanEngine(): Promise<WhisperEngineStatus> {
  await fs.rm(getManagedVulkanDir(), { recursive: true, force: true }).catch(() => {})
  return getWhisperEngineStatus()
}

function probeCmdVersion(cmd: string, args: string[] = ['--version']): { ok: boolean; version: string | null } {
  try {
    const res = spawnSync(cmd, args, {
      windowsHide: true,
      timeout: 2000,
      encoding: 'utf8'
    })
    if (res.status !== 0) return { ok: false, version: null }
    const firstLine = `${res.stdout || ''}\n${res.stderr || ''}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean)
    return { ok: true, version: firstLine || null }
  } catch {
    return { ok: false, version: null }
  }
}

export function inspectJsRuntime(): JsRuntimeStatus {
  const isWin = process.platform === 'win32'
  const managedDenoPath = join(getManagedRuntimeDir(), isWin ? 'deno.exe' : 'deno')
  const managedDenoProbe = existsSync(managedDenoPath) ? probeCmdVersion(managedDenoPath) : { ok: false, version: null }
  const systemDenoProbe = probeCmdVersion('deno')
  const systemNodeProbe = probeCmdVersion('node')
  const ytDlpArgs = getJsRuntimeArgs(true)

  let activeKind: JsRuntimeStatus['activeKind'] = null
  let activeSource: JsRuntimeStatus['activeSource'] = null
  let activePath: string | null = null
  let activeVersion: string | null = null

  if (managedDenoProbe.ok) {
    activeKind = 'deno'
    activeSource = 'managed'
    activePath = managedDenoPath
    activeVersion = managedDenoProbe.version
  } else if (systemDenoProbe.ok) {
    activeKind = 'deno'
    activeSource = 'system'
    activePath = 'deno'
    activeVersion = systemDenoProbe.version
  } else if (systemNodeProbe.ok) {
    activeKind = 'node'
    activeSource = 'system'
    activePath = 'node'
    activeVersion = systemNodeProbe.version
  }

  return {
    available: Boolean(activeKind),
    activeKind,
    activeSource,
    activePath,
    activeVersion,
    managedDenoInstalled: managedDenoProbe.ok,
    managedDenoPath: managedDenoProbe.ok ? managedDenoPath : null,
    systemDenoAvailable: systemDenoProbe.ok,
    systemNodeAvailable: systemNodeProbe.ok,
    ytDlpArgs
  }
}

export async function installManagedDeno(mainWindow: BrowserWindow | null): Promise<JsRuntimeStatus> {
  const platformKey = process.platform === 'darwin' ? 'darwin-arm64' : 'win-x64'
  const asset = DENO_RUNTIME_CATALOG[platformKey]
  if (!asset) {
    throw new Error(L(`当前平台 ${process.platform}-${process.arch} 暂不支持托管 Deno 安装`, `Managed Deno install is not supported on ${process.platform}-${process.arch}`))
  }

  const cfg = getRuntimeConfig()
  const runtimeDir = getManagedRuntimeDir()
  const zipPath = join(runtimeDir, asset.fileName)
  const targetBin = join(runtimeDir, asset.binaryName)
  const taskId = 'js:deno'

  const primaryUrl = cfg.downloadSource === 'mirror' ? asset.mirrorUrl : asset.officialUrl

  try {
    await runtimeDownloadManager.downloadFile({
      mainWindow,
      taskId,
      kind: 'js-runtime',
      targetId: 'deno',
      url: primaryUrl,
      destPath: zipPath,
      source: cfg.downloadSource,
      expectedSha256: asset.sha256,
      expectedTotalBytes: asset.sizeBytes,
      keepProgressOnDone: true
    })
  } catch (err) {
    if (err instanceof DownloadCanceledError || cfg.downloadSource !== 'mirror') {
      throw err
    }
    // Mirror fallback to official GitHub release URL (clean single-source download; prepareSingleSourcePart clears stale part automatically)
    await runtimeDownloadManager.downloadFile({
      mainWindow,
      taskId,
      kind: 'js-runtime',
      targetId: 'deno',
      url: asset.officialUrl,
      destPath: zipPath,
      source: 'official',
      expectedSha256: asset.sha256,
      expectedTotalBytes: asset.sizeBytes,
      keepProgressOnDone: true
    })
  }

  try {
    runtimeDownloadManager.emitExtracting(
      mainWindow,
      taskId,
      'js-runtime',
      'deno',
      cfg.downloadSource,
      L('正在解压 Deno 运行时...', 'Extracting Deno runtime...')
    )
    await extractZipSafely(zipPath, runtimeDir)
    await fs.unlink(zipPath).catch(() => {})

    if (!existsSync(targetBin)) {
      throw new Error(L(`解压完成但未找到 ${asset.binaryName}`, `Extraction finished, but ${asset.binaryName} was not found`))
    }
    if (process.platform !== 'win32') {
      chmodSync(targetBin, 0o755)
    }

    const probe = probeCmdVersion(targetBin)
    if (!probe.ok) {
      throw new Error(L('Deno 已解压但无法执行 --version 校验', 'Deno extracted, but --version verification failed'))
    }

    getJsRuntimeArgs(true)
    runtimeDownloadManager.finishTask(
      mainWindow,
      taskId,
      'js-runtime',
      'deno',
      cfg.downloadSource,
      'done',
      L(`Deno 已就绪 (${probe.version || asset.version})`, `Deno ready (${probe.version || asset.version})`)
    )
    return inspectJsRuntime()
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    runtimeDownloadManager.finishTask(
      mainWindow,
      taskId,
      'js-runtime',
      'deno',
      cfg.downloadSource,
      'error',
      msg
    )
    throw err
  }
}

export async function removeManagedDeno(): Promise<JsRuntimeStatus> {
  const isWin = process.platform === 'win32'
  const targetBin = join(getManagedRuntimeDir(), isWin ? 'deno.exe' : 'deno')
  await fs.unlink(targetBin).catch(() => {})
  getJsRuntimeArgs(true)
  return inspectJsRuntime()
}

export async function resolveOcrPythonPath(preferredPath?: string): Promise<{
  path: string | null
  source: 'custom' | 'managed-venv' | 'system' | null
}> {
  const cfg = getRuntimeConfig()
  const custom = (preferredPath !== undefined ? preferredPath : cfg.ocrPythonPath).trim()
  if (custom) {
    const check = await checkPythonExecutable(custom)
    if (check) return { path: custom, source: 'custom' }
  }

  const managedVenvPython = getManagedOcrVenvPython()
  if (existsSync(managedVenvPython)) {
    const check = await checkPythonExecutable(managedVenvPython)
    if (check) return { path: managedVenvPython, source: 'managed-venv' }
  }

  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']
  for (const cmd of candidates) {
    const check = await checkPythonExecutable(cmd)
    if (check) return { path: cmd, source: 'system' }
  }

  return { path: null, source: null }
}

function checkPythonExecutable(cmd: string): Promise<boolean> {
  return new Promise((resolveCheck) => {
    const proc = spawnManaged(cmd, ['--version'], { windowsHide: true })
    proc.on('close', (code) => resolveCheck(code === 0))
    proc.on('error', () => resolveCheck(false))
  })
}

export async function inspectOcrEnvironment(): Promise<OcrEnvStatus> {
  const cfg = getRuntimeConfig()
  const managedVenvPython = getManagedOcrVenvPython()
  const managedVenvExists = existsSync(managedVenvPython)
  const installCommand =
    process.platform === 'win32'
      ? 'pip install rapidocr onnxruntime-directml'
      : 'pip install rapidocr onnxruntime'

  const resolved = await resolveOcrPythonPath()
  if (!resolved.path) {
    return {
      available: false,
      configuredPythonPath: cfg.ocrPythonPath,
      activePythonPath: null,
      activePythonSource: null,
      pythonVersion: null,
      rapidOcrInstalled: false,
      rapidOcrModule: null,
      activeProvider: null,
      providers: [],
      managedVenvExists,
      managedVenvPython,
      installCommand,
      error: L('未检测到 Python 3.8+ 环境', 'Python 3.8+ runtime not detected')
    }
  }

  const probeScript = [
    'import sys, json',
    'info = {"python": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}", "ok_py": sys.version_info >= (3, 8), "rapidocr": None, "providers": [], "active": None}',
    'for m in ("rapidocr", "rapidocr_onnxruntime"):\n  try:\n    __import__(m)\n    info["rapidocr"] = m\n    break\n  except Exception:\n    pass',
    'try:\n  import onnxruntime as ort\n  ps = ort.get_available_providers()\n  info["providers"] = ps\n  if sys.platform == "win32" and "DmlExecutionProvider" in ps: info["active"] = "DmlExecutionProvider"\n  elif sys.platform == "darwin" and "CoreMLExecutionProvider" in ps: info["active"] = "CoreMLExecutionProvider"\n  else: info["active"] = "CPUExecutionProvider"\nexcept Exception:\n  pass',
    'print(json.dumps(info))'
  ].join('\n')

  return new Promise((resolveStatus) => {
    const proc = spawnManaged(resolved.path!, ['-c', probeScript], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    })
    let stdout = ''
    let stderr = ''
    proc.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf8')
    })
    proc.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8')
    })
    proc.on('error', (err) => {
      resolveStatus({
        available: false,
        configuredPythonPath: cfg.ocrPythonPath,
        activePythonPath: resolved.path,
        activePythonSource: resolved.source,
        pythonVersion: null,
        rapidOcrInstalled: false,
        rapidOcrModule: null,
        activeProvider: null,
        providers: [],
        managedVenvExists,
        managedVenvPython,
        installCommand,
        error: err.message
      })
    })
    proc.on('close', (code) => {
      try {
        const lastLine = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .pop()
        const parsed = JSON.parse(lastLine || '{}') as {
          python?: string
          ok_py?: boolean
          rapidocr?: string | null
          providers?: string[]
          active?: OcrEnvStatus['activeProvider']
        }
        const rapidOk = Boolean(parsed.rapidocr)
        const pyOk = Boolean(parsed.ok_py)
        resolveStatus({
          available: code === 0 && pyOk && rapidOk,
          configuredPythonPath: cfg.ocrPythonPath,
          activePythonPath: resolved.path,
          activePythonSource: resolved.source,
          pythonVersion: parsed.python || null,
          rapidOcrInstalled: rapidOk,
          rapidOcrModule: parsed.rapidocr || null,
          activeProvider: parsed.active || null,
          providers: Array.isArray(parsed.providers) ? parsed.providers : [],
          managedVenvExists,
          managedVenvPython,
          installCommand,
          error: !pyOk
            ? L('Python 版本需 >= 3.8', 'Python >= 3.8 is required')
            : !rapidOk
              ? L('未安装 rapidocr', 'rapidocr is not installed')
              : undefined
        })
      } catch {
        resolveStatus({
          available: false,
          configuredPythonPath: cfg.ocrPythonPath,
          activePythonPath: resolved.path,
          activePythonSource: resolved.source,
          pythonVersion: null,
          rapidOcrInstalled: false,
          rapidOcrModule: null,
          activeProvider: null,
          providers: [],
          managedVenvExists,
          managedVenvPython,
          installCommand,
          error: stderr.trim() || L('Python 环境探测失败', 'Python environment probe failed')
        })
      }
    })
  })
}

function emitOcrInstallEvent(mainWindow: BrowserWindow | null, event: OcrInstallEvent): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('runtime-ocr-install-log', event)
}

function runManagedStep(
  command: string,
  args: string[],
  onLine: (line: string) => void
): Promise<number> {
  return new Promise((resolveStep, rejectStep) => {
    const proc = spawnManaged(command, args, {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    })
    activeOcrInstallProc = proc

    const handleChunk = (buf: Buffer) => {
      const lines = buf
        .toString('utf8')
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter(Boolean)
      for (const line of lines) onLine(line)
    }

    proc.stdout?.on('data', handleChunk)
    proc.stderr?.on('data', handleChunk)
    proc.on('error', (err) => {
      if (activeOcrInstallProc === proc) activeOcrInstallProc = null
      rejectStep(err)
    })
    proc.on('close', (code) => {
      if (activeOcrInstallProc === proc) activeOcrInstallProc = null
      resolveStep(code ?? -1)
    })
  })
}

export async function installManagedOcrVenv(
  mainWindow: BrowserWindow | null,
  options: { basePython?: string; useMirror?: boolean } = {}
): Promise<OcrEnvStatus> {
  if (activeOcrInstallProc) {
    throw new Error(L('OCR 环境安装任务已在运行中', 'OCR environment installation is already running'))
  }

  activeOcrInstallCanceled = false
  const emitLine = (line: string, percent?: number) => {
    emitOcrInstallEvent(mainWindow, { status: 'running', line, percent })
  }

  let basePython = (options.basePython || '').trim()
  if (!basePython) {
    const cfg = getRuntimeConfig()
    if (cfg.ocrPythonPath && (await checkPythonExecutable(cfg.ocrPythonPath))) {
      basePython = cfg.ocrPythonPath
    } else {
      for (const cmd of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
        if (await checkPythonExecutable(cmd)) {
          basePython = cmd
          break
        }
      }
    }
  }

  if (!basePython) {
    const errMsg = L('未在本机找到可用的 Python 3.8+ 基础解释器，请先安装 Python 或手动指定路径', 'No Python 3.8+ interpreter found on this machine. Install Python or select a path manually.')
    emitOcrInstallEvent(mainWindow, { status: 'error', message: errMsg })
    throw new Error(errMsg)
  }

  const venvDir = getManagedOcrVenvDir()
  const venvPython = getManagedOcrVenvPython()

  try {
    if (!existsSync(venvPython)) {
      emitLine(L(`[VENV] 创建独立虚拟环境: ${venvDir}`, `[VENV] Creating virtual environment: ${venvDir}`), 15)
      const venvCode = await runManagedStep(basePython, ['-m', 'venv', venvDir], (line) =>
        emitLine(line, 25)
      )
      if (activeOcrInstallCanceled) {
        emitOcrInstallEvent(mainWindow, { status: 'canceled', message: L('已取消 OCR 安装', 'OCR installation canceled') })
        return inspectOcrEnvironment()
      }
      if (venvCode !== 0 || !existsSync(venvPython)) {
        throw new Error(L(`创建 ocr-venv 失败 (退出码 ${venvCode})`, `Failed to create ocr-venv (exit code ${venvCode})`))
      }
    }

    const ortPkg = process.platform === 'win32' ? 'onnxruntime-directml' : 'onnxruntime'
    const pipArgs = ['-m', 'pip', 'install', '--upgrade', 'rapidocr', ortPkg]
    if (options.useMirror) {
      pipArgs.push('-i', 'https://pypi.tuna.tsinghua.edu.cn/simple')
    }

    emitLine(`[PIP] ${venvPython} ${pipArgs.join(' ')}`, 40)
    const pipCode = await runManagedStep(venvPython, pipArgs, (line) => emitLine(line, 70))

    if (activeOcrInstallCanceled) {
      emitOcrInstallEvent(mainWindow, { status: 'canceled', message: L('已取消 OCR 安装', 'OCR installation canceled') })
      return inspectOcrEnvironment()
    }
    if (pipCode !== 0) {
      throw new Error(L(`pip 安装失败 (退出码 ${pipCode})`, `pip installation failed (exit code ${pipCode})`))
    }

    // Clear custom override if user installed into managed ocr-venv so managed-venv becomes active
    if (getRuntimeConfig().ocrPythonPath) {
      updateRuntimeConfig({ ocrPythonPath: '' })
    }

    const status = await inspectOcrEnvironment()
    emitOcrInstallEvent(mainWindow, {
      status: status.available ? 'done' : 'error',
      percent: 100,
      message: status.available
        ? L('OCR 环境安装并验证成功', 'OCR environment installed and verified')
        : status.error || L('安装完成但验证未通过', 'Installation finished, but verification failed')
    })
    return status
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    emitOcrInstallEvent(mainWindow, { status: 'error', message: msg })
    throw err
  }
}

export function cancelOcrVenvInstall(): boolean {
  if (!activeOcrInstallProc) return false
  activeOcrInstallCanceled = true
  killProcessTree(activeOcrInstallProc)
  return true
}

export async function getRuntimeCenterSnapshot(): Promise<RuntimeCenterSnapshot> {
  const [ocr] = await Promise.all([inspectOcrEnvironment()])
  return {
    config: getRuntimeConfig(),
    catalog: WHISPER_MODEL_CATALOG,
    models: getWhisperModelsStatus(),
    engine: getWhisperEngineStatus(),
    jsRuntime: inspectJsRuntime(),
    ocr,
    activeDownloads: runtimeDownloadManager.getActiveProgressMap()
  }
}

export function setupRuntimeHandlers(mainWindow: BrowserWindow): void {
  const channels = [
    'runtime-get-snapshot',
    'runtime-update-config',
    'runtime-select-model-dir',
    'runtime-download-model',
    'runtime-cancel-download',
    'runtime-import-model',
    'runtime-delete-model',
    'runtime-download-vulkan-engine',
    'runtime-import-vulkan-engine',
    'runtime-remove-vulkan-engine',
    'runtime-install-js-runtime',
    'runtime-remove-js-runtime',
    'runtime-inspect-ocr',
    'runtime-select-ocr-python',
    'runtime-install-ocr-venv',
    'runtime-cancel-ocr-install'
  ]
  for (const ch of channels) ipcMain.removeHandler(ch)

  ipcMain.handle('runtime-get-snapshot', async () => {
    return getRuntimeCenterSnapshot()
  })

  ipcMain.handle(
    'runtime-update-config',
    async (
      _event,
      patch: {
        downloadSource?: DownloadSourceMode
        whisperModelDir?: string
        defaultWhisperModel?: WhisperModelId
        whisperEnginePreference?: WhisperEnginePreference
        ocrPythonPath?: string
      }
    ): Promise<RuntimeConfigState> => {
      return updateRuntimeConfig(patch || {})
    }
  )

  ipcMain.handle('runtime-select-model-dir', async () => {
    const { filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: L('选择 Whisper 模型存储目录', 'Select Whisper Model Directory'),
      properties: ['openDirectory', 'createDirectory']
    })
    if (!filePaths[0]) return null
    return updateRuntimeConfig({ whisperModelDir: filePaths[0] })
  })

  ipcMain.handle('runtime-download-model', async (_event, modelId: WhisperModelId) => {
    return downloadWhisperModel(mainWindow, modelId)
  })

  ipcMain.handle('runtime-cancel-download', async (_event, taskId: string) => {
    return runtimeDownloadManager.cancel(taskId)
  })

  ipcMain.handle(
    'runtime-import-model',
    async (_event, args?: { filePath?: string; targetModelId?: WhisperModelId }) => {
      let filePath = args?.filePath?.trim()
      if (!filePath) {
        const { filePaths } = await dialog.showOpenDialog(mainWindow, {
          title: L('选择本地 Whisper ggml-*.bin 模型文件', 'Select Local Whisper ggml-*.bin Model File'),
          properties: ['openFile'],
          filters: [
            { name: 'Whisper GGML Model', extensions: ['bin'] },
            { name: 'All Files', extensions: ['*'] }
          ]
        })
        if (!filePaths[0]) return null
        filePath = filePaths[0]
      }
      return importLocalWhisperModel(filePath, args?.targetModelId)
    }
  )

  ipcMain.handle('runtime-delete-model', async (_event, modelId: WhisperModelId) => {
    return deleteWhisperModel(modelId)
  })

  ipcMain.handle('runtime-download-vulkan-engine', async () => {
    return downloadWhisperVulkanEngine(mainWindow)
  })

  ipcMain.handle('runtime-import-vulkan-engine', async (_event, mode?: 'zip' | 'dir') => {
    const isZip = mode === 'zip'
    const { filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: isZip
        ? L('选择 Vulkan whisper-cli 压缩包 (.zip)', 'Select Vulkan whisper-cli Archive (.zip)')
        : L('选择包含 whisper-cli.exe 与 ggml-vulkan.dll 的目录', 'Select Folder Containing whisper-cli.exe & ggml-vulkan.dll'),
      properties: isZip ? ['openFile'] : ['openDirectory'],
      ...(isZip ? { filters: [{ name: 'ZIP Archive', extensions: ['zip'] }] } : {})
    })
    if (!filePaths[0]) return null
    return importWhisperVulkanEngine(filePaths[0])
  })

  ipcMain.handle('runtime-remove-vulkan-engine', async () => {
    return removeWhisperVulkanEngine()
  })

  ipcMain.handle('runtime-install-js-runtime', async () => {
    return installManagedDeno(mainWindow)
  })

  ipcMain.handle('runtime-remove-js-runtime', async () => {
    return removeManagedDeno()
  })

  ipcMain.handle('runtime-inspect-ocr', async () => {
    return inspectOcrEnvironment()
  })

  ipcMain.handle('runtime-select-ocr-python', async (_event, manualPath?: string) => {
    let targetPath = (manualPath || '').trim()
    if (manualPath === undefined) {
      const { filePaths } = await dialog.showOpenDialog(mainWindow, {
        title: L('选择 Python 解释器可执行文件', 'Select Python Interpreter Executable'),
        properties: ['openFile'],
        ...(process.platform === 'win32'
          ? { filters: [{ name: 'Python Executable', extensions: ['exe'] }] }
          : {})
      })
      if (!filePaths[0]) return null
      targetPath = filePaths[0]
    }
    updateRuntimeConfig({ ocrPythonPath: targetPath })
    return inspectOcrEnvironment()
  })

  ipcMain.handle(
    'runtime-install-ocr-venv',
    async (_event, options?: { basePython?: string; useMirror?: boolean }) => {
      return installManagedOcrVenv(mainWindow, options)
    }
  )

  ipcMain.handle('runtime-cancel-ocr-install', async () => {
    return cancelOcrVenvInstall()
  })
}
