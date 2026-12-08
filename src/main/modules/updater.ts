import { app, BrowserWindow, ipcMain, session, shell } from 'electron'
import { autoUpdater, CancellationToken } from 'electron-updater'
import { existsSync } from 'fs'
import { rename, unlink } from 'fs/promises'
import { join } from 'path'
import { APP_META } from '../../shared/app-meta'
import {
  compareSemver,
  type UpdateDownloadOptions,
  type UpdateInstallOptions,
  type UpdateStatus
} from '../../shared/updater-types'
import { getElectronProxyConfig, resolveEffectiveProxyUrl } from './network-config'
import {
  type BlockMapV2,
  computeDeltaPlan,
  DEFAULT_DELTA_CONFIG,
  type DeltaPlan,
  formatReleaseNotes,
  type LatestYamlFile,
  parseAndValidateBlockMap,
  parseLatestMacYaml,
  parseWindowsUpdaterLog,
  sanitizeUpdaterUrl
} from './updater/blockmap'
import {
  DeltaFallbackError,
  downloadDeltaFile,
  downloadFullFile,
  fetchBuffer,
  type UpdaterFetchLike
} from './updater/delta-downloader'
import {
  acquireCacheLock,
  checkDiskSpace,
  getPendingCacheIfValid,
  inspectBaseCache,
  inspectWindowsUpdaterCache,
  prepareCacheOnStartup,
  releaseCacheLock,
  resolveMacUpdaterCacheDir,
  savePendingCache
} from './updater/updater-cache'
import {
  canReplaceAppBundle,
  resolveMacBundlePath,
  scheduleMacSelfInstall
} from './updater/mac-installer'
import { cleanupStaleExtracts, extractAndVerifyMacApp } from './updater/zip-installer'

const [DEFAULT_GITHUB_OWNER = 'Tx77', DEFAULT_GITHUB_REPO = 'downloader-pro-releases'] =
  APP_META.releaseRepo.split('/')
const DEFAULT_UPDATE_URL = APP_META.updateFeedUrl.endsWith('/')
  ? APP_META.updateFeedUrl
  : `${APP_META.updateFeedUrl}/`
const UPDATER_PARTITION = 'app-updater'
const LOG_BUFFER_LIMIT = 100

function normalizeFeedUrl(): string {
  const raw = (process.env.DOWNLOADER_UPDATE_URL || DEFAULT_UPDATE_URL).trim()
  return raw.endsWith('/') ? raw : `${raw}/`
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError'
}

export class AppUpdaterService {
  private readonly feedUrl: string
  private readonly isMacManual: boolean
  private readonly cacheDir: string | null
  private readonly cacheReadyPromise: Promise<void>
  private macTargetZip: LatestYamlFile | null = null
  private plannedMacBlockMapBuffer: Buffer | null = null
  private plannedMacBlockMap: BlockMapV2 | null = null
  private plannedDeltaPlan: DeltaPlan | null = null
  private macAbortController: AbortController | null = null
  private winCancellationToken: CancellationToken | null = null
  private winEtaSamples: Array<{ at: number; bytes: number }> = []
  private readonly logs: string[] = []
  private state: UpdateStatus

  constructor() {
    this.feedUrl = normalizeFeedUrl()
    this.isMacManual = process.platform === 'darwin'
    this.cacheDir = resolveMacUpdaterCacheDir(process.platform, app.getPath('home'))

    this.state = {
      phase: 'idle',
      stage: null,
      currentVersion: app.getVersion(),
      latestVersion: null,
      releaseNotes: null,
      percent: 0,
      bytesPerSecond: 0,
      transferred: 0,
      total: 0,
      etaSeconds: null,
      downloadedPath: null,
      error: null,
      mode: this.isMacManual ? 'manual-zip' : 'auto',
      downloadKind: null,
      deltaBytes: null,
      fullBytes: null,
      savedPercent: null,
      cachedBaseVersion: null,
      cacheStatus: null,
      cacheDetail: null,
      fallbackReason: null,
      fallbackReasonCode: null,
      releaseUrl: this.buildReleaseUrl(null),
      canRetryExtract: false,
      canSelfInstall: false,
      incompatibleArch: false,
      arch: process.arch,
      lastCheckedAt: null,
      feedUrl: this.feedUrl
    }

    this.cacheReadyPromise = this.initCaches()

    if (!this.isMacManual) {
      this.setupElectronUpdater()
    }
  }

  private async syncSessionProxy(): Promise<UpdaterFetchLike> {
    const proxyCfg = getElectronProxyConfig()
    try {
      await session.defaultSession?.setProxy(proxyCfg)
    } catch {
      /* ignore defaultSession proxy sync failure */
    }
    const dlSession = session.fromPartition(UPDATER_PARTITION)
    await dlSession.setProxy(proxyCfg)
    return (input, init) =>
      dlSession.fetch(input, {
        method: init?.method,
        headers: init?.headers,
        signal: init?.signal,
        redirect: init?.redirect || 'follow'
      })
  }

  private async initCaches(): Promise<void> {
    if (this.cacheDir) {
      try {
        const res = await prepareCacheOnStartup(this.cacheDir, app.getVersion())
        if (res.promoted) {
          this.log(`Promoted pending updater cache to base for v${app.getVersion()}`)
        }
      } catch (err) {
        this.log(`Startup cache prep warning: ${err instanceof Error ? err.message : String(err)}`)
      }
      try {
        await cleanupStaleExtracts(app.getPath('downloads'))
      } catch {
        // ignore
      }
    }
  }

  private log(message: string): void {
    const clean = sanitizeUpdaterUrl(message)
    const entry = `[${new Date().toISOString()}] ${clean}`
    this.logs.push(entry)
    if (this.logs.length > LOG_BUFFER_LIMIT) {
      this.logs.splice(0, this.logs.length - LOG_BUFFER_LIMIT)
    }
  }

  getRecentLogs(): string[] {
    return [...this.logs]
  }

  private buildReleaseUrl(version: string | null): string {
    if (!process.env.DOWNLOADER_UPDATE_URL?.trim()) {
      return version ? `${APP_META.releasesUrl}/tag/v${version}` : APP_META.releasesUrl
    }
    try {
      const u = new URL(this.feedUrl)
      if (u.hostname === 'github.com') {
        const parts = u.pathname.split('/').filter(Boolean)
        if (parts.length >= 2) {
          const repoBase = `https://github.com/${parts[0]}/${parts[1]}/releases`
          return version ? `${repoBase}/tag/v${version}` : repoBase
        }
      }
    } catch {
      // ignore
    }
    return APP_META.releasesUrl
  }

  private async fetchGithubReleaseMetadata(
    version: string,
    fetchImpl?: UpdaterFetchLike
  ): Promise<{ notes: string | null; htmlUrl: string | null }> {
    if (process.env.DOWNLOADER_UPDATE_URL?.trim()) {
      return { notes: null, htmlUrl: null }
    }
    try {
      const apiUrl = `https://api.github.com/repos/${DEFAULT_GITHUB_OWNER}/${DEFAULT_GITHUB_REPO}/releases/tags/v${version}`
      const { buffer } = await fetchBuffer(apiUrl, {
        timeoutMs: 6_000,
        maxBytes: 512 * 1024,
        userAgent: `${APP_META.executableName}/${app.getVersion()}`,
        accept: 'application/vnd.github+json',
        fetchImpl
      })
      const json = JSON.parse(buffer.toString('utf8')) as { body?: unknown; html_url?: unknown }
      return {
        notes: typeof json.body === 'string' && json.body.trim() ? json.body.trim() : null,
        htmlUrl: typeof json.html_url === 'string' ? json.html_url : null
      }
    } catch {
      return { notes: null, htmlUrl: null }
    }
  }

  private setupElectronUpdater(): void {
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.disableWebInstaller = true
    autoUpdater.logger = {
      info: (msg?: unknown) => {
        const text = String(msg ?? '')
        this.log(`[win] ${text}`)
        this.handleWindowsLogLine(text)
      },
      warn: (msg?: unknown) => {
        const text = String(msg ?? '')
        this.log(`[win:warn] ${text}`)
        this.handleWindowsLogLine(text)
      },
      error: (msg?: unknown) => {
        const text = String(msg ?? '')
        this.log(`[win:err] ${text}`)
        this.handleWindowsLogLine(text)
      }
    }

    if (process.env.DOWNLOADER_UPDATE_URL?.trim()) {
      autoUpdater.setFeedURL({
        provider: 'generic',
        url: this.feedUrl
      })
    } else {
      autoUpdater.setFeedURL({
        provider: 'github',
        owner: DEFAULT_GITHUB_OWNER,
        repo: DEFAULT_GITHUB_REPO
      })
    }

    autoUpdater.on('checking-for-update', () => {
      this.patch({ phase: 'checking', stage: null, error: null })
    })

    autoUpdater.on('update-available', (info) => {
      const rawNotes =
        typeof info.releaseNotes === 'string'
          ? info.releaseNotes
          : Array.isArray(info.releaseNotes)
            ? info.releaseNotes.map((n) => n.note).filter(Boolean).join('\n\n')
            : null
      const notes = formatReleaseNotes(rawNotes)
      const fullBytes = info.files?.[0]?.size ?? null
      const cacheDetail = inspectWindowsUpdaterCache(
        process.env.LOCALAPPDATA,
        'downloader-pro-updater'
      )
      this.patch({
        phase: 'available',
        stage: null,
        latestVersion: info.version,
        releaseNotes: notes,
        fullBytes,
        deltaBytes: null,
        savedPercent: null,
        downloadKind: null,
        cacheDetail,
        cacheStatus: cacheDetail === 'none' ? 'miss' : 'hit',
        fallbackReason: null,
        fallbackReasonCode: null,
        releaseUrl: this.buildReleaseUrl(info.version),
        lastCheckedAt: new Date().toISOString(),
        error: null
      })
    })

    autoUpdater.on('update-not-available', () => {
      this.patch({
        phase: 'not-available',
        stage: null,
        latestVersion: app.getVersion(),
        lastCheckedAt: new Date().toISOString(),
        error: null
      })
    })

    autoUpdater.on('download-progress', (progress) => {
      const now = Date.now()
      const transferred = progress.transferred || 0
      const total = progress.total || 0
      this.winEtaSamples.push({ at: now, bytes: transferred })
      while (this.winEtaSamples.length > 2 && this.winEtaSamples[0].at < now - 3_000) {
        this.winEtaSamples.shift()
      }
      const speed = progress.bytesPerSecond || 0
      const etaSeconds =
        total > 0 && speed > 1024 ? Math.max(1, Math.round((total - transferred) / speed)) : null

      const fullBytes = this.state.fullBytes
      let downloadKind = this.state.downloadKind
      let deltaBytes = this.state.deltaBytes
      let savedPercent = this.state.savedPercent
      if (total > 0 && fullBytes && fullBytes > 0) {
        if (!this.state.fallbackReason && total < fullBytes * DEFAULT_DELTA_CONFIG.maxDeltaRatio) {
          downloadKind = 'delta'
          deltaBytes = total
          savedPercent = Math.max(0, Math.round(((fullBytes - total) / fullBytes) * 100))
        } else {
          downloadKind = 'full'
          deltaBytes = null
          savedPercent = null
        }
      }

      this.patch({
        phase: 'downloading',
        stage: 'downloading',
        percent: Math.min(99, Math.round(progress.percent)),
        bytesPerSecond: speed,
        transferred,
        total,
        etaSeconds,
        downloadKind,
        deltaBytes,
        savedPercent
      })
    })

    autoUpdater.on('update-downloaded', (info) => {
      this.winCancellationToken = null
      this.winEtaSamples = []
      this.patch({
        phase: 'downloaded',
        stage: null,
        latestVersion: info.version,
        percent: 100,
        bytesPerSecond: 0,
        etaSeconds: null,
        downloadedPath: info.downloadedFile || null,
        error: null
      })
    })

    autoUpdater.on('update-cancelled', () => {
      this.winCancellationToken = null
      this.winEtaSamples = []
      this.patch({
        phase: 'available',
        stage: null,
        percent: 0,
        bytesPerSecond: 0,
        transferred: 0,
        total: 0,
        etaSeconds: null,
        error: null
      })
    })

    autoUpdater.on('error', (err) => {
      this.winCancellationToken = null
      this.winEtaSamples = []
      this.patch({
        phase: 'error',
        stage: null,
        bytesPerSecond: 0,
        etaSeconds: null,
        error: sanitizeUpdaterUrl(
          err?.message || 'Failed to check for updates. Please check your network connection.'
        )
      })
    })
  }

  private handleWindowsLogLine(line: string): void {
    const parsed = parseWindowsUpdaterLog(line)
    if (!parsed) return
    if (parsed.fallbackReason) {
      this.patch({
        downloadKind: 'full',
        deltaBytes: null,
        savedPercent: null,
        fallbackReasonCode: 'windows_fallback',
        fallbackReason: parsed.fallbackReason
      })
      return
    }
    if (parsed.deltaBytes && parsed.fullBytes) {
      const ratioOk = parsed.deltaBytes < parsed.fullBytes * DEFAULT_DELTA_CONFIG.maxDeltaRatio
      this.patch({
        fullBytes: parsed.fullBytes,
        deltaBytes: ratioOk ? parsed.deltaBytes : null,
        savedPercent: ratioOk ? (parsed.savedPercent ?? null) : null,
        downloadKind: ratioOk ? 'delta' : 'full'
      })
    }
  }

  private patch(partial: Partial<UpdateStatus>): UpdateStatus {
    this.state = { ...this.state, ...partial }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('updater-status', this.state)
      }
    }
    return this.state
  }

  status(): UpdateStatus {
    return { ...this.state }
  }

  /** Bundle of the app that is currently running (packaged builds only). */
  private runningMacBundlePath(): string | null {
    if (!app.isPackaged || process.platform !== 'darwin') return null
    return resolveMacBundlePath(process.execPath)
  }

  private async computeCanSelfInstall(downloadedAppPath: string | null): Promise<boolean> {
    return canReplaceAppBundle(this.runningMacBundlePath(), downloadedAppPath)
  }

  scheduleStartupCheck(): void {
    if (!app.isPackaged) return
    setTimeout(() => {
      void this.checkForUpdates(true)
    }, 5_000)
  }

  async checkForUpdates(silent = false): Promise<UpdateStatus> {
    if (this.state.phase === 'checking' || this.state.phase === 'downloading') {
      return this.status()
    }
    await this.cacheReadyPromise
    this.patch({
      phase: 'checking',
      stage: null,
      error: null,
      fallbackReason: null,
      fallbackReasonCode: null,
      canRetryExtract: false,
      canSelfInstall: false,
      incompatibleArch: false
    })

    try {
      const fetchImpl = await this.syncSessionProxy()
      // Verify custom/system proxy availability for diagnostics without leaking credentials
      await resolveEffectiveProxyUrl(this.feedUrl).catch(() => '')

      if (this.isMacManual || !app.isPackaged) {
        const ymlName = process.platform === 'darwin' ? 'latest-mac.yml' : 'latest.yml'
        const { buffer } = await fetchBuffer(`${this.feedUrl}${ymlName}`, {
          timeoutMs: 15_000,
          userAgent: `${APP_META.executableName}/${app.getVersion()}`,
          fetchImpl
        })
        const parsed = parseLatestMacYaml(buffer.toString('utf8'), process.arch)
        const now = new Date().toISOString()

        if (!parsed.version || compareSemver(parsed.version, app.getVersion()) <= 0) {
          this.macTargetZip = null
          this.plannedMacBlockMapBuffer = null
          this.plannedMacBlockMap = null
          this.plannedDeltaPlan = null
          return this.patch({
            phase: 'not-available',
            stage: null,
            latestVersion: app.getVersion(),
            deltaBytes: null,
            fullBytes: null,
            savedPercent: null,
            downloadKind: null,
            lastCheckedAt: now,
            error: null
          })
        }

        let releaseNotes = parsed.releaseNotes
        let releaseUrl = this.buildReleaseUrl(parsed.version)
        if (!releaseNotes) {
          const gh = await this.fetchGithubReleaseMetadata(parsed.version, fetchImpl)
          if (gh.notes) releaseNotes = gh.notes
          if (gh.htmlUrl) releaseUrl = gh.htmlUrl
        }
        releaseNotes = formatReleaseNotes(releaseNotes)

        if (this.isMacManual && (parsed.incompatibleArch || !parsed.zipFile)) {
          this.macTargetZip = null
          return this.patch({
            phase: 'available',
            stage: null,
            latestVersion: parsed.version,
            releaseNotes,
            releaseUrl,
            incompatibleArch: true,
            downloadKind: null,
            deltaBytes: null,
            fullBytes: null,
            savedPercent: null,
            lastCheckedAt: now,
            error: null
          })
        }

        const targetFile = parsed.zipFile || parsed.files[0] || null
        this.macTargetZip = targetFile
        this.plannedMacBlockMapBuffer = null
        this.plannedMacBlockMap = null
        this.plannedDeltaPlan = null

        let cacheStatus: UpdateStatus['cacheStatus'] = null
        let cachedBaseVersion: string | null = null
        let downloadKind: UpdateStatus['downloadKind'] = 'full'
        let deltaBytes: number | null = null
        const fullBytes = targetFile?.size || null
        let savedPercent: number | null = null
        let fallbackReason: string | null = null
        let fallbackReasonCode: string | null = null

        if (this.isMacManual && this.cacheDir && targetFile) {
          const baseInspect = await inspectBaseCache(this.cacheDir, { verifySha512: false })
          cacheStatus = baseInspect.status
          cachedBaseVersion = baseInspect.baseVersion

          if (baseInspect.status === 'corrupted') {
            fallbackReasonCode = 'cache_corrupted'
            fallbackReason = baseInspect.reason
            this.log(`Base cache corrupted during check: ${baseInspect.reason}`)
          } else if (
            baseInspect.status === 'hit' &&
            process.env.DOWNLOADER_DISABLE_DELTA !== '1' &&
            targetFile.size > 0
          ) {
            try {
              const bmUrl = `${this.feedUrl}${targetFile.url}.blockmap`
              const { buffer: bmBuf } = await fetchBuffer(bmUrl, {
                timeoutMs: 15_000,
                userAgent: `${APP_META.executableName}/${app.getVersion()}`,
                fetchImpl
              })
              const newBm = parseAndValidateBlockMap(bmBuf, targetFile.size)
              const plan = computeDeltaPlan(baseInspect.blockMap, newBm)
              this.plannedMacBlockMapBuffer = bmBuf
              this.plannedMacBlockMap = newBm
              this.plannedDeltaPlan = plan

              if (plan.shouldFallbackToFull) {
                downloadKind = 'full'
                fallbackReasonCode = plan.fallbackReasonCode
                fallbackReason = plan.fallbackReason
              } else {
                downloadKind = 'delta'
                deltaBytes = plan.downloadBytes
                savedPercent = plan.savedPercent
              }
            } catch (err) {
              downloadKind = 'full'
              fallbackReasonCode = 'blockmap_unavailable'
              fallbackReason = sanitizeUpdaterUrl(
                err instanceof Error ? err.message : 'Unable to fetch blockmap'
              )
              this.log(`Pre-plan blockmap failed, will use full download: ${fallbackReason}`)
            }
          }
        }

        return this.patch({
          phase: 'available',
          stage: null,
          latestVersion: parsed.version,
          releaseNotes,
          releaseUrl,
          incompatibleArch: false,
          downloadKind,
          deltaBytes,
          fullBytes,
          savedPercent,
          cachedBaseVersion,
          cacheStatus,
          fallbackReason,
          fallbackReasonCode,
          lastCheckedAt: now,
          error: null
        })
      }

      await autoUpdater.checkForUpdates()
      return this.status()
    } catch (error) {
      if (silent) {
        return this.patch({ phase: 'idle', stage: null, error: null })
      }
      return this.patch({
        phase: 'error',
        stage: null,
        lastCheckedAt: new Date().toISOString(),
        error: sanitizeUpdaterUrl(
          error instanceof Error ? error.message : 'Failed to check for updates'
        )
      })
    }
  }

  async downloadUpdate(options?: UpdateDownloadOptions): Promise<UpdateStatus> {
    if (this.state.phase === 'downloading') return this.status()
    await this.cacheReadyPromise
    const fetchImpl = await this.syncSessionProxy()

    if (!this.isMacManual && app.isPackaged) {
      this.winEtaSamples = []
      const forceFull = Boolean(options?.forceFull || process.env.DOWNLOADER_DISABLE_DELTA === '1')
      autoUpdater.disableDifferentialDownload = forceFull
      const token = new CancellationToken()
      this.winCancellationToken = token
      this.patch({
        phase: 'downloading',
        stage: 'downloading',
        percent: 0,
        transferred: 0,
        total: 0,
        bytesPerSecond: 0,
        etaSeconds: null,
        downloadKind: forceFull ? 'full' : this.state.downloadKind,
        fallbackReason: forceFull ? 'Manual full download selected' : null,
        fallbackReasonCode: forceFull ? 'manual_full' : null,
        error: null
      })
      try {
        await autoUpdater.downloadUpdate(token)
      } catch (error) {
        if (
          token.cancelled ||
          (error instanceof Error && error.name === 'CancellationError')
        ) {
          return this.status()
        }
        this.patch({
          phase: 'error',
          stage: null,
          error: sanitizeUpdaterUrl(
            error instanceof Error ? error.message : 'Failed to download update'
          )
        })
      } finally {
        if (this.winCancellationToken === token) {
          this.winCancellationToken = null
        }
      }
      return this.status()
    }

    if (this.state.incompatibleArch) {
      return this.patch({
        phase: 'error',
        stage: null,
        error: `No compatible package found for ${process.arch}. Please download from GitHub Releases.`
      })
    }

    if (!this.macTargetZip || !this.state.latestVersion) {
      await this.checkForUpdates(false)
      if (!this.macTargetZip || !this.state.latestVersion) {
        return this.status()
      }
    }

    const version = this.state.latestVersion
    const targetZip = this.macTargetZip
    const targetUrl = `${this.feedUrl}${targetZip.url}`
    const downloadsDir = app.getPath('downloads')

    if (!this.cacheDir) {
      const destPath = join(downloadsDir, targetZip.url)
      this.macAbortController = new AbortController()
      this.patch({
        phase: 'downloading',
        stage: 'downloading',
        downloadKind: 'full',
        percent: 0,
        transferred: 0,
        total: targetZip.size || 0,
        bytesPerSecond: 0,
        etaSeconds: null,
        error: null
      })
      try {
        await downloadFullFile({
          url: targetUrl,
          destTmpPath: `${destPath}.tmp`,
          expectedSize: targetZip.size || undefined,
          expectedSha512: targetZip.sha512 || undefined,
          signal: this.macAbortController.signal,
          userAgent: `${APP_META.executableName}/${app.getVersion()}`,
          fetchImpl,
          onProgress: (s) =>
            this.patch({
              phase: 'downloading',
              stage: 'downloading',
              transferred: s.transferred,
              total: s.total,
              bytesPerSecond: s.bytesPerSecond,
              percent: s.percent,
              etaSeconds: s.etaSeconds
            }),
          onStageChange: (stage) => this.patch({ stage })
        })
        await rename(`${destPath}.tmp`, destPath)
        return this.patch({
          phase: 'downloaded',
          stage: null,
          percent: 100,
          downloadedPath: destPath,
          error: null
        })
      } catch (err) {
        if (isAbortError(err)) {
          return this.patch({ phase: 'available', stage: null, error: null })
        }
        return this.patch({
          phase: 'error',
          stage: null,
          error: sanitizeUpdaterUrl(err instanceof Error ? err.message : String(err))
        })
      } finally {
        this.macAbortController = null
      }
    }

    const forceFull = Boolean(options?.forceFull || process.env.DOWNLOADER_DISABLE_DELTA === '1')
    let lockPath: string | null = null
    this.macAbortController = new AbortController()
    const signal = this.macAbortController.signal

    this.patch({
      phase: 'downloading',
      stage: 'planning',
      percent: 0,
      transferred: 0,
      total: 0,
      bytesPerSecond: 0,
      etaSeconds: null,
      canRetryExtract: false,
      error: null,
      ...(forceFull
        ? {
            downloadKind: 'full',
            deltaBytes: null,
            savedPercent: null,
            fallbackReason: options?.forceFull ? 'Full download requested by user' : null,
            fallbackReasonCode: options?.forceFull ? 'manual_full' : null
          }
        : {})
    })

    const tempZipPath = join(this.cacheDir, `pending-${version}.${process.pid}.zip.tmp`)

    try {
      lockPath = await acquireCacheLock(this.cacheDir)

      const fullSize = targetZip.size || 200 * 1024 * 1024
      const cacheSpace = await checkDiskSpace(
        this.cacheDir,
        Math.round(fullSize * 1.2 + 50 * 1024 * 1024)
      )
      if (!cacheSpace.ok) {
        throw new Error('Not enough free disk space in cache volume to download update.')
      }
      const dlSpace = await checkDiskSpace(
        downloadsDir,
        Math.round(fullSize * 2.3 + 50 * 1024 * 1024)
      )
      if (!dlSpace.ok) {
        throw new Error('Not enough free disk space in Downloads folder to extract update.')
      }

      let pendingZipPath: string | null = null
      if (!forceFull && targetZip.sha512) {
        pendingZipPath = await getPendingCacheIfValid(this.cacheDir, version, targetZip.sha512)
        if (pendingZipPath) {
          this.log(`Reusing verified pending zip cache for v${version}`)
        }
      }

      if (!pendingZipPath) {
        let blockMapBuf = this.plannedMacBlockMapBuffer
        let newBlockMap = this.plannedMacBlockMap
        let downloadedWithDelta = false

        if (!forceFull) {
          try {
            const baseInspect = await inspectBaseCache(this.cacheDir, { verifySha512: true })
            this.patch({
              cacheStatus: baseInspect.status,
              cachedBaseVersion: baseInspect.baseVersion
            })

            if (baseInspect.status === 'corrupted') {
              throw new DeltaFallbackError('cache_corrupted', baseInspect.reason)
            }
            if (baseInspect.status !== 'hit') {
              throw new DeltaFallbackError('cache_corrupted', 'No local base cache available')
            }

            if (!blockMapBuf || !newBlockMap) {
              const bmRes = await fetchBuffer(`${targetUrl}.blockmap`, {
                timeoutMs: 20_000,
                signal,
                userAgent: `${APP_META.executableName}/${app.getVersion()}`,
                fetchImpl
              })
              blockMapBuf = bmRes.buffer
              newBlockMap = parseAndValidateBlockMap(blockMapBuf, targetZip.size || undefined)
            }

            const plan =
              this.plannedDeltaPlan || computeDeltaPlan(baseInspect.blockMap, newBlockMap)
            if (plan.shouldFallbackToFull) {
              throw new DeltaFallbackError(
                plan.fallbackReasonCode || 'low_savings',
                plan.fallbackReason || 'Delta savings too small'
              )
            }

            this.patch({
              downloadKind: 'delta',
              deltaBytes: plan.downloadBytes,
              fullBytes: targetZip.size || plan.totalBytes,
              savedPercent: plan.savedPercent,
              total: plan.downloadBytes,
              fallbackReason: null,
              fallbackReasonCode: null
            })

            this.log(
              `Starting macOS delta download v${version}: ${plan.downloadBytes} B across ${plan.ranges.length} ranges`
            )

            await downloadDeltaFile({
              url: targetUrl,
              oldZipPath: baseInspect.baseZipPath,
              plan,
              destTmpPath: tempZipPath,
              expectedSize: targetZip.size || plan.totalBytes,
              expectedSha512: targetZip.sha512,
              signal,
              userAgent: `${APP_META.executableName}/${app.getVersion()}`,
              fetchImpl,
              onStageChange: (stage) => this.patch({ stage }),
              onProgress: (s) =>
                this.patch({
                  phase: 'downloading',
                  stage: 'downloading',
                  transferred: s.transferred,
                  total: s.total,
                  bytesPerSecond: s.bytesPerSecond,
                  percent: s.percent,
                  etaSeconds: s.etaSeconds
                })
            })
            downloadedWithDelta = true
          } catch (err) {
            if (isAbortError(err)) throw err

            const reasonCode =
              err instanceof DeltaFallbackError ? err.code : 'range_failed'
            const reasonMsg = sanitizeUpdaterUrl(
              err instanceof Error ? err.message : String(err)
            )
            this.log(`Delta failed (${reasonCode}), falling back to full download: ${reasonMsg}`)

            if (this.state.cacheStatus !== 'miss') {
              this.patch({
                downloadKind: 'full',
                deltaBytes: null,
                savedPercent: null,
                transferred: 0,
                total: targetZip.size || 0,
                percent: 0,
                bytesPerSecond: 0,
                etaSeconds: null,
                fallbackReasonCode: reasonCode,
                fallbackReason: reasonMsg
              })
            }
          }
        }

        if (!downloadedWithDelta) {
          this.patch({
            downloadKind: 'full',
            deltaBytes: null,
            savedPercent: null,
            transferred: 0,
            total: targetZip.size || 0,
            percent: 0,
            bytesPerSecond: 0,
            etaSeconds: null
          })

          const fullRes = await downloadFullFile({
            url: targetUrl,
            destTmpPath: tempZipPath,
            expectedSize: targetZip.size || undefined,
            expectedSha512: targetZip.sha512 || undefined,
            signal,
            userAgent: `${APP_META.executableName}/${app.getVersion()}`,
            fetchImpl,
            onStageChange: (stage) => this.patch({ stage }),
            onProgress: (s) =>
              this.patch({
                phase: 'downloading',
                stage: 'downloading',
                transferred: s.transferred,
                total: s.total,
                bytesPerSecond: s.bytesPerSecond,
                percent: s.percent,
                etaSeconds: s.etaSeconds
              })
          })

          if (!blockMapBuf) {
            try {
              const bmRes = await fetchBuffer(`${targetUrl}.blockmap`, {
                timeoutMs: 15_000,
                signal,
                userAgent: `${APP_META.executableName}/${app.getVersion()}`,
                fetchImpl
              })
              parseAndValidateBlockMap(bmRes.buffer, fullRes.size)
              blockMapBuf = bmRes.buffer
            } catch {
              blockMapBuf = null
            }
          }

          pendingZipPath = await savePendingCache(this.cacheDir, tempZipPath, blockMapBuf, {
            version,
            arch: process.arch,
            fileName: targetZip.url,
            size: fullRes.size,
            sha512: fullRes.sha512,
            savedAt: new Date().toISOString()
          })
        } else {
          pendingZipPath = await savePendingCache(this.cacheDir, tempZipPath, blockMapBuf, {
            version,
            arch: process.arch,
            fileName: targetZip.url,
            size: targetZip.size,
            sha512: targetZip.sha512,
            savedAt: new Date().toISOString()
          })
        }
      }

      this.patch({
        stage: 'extracting',
        percent: 100,
        bytesPerSecond: 0,
        etaSeconds: null
      })

      try {
        const appPath = await extractAndVerifyMacApp({
          zipPath: pendingZipPath,
          targetParentDir: downloadsDir,
          version,
          expectedArch: process.arch,
          signal
        })

        return this.patch({
          phase: 'downloaded',
          stage: null,
          percent: 100,
          downloadedPath: appPath,
          canRetryExtract: false,
          canSelfInstall: await this.computeCanSelfInstall(appPath),
          error: null
        })
      } catch (extractErr) {
        if (isAbortError(extractErr)) throw extractErr
        return this.patch({
          phase: 'error',
          stage: null,
          canRetryExtract: true,
          error: sanitizeUpdaterUrl(
            extractErr instanceof Error ? extractErr.message : String(extractErr)
          )
        })
      }
    } catch (error) {
      await unlink(tempZipPath).catch(() => {})
      if (isAbortError(error)) {
        return this.patch({
          phase: 'available',
          stage: null,
          percent: 0,
          transferred: 0,
          total: 0,
          bytesPerSecond: 0,
          etaSeconds: null,
          error: null
        })
      }
      return this.patch({
        phase: 'error',
        stage: null,
        bytesPerSecond: 0,
        etaSeconds: null,
        error: sanitizeUpdaterUrl(
          error instanceof Error ? error.message : 'Failed to download update'
        )
      })
    } finally {
      this.macAbortController = null
      await releaseCacheLock(lockPath)
    }
  }

  async cancelDownload(): Promise<UpdateStatus> {
    if (this.state.phase !== 'downloading') return this.status()
    if (!this.isMacManual && app.isPackaged) {
      this.winCancellationToken?.cancel()
      return this.status()
    }
    this.macAbortController?.abort()
    return this.patch({
      phase: 'available',
      stage: null,
      percent: 0,
      transferred: 0,
      total: 0,
      bytesPerSecond: 0,
      etaSeconds: null,
      error: null
    })
  }

  async installUpdate(options?: UpdateInstallOptions): Promise<void> {
    if (!this.isMacManual && app.isPackaged) {
      autoUpdater.quitAndInstall(true, true)
      return
    }

    if (
      options?.retryExtract &&
      this.isMacManual &&
      this.cacheDir &&
      this.state.latestVersion &&
      this.macTargetZip?.sha512
    ) {
      const pendingZipPath = await getPendingCacheIfValid(
        this.cacheDir,
        this.state.latestVersion,
        this.macTargetZip.sha512
      )
      if (pendingZipPath) {
        this.macAbortController = new AbortController()
        this.patch({
          phase: 'downloading',
          stage: 'extracting',
          percent: 100,
          canRetryExtract: false,
          error: null
        })
        try {
          const appPath = await extractAndVerifyMacApp({
            zipPath: pendingZipPath,
            targetParentDir: app.getPath('downloads'),
            version: this.state.latestVersion,
            expectedArch: process.arch,
            signal: this.macAbortController.signal
          })
          this.patch({
            phase: 'downloaded',
            stage: null,
            percent: 100,
            downloadedPath: appPath,
            canRetryExtract: false,
            canSelfInstall: await this.computeCanSelfInstall(appPath),
            error: null
          })
        } catch (err) {
          this.patch({
            phase: 'error',
            stage: null,
            canRetryExtract: true,
            error: sanitizeUpdaterUrl(err instanceof Error ? err.message : String(err))
          })
        } finally {
          this.macAbortController = null
        }
        return
      }
      this.patch({
        phase: 'error',
        stage: null,
        canRetryExtract: false,
        error: 'Cached update archive is no longer available; please download again.'
      })
      return
    }

    if (this.isMacManual && options?.autoReplace) {
      const downloadedAppPath = this.state.downloadedPath
      const targetAppPath = this.runningMacBundlePath()
      if (!downloadedAppPath || !existsSync(downloadedAppPath) || !targetAppPath) {
        this.patch({
          canSelfInstall: false,
          error: 'Unable to locate the downloaded update or the running app bundle.'
        })
        return
      }
      if (!(await canReplaceAppBundle(targetAppPath, downloadedAppPath))) {
        this.patch({
          canSelfInstall: false,
          error:
            'Downloader Pro is running from a read-only location and cannot replace itself. Quit the app and drag Downloader Pro.app into Applications instead.'
        })
        return
      }
      try {
        await scheduleMacSelfInstall({
          newAppPath: downloadedAppPath,
          targetAppPath,
          pid: process.pid,
          workDir: join(app.getPath('userData'), 'updates')
        })
        this.log(`Scheduled macOS self-install: ${downloadedAppPath} -> ${targetAppPath}`)
        this.patch({ error: null })
      } catch (err) {
        this.patch({
          canSelfInstall: false,
          error: sanitizeUpdaterUrl(
            `Failed to start the macOS updater helper: ${
              err instanceof Error ? err.message : String(err)
            }`
          )
        })
        return
      }
      setTimeout(() => app.quit(), 400)
      return
    }

    if (this.state.downloadedPath && existsSync(this.state.downloadedPath)) {
      shell.showItemInFolder(this.state.downloadedPath)
      if (this.isMacManual && options?.quitAndReveal !== false) {
        setTimeout(() => app.quit(), 250)
      }
    }
  }
}

let updaterService: AppUpdaterService | null = null
let handlersRegistered = false

export function setupUpdaterHandlers(_mainWindow: BrowserWindow): AppUpdaterService {
  if (!updaterService) {
    updaterService = new AppUpdaterService()
    updaterService.scheduleStartupCheck()
  }

  if (!handlersRegistered) {
    handlersRegistered = true
    ipcMain.handle('updater-get-status', () => updaterService!.status())
    ipcMain.handle('updater-check', async () => updaterService!.checkForUpdates(false))
    ipcMain.handle('updater-download', async (_event, options?: UpdateDownloadOptions) =>
      updaterService!.downloadUpdate(options)
    )
    ipcMain.handle('updater-cancel', async () => updaterService!.cancelDownload())
    ipcMain.handle('updater-install', async (_event, options?: UpdateInstallOptions) => {
      await updaterService!.installUpdate(options)
      return true
    })
    ipcMain.handle('updater-get-logs', () => updaterService!.getRecentLogs())
    ipcMain.handle('updater-open-releases', async (_event, url?: string) => {
      const target =
        url && /^https:\/\//i.test(url) ? url : updaterService!.status().releaseUrl || APP_META.releasesUrl
      await shell.openExternal(target)
      return true
    })
  }

  return updaterService
}
