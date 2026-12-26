import { ipcMain, BrowserWindow } from 'electron'
import { join } from 'path'
import { type ChildProcess } from 'child_process'
import * as fs from 'fs/promises'
import { getBinaryPath, getJsRuntimeArgs, getProxyArgsAsync } from './utils'
import { createCookieFile, cleanupCookieFile } from './cookie'
import { spawnManaged, killProcessTree } from './process-utils'
import { escapeYtdlpOutputTemplate, sanitizeDownloadFileStem } from './video-title-utils'
import iconv from 'iconv-lite' // ⚠️ 必须引用

const activeDownloads = new Map<string, ChildProcess>()
const canceledIds = new Set<string>()
const taskFiles = new Map<string, Set<string>>()
const taskStartedAt = new Map<string, number>()
// 记录任务状态，防止 UI 闪烁
const lastProgress = new Map<string, { percent: number; totalSize: string }>()

/**
 * 核心解码：强制 Windows 使用 cp936
 */
function decodeOutput(buf: Buffer): string {
  if (process.platform === 'win32') {
    return iconv.decode(buf, 'cp936')
  }
  return buf.toString('utf8')
}

function normalizePath(p: string) {
  return p
    .replace(/[\r\n]+/g, '')
    .replace(/^"+|"+$/g, '')
    .trim()
}

function addTaskFile(id: string, p: string) {
  const real = normalizePath(p)
  if (!real) return null
  const set = taskFiles.get(id) ?? new Set<string>()
  const existed = set.has(real)
  set.add(real)
  taskFiles.set(id, set)
  return existed ? null : real
}

function isSubtitleFile(p: string) {
  return /\.(srt|vtt)$/i.test(p)
}

async function hasExistingSubtitleFile(id: string) {
  const set = taskFiles.get(id)
  if (!set) return false

  for (const p of set) {
    if (!isSubtitleFile(p)) continue
    const st = await fs.stat(p).catch(() => null)
    if (st?.isFile()) return true
  }

  return false
}

async function scanRecentSubtitleFiles(
  id: string,
  savePath: string,
  recordFile: (id: string, p: string) => void
) {
  const startedAt = taskStartedAt.get(id) ?? Date.now()
  const entries = await fs.readdir(savePath, { withFileTypes: true }).catch(() => [])

  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (!isSubtitleFile(entry.name)) continue

    const p = join(savePath, entry.name)
    const st = await fs.stat(p).catch(() => null)
    if (!st?.isFile()) continue
    if (st.mtimeMs + 5000 < startedAt) continue

    recordFile(id, p)
  }
}

function killTree(child: ChildProcess) {
  killProcessTree(child)
}

function stripAnsi(s: string) {
  return s.replace(/\x1b\[[0-9;]*m/g, '')
}

export function setupDownloadHandlers(mainWindow: BrowserWindow) {
  const recordTaskFile = (id: string, p: string) => {
    const real = addTaskFile(id, p)
    if (real) mainWindow.webContents.send('download-file', { id, path: real })
  }

  // 处理进度和日志的统一函数
  const handleProcessOutput = (id: string, rawChunk: Buffer, isErrorStream: boolean) => {
    // 1. 解码
    const text = decodeOutput(rawChunk)
    if (!text) return

    // 2. 捕获路径 (用于删除/清理)
    const lines = text.split(/\r?\n/)
    for (const line of lines) {
      const cleanLine = stripAnsi(line).trim()
      if (!cleanLine) continue

      // 捕获 .part 文件 或 目标文件
      // [download] Destination: D:\Downloads\video.mp4
      const destMatch = cleanLine.match(/\[download\]\s+Destination:\s+(.+)$/)
      if (destMatch?.[1]) recordTaskFile(id, destMatch[1])

      // [ffmpeg] Merging formats into "..."
      const mergeMatch = cleanLine.match(/Merging formats into\s+"(.+?)"/)
      if (mergeMatch?.[1]) recordTaskFile(id, mergeMatch[1])

      const subtitleMatch = cleanLine.match(/Writing video (?:subtitles|automatic captions) to:\s+(.+)$/)
      if (subtitleMatch?.[1]) recordTaskFile(id, subtitleMatch[1])

      const printedFileMatch = cleanLine.match(/^([A-Za-z]:\\.+|\/.+)$/)
      if (
        printedFileMatch?.[1] &&
        /\.(mp4|webm|mkv|m4a|mp3|opus|wav|flac|srt|vtt|ass|ttml)$/i.test(printedFileMatch[1])
      ) {
        recordTaskFile(id, printedFileMatch[1])
      }

      // 简单路径匹配
      if (cleanLine.includes('.part') && (cleanLine.includes(':\\') || cleanLine.startsWith('/'))) {
        // 简单的提取逻辑，尝试提取出路径部分
        const pathMatch = cleanLine.match(/([A-Za-z]:\\[^\s"]+?\.part)|(\/[^\s"]+?\.part)/)
        if (pathMatch) recordTaskFile(id, pathMatch[0])
      }
    }

    // 3. 解析进度
    const cleanText = stripAnsi(text)
    const prev = lastProgress.get(id) ?? { percent: 0, totalSize: '计算中...' }

    let percent = prev.percent
    let totalSize = prev.totalSize

    // 正则：匹配 1.5%
    const pMatch = cleanText.match(/(\d{1,3}(?:\.\d+)?)%/)
    if (pMatch) {
      const val = parseFloat(pMatch[1])
      if (!isNaN(val)) percent = val
    }

    // 正则：匹配大小 (支持 ~ 100MiB 或 100MiB)
    // 这里的关键是忽略前面的乱码，只找 KiB/MiB/GiB 结尾的词
    const sMatch = cleanText.match(/of\s+(?:~\s*)?([\d.]+\s*[KMGTP]i?B)/i)
    if (sMatch?.[1]) {
      totalSize = sMatch[1].replace(/\s+/g, '') // 去除中间空格
    }

    // 更新缓存
    if (percent !== prev.percent || totalSize !== prev.totalSize) {
      lastProgress.set(id, { percent, totalSize })
    }

    // 4. 发送前端 (只要有日志就发，保证左下角日志滚动)
    mainWindow.webContents.send('download-progress', {
      id,
      log: text, // 发送原始解码后的文本，保持换行
      percent,
      totalSize
    })

    // 如果是错误流且包含 error 关键字，通知前端报错
    if (isErrorStream && text.toLowerCase().includes('error') && !text.includes('WARNING')) {
      mainWindow.webContents.send('download-error', { id, error: text })
    }
  }

  ipcMain.handle('cancel-download', (_event, id: string) => {
    canceledIds.add(id)
    const child = activeDownloads.get(id)
    if (child) {
      killTree(child)
      return true
    }
    return false
  })

  ipcMain.on('start-download', async (_event, { id, url, formatId, savePath, isAudioOnly, sessData, subtitleOptions, customTitle, outputFormat }) => {
    const ytDlpPath = getBinaryPath('yt-dlp')
    const ffmpegPath = getBinaryPath('ffmpeg')

    console.log(`[Download] Start: ${url}`)
    await fs.mkdir(savePath, { recursive: true }).catch(() => undefined)
    const cookieFilePath = createCookieFile(sessData)
    const proxyArgs = await getProxyArgsAsync(url)

    // 重置进度
    taskStartedAt.set(id, Date.now())
    lastProgress.set(id, { percent: 0, totalSize: '计算中...' })

    const outputTemplate =
      typeof customTitle === 'string' && customTitle.trim()
        ? `${escapeYtdlpOutputTemplate(sanitizeDownloadFileStem(customTitle))}.%(ext)s`
        : '%(title)s.%(ext)s'

    const args = [
      url,
      '--ffmpeg-location',
      ffmpegPath,
      '-o',
      join(savePath, outputTemplate),
      '--no-playlist',
      '--rm-cache-dir',
      // 关键参数：强制换行，利于正则解析
      '--newline',
      // 打印路径，利于捕获
      '--print',
      'after_move:filepath',
      '--progress',
      '--newline',
      '--user-agent',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      ...getJsRuntimeArgs(),
      ...proxyArgs
    ]

    if (cookieFilePath) args.push('--cookies', cookieFilePath)

    if (subtitleOptions?.mode && subtitleOptions.mode !== 'none') {
      if (subtitleOptions.includeManual) args.push('--write-subs')
      if (subtitleOptions.includeAuto) args.push('--write-auto-subs')

      const languages = Array.isArray(subtitleOptions.languages)
        ? subtitleOptions.languages.filter(Boolean)
        : []
      args.push('--sub-langs', languages.length ? languages.join(',') : 'all')

      if (subtitleOptions.format === 'vtt') {
        args.push('--sub-format', 'vtt/best')
      } else {
        args.push('--sub-format', 'vtt/srv3/best', '--convert-subs', 'srt')
      }
    }

    const videoContainer = outputFormat?.videoContainer === 'mkv' ? 'mkv' : 'mp4'
    const validAudioFormats = new Set(['mp3', 'm4a', 'flac', 'opus'])
    const hasCustomAudioFormat =
      typeof outputFormat?.audioFormat === 'string' &&
      validAudioFormats.has(outputFormat.audioFormat)
    const audioFormat = hasCustomAudioFormat ? outputFormat.audioFormat : 'mp3'

    if (subtitleOptions?.mode === 'subtitle-only') {
      args.push('--skip-download')
    } else if (isAudioOnly && formatId && formatId !== 'best') {
      if (hasCustomAudioFormat) {
        args.push('-f', formatId, '-x', '--audio-format', audioFormat)
      } else {
        args.push('-f', formatId)
      }
    } else if (isAudioOnly) {
      args.push('-x', '--audio-format', audioFormat)
    } else if (formatId) {
      const formatSelector = /[+/[\]]/.test(formatId) ? formatId : `${formatId}+bestaudio/best`
      args.push('-f', formatSelector, '--merge-output-format', videoContainer)
    } else {
      args.push('-f', 'bestvideo+bestaudio/best', '--merge-output-format', videoContainer)
    }

    const downloadProcess = spawnManaged(ytDlpPath, args)

    activeDownloads.set(id, downloadProcess)

    // 监听 stdout
    downloadProcess.stdout?.on('data', (data) => handleProcessOutput(id, data, false))

    // 监听 stderr
    downloadProcess.stderr?.on('data', (data) => handleProcessOutput(id, data, true))

    downloadProcess.on('close', async (code) => {
      activeDownloads.delete(id)
      cleanupCookieFile(cookieFilePath)
      lastProgress.delete(id)

      if (canceledIds.has(id)) {
        canceledIds.delete(id)
        taskFiles.delete(id)
        taskStartedAt.delete(id)
        mainWindow.webContents.send('download-canceled', { id, removed: 0 })
        return
      }

      let finalCode = code
      let finalError = ''
      if (subtitleOptions?.mode === 'subtitle-only') {
        await scanRecentSubtitleFiles(id, savePath, recordTaskFile)
        if (code === 0 && !(await hasExistingSubtitleFile(id))) {
          finalCode = 1
          const languages = Array.isArray(subtitleOptions.languages)
            ? subtitleOptions.languages.filter(Boolean).join(', ')
            : ''
          finalError = languages
            ? `未找到下载完成的字幕文件。可能是该视频没有这些语言的字幕：${languages}。`
            : '未找到下载完成的字幕文件。可能是该视频没有可下载字幕。'
          mainWindow.webContents.send('download-error', {
            id,
            error: finalError
          })
        }
      }

      taskStartedAt.delete(id)
      mainWindow.webContents.send('download-complete', { id, code: finalCode, error: finalError })
    })
  })
}
