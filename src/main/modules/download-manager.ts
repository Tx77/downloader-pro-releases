import { session, type BrowserWindow } from 'electron'
import type { DownloadSourceMode, RuntimeDownloadProgress } from '../../shared/runtime-types'
import {
  DownloadCanceledError,
  downloadFileWithResume,
  type FetchLike
} from './download-core'
import { getElectronProxyConfig } from './network-config'
import { L } from './main-i18n'

const RUNTIME_DOWNLOAD_PARTITION = 'runtime-downloads'

interface ActiveDownloadEntry {
  controller: AbortController
  progress: RuntimeDownloadProgress
}

class RuntimeDownloadManager {
  private active = new Map<string, ActiveDownloadEntry>()

  getActiveProgressMap(): Record<string, RuntimeDownloadProgress> {
    const result: Record<string, RuntimeDownloadProgress> = {}
    for (const [key, entry] of this.active.entries()) {
      result[key] = { ...entry.progress }
    }
    return result
  }

  isActive(taskId: string): boolean {
    return this.active.has(taskId)
  }

  cancel(taskId: string): boolean {
    const entry = this.active.get(taskId)
    if (!entry) return false
    entry.controller.abort()
    return true
  }

  private emitProgress(mainWindow: BrowserWindow | null, progress: RuntimeDownloadProgress): void {
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.webContents.send('runtime-download-progress', progress)
  }

  async downloadFile(params: {
    mainWindow: BrowserWindow | null
    taskId: string
    kind: RuntimeDownloadProgress['kind']
    targetId: string
    url: string
    destPath: string
    source: DownloadSourceMode
    expectedSha256: string
    expectedTotalBytes?: number
    keepProgressOnDone?: boolean
  }): Promise<{ destPath: string; sha256: string; bytes: number }> {
    const {
      mainWindow,
      taskId,
      kind,
      targetId,
      url,
      destPath,
      source,
      expectedSha256,
      expectedTotalBytes = 0,
      keepProgressOnDone = false
    } = params

    if (this.active.has(taskId)) {
      throw new Error(L(`任务 ${targetId} 正在下载中`, `Task ${targetId} is already downloading`))
    }

    const controller = new AbortController()
    const initialProgress: RuntimeDownloadProgress = {
      taskId,
      kind,
      targetId,
      phase: 'downloading',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: expectedTotalBytes,
      speedBytesPerSec: 0,
      etaSec: null,
      source,
      message: L('准备连接下载源...', 'Connecting to download source...')
    }
    this.active.set(taskId, { controller, progress: initialProgress })
    this.emitProgress(mainWindow, initialProgress)

    const dlSession = session.fromPartition(RUNTIME_DOWNLOAD_PARTITION)
    await dlSession.setProxy(getElectronProxyConfig())

    const fetchImpl: FetchLike = (input, init) =>
      dlSession.fetch(input, {
        headers: init?.headers,
        signal: init?.signal,
        redirect: init?.redirect || 'follow'
      })

    try {
      const result = await downloadFileWithResume({
        url,
        destPath,
        source,
        expectedSha256,
        expectedTotalBytes,
        fetchImpl,
        signal: controller.signal,
        onProgress: (p) => {
          const next: RuntimeDownloadProgress = {
            taskId,
            kind,
            targetId,
            phase: p.phase,
            percent: p.percent,
            downloadedBytes: p.downloadedBytes,
            totalBytes: p.totalBytes,
            speedBytesPerSec: p.speedBytesPerSec,
            etaSec: p.etaSec,
            source,
            message:
              p.phase === 'verifying'
                ? L('正在校验 SHA256...', 'Verifying SHA256...')
                : L(`下载中 ${p.percent}%`, `Downloading ${p.percent}%`)
          }
          const current = this.active.get(taskId)
          if (current) current.progress = next
          this.emitProgress(mainWindow, next)
        }
      })

      if (!keepProgressOnDone) {
        const doneProgress: RuntimeDownloadProgress = {
          taskId,
          kind,
          targetId,
          phase: 'done',
          percent: 100,
          downloadedBytes: result.bytes,
          totalBytes: result.bytes,
          speedBytesPerSec: 0,
          etaSec: 0,
          source,
          message: L('下载并校验完成', 'Download & verification complete')
        }
        this.active.delete(taskId)
        this.emitProgress(mainWindow, doneProgress)
      }

      return result
    } catch (err) {
      const isCanceled = err instanceof DownloadCanceledError
      const message = err instanceof Error ? err.message : String(err)
      const endProgress: RuntimeDownloadProgress = {
        taskId,
        kind,
        targetId,
        phase: isCanceled ? 'canceled' : 'error',
        percent: this.active.get(taskId)?.progress.percent ?? 0,
        downloadedBytes: this.active.get(taskId)?.progress.downloadedBytes ?? 0,
        totalBytes: this.active.get(taskId)?.progress.totalBytes ?? expectedTotalBytes,
        speedBytesPerSec: 0,
        etaSec: null,
        source,
        message: isCanceled
          ? L('已取消（已保留断点）', 'Canceled (resume data kept)')
          : L(`失败: ${message}`, `Failed: ${message}`),
        error: isCanceled ? undefined : message
      }
      this.active.delete(taskId)
      this.emitProgress(mainWindow, endProgress)
      throw err
    }
  }

  emitExtracting(
    mainWindow: BrowserWindow | null,
    taskId: string,
    kind: RuntimeDownloadProgress['kind'],
    targetId: string,
    source: DownloadSourceMode,
    message = L('正在解压并验证二进制...', 'Extracting and verifying binaries...')
  ): void {
    const progress: RuntimeDownloadProgress = {
      taskId,
      kind,
      targetId,
      phase: 'extracting',
      percent: 100,
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      etaSec: 0,
      source,
      message
    }
    const entry = this.active.get(taskId)
    if (entry) entry.progress = progress
    this.emitProgress(mainWindow, progress)
  }

  finishTask(
    mainWindow: BrowserWindow | null,
    taskId: string,
    kind: RuntimeDownloadProgress['kind'],
    targetId: string,
    source: DownloadSourceMode,
    phase: 'done' | 'error',
    message: string
  ): void {
    this.active.delete(taskId)
    this.emitProgress(mainWindow, {
      taskId,
      kind,
      targetId,
      phase,
      percent: phase === 'done' ? 100 : 0,
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      etaSec: 0,
      source,
      message,
      error: phase === 'error' ? message : undefined
    })
  }
}

export const runtimeDownloadManager = new RuntimeDownloadManager()
