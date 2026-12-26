import { ipcMain, dialog, BrowserWindow, shell, app, session } from 'electron'
import Store from 'electron-store'
import * as fs from 'fs/promises'
import { join, dirname, resolve as resolvePath } from 'path'
import type { NetworkConfig } from '../../shared/app-meta'
import { getBinaryPath, getJsRuntimeArgs, getProxyArgsAsync } from './utils'
import {
  createCookieFile,
  cleanupCookieFile,
  getStoredCookie,
  setStoredCookie,
  migrateLegacyPlainCookie
} from './cookie'
import { getElectronProxyConfig, getNetworkConfig, saveNetworkConfig } from './network-config'
import { spawnManaged } from './process-utils'
import { L } from './main-i18n'
import { cleanupHlsCacheEntries } from './hls-downloader'
import { compareYtdlpFormats, formatYtdlpSizeLabel } from './ytdlp-format-utils'
import {
  extractHtmlTitleSignals,
  isUnusableTitle,
  resolveBestVideoTitle
} from './video-title-utils'
import {
  buildPlaylistFromYtdlpJson,
  classifyPlaylistUrl,
  extractFirstUrl
} from './playlist-utils'
import {
  fetchBilibiliFavPlaylist,
  fetchBilibiliSeasonPlaylist,
  fetchBilibiliSeriesPlaylist,
  fetchBilibiliViewCollections
} from './bilibili-playlist'
import type { PlaylistData } from '../../shared/playlist-types'

const store = new Store()

function extractSubtitleTracks(json: any) {
  const tracks: Array<{ lang: string; name?: string; type: 'manual' | 'auto'; formats: string[] }> = []
  const usableFormats = new Set(['srt', 'vtt', 'ass', 'ttml', 'srv3', 'srv2', 'json3'])

  const addTracks = (source: any, type: 'manual' | 'auto') => {
    if (!source || typeof source !== 'object') return
    for (const [lang, items] of Object.entries(source)) {
      const formats = Array.isArray(items)
        ? Array.from(
            new Set(
              items
                .map((item: any) => item?.ext)
                .filter((ext) => ext && usableFormats.has(String(ext).toLowerCase()))
            )
          )
        : []
      if (!formats.length) continue
      tracks.push({ lang, type, formats })
    }
  }

  addTracks(json.subtitles, 'manual')
  addTracks(json.automatic_captions, 'auto')

  return tracks.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'manual' ? -1 : 1
    return a.lang.localeCompare(b.lang)
  })
}

/** 字节 → 统一用 MB 显示（按用户要求：一律"多少兆"，不再混用 KB/GB/MiB） */
const formatBytes = (bytes: number): string => {
  const mb = bytes / 1024 / 1024
  if (mb < 0.1) return '<0.1 MB'
  return mb.toFixed(1) + ' MB'
}

// 🔍 清晰度字符串：优先真实分辨率，format_note 只作为补充
// （YouTube 的 "Premium"/"2160p60" 这类 note 会把分辨率顶掉，
//   导致多行都显示 "Premium"，看不出到底是多少分辨率的流）
const getQualityString = (f: any): string => {
  const note =
    f.format_note && f.format_note !== 'tiny' && f.format_note !== 'undefined'
      ? String(f.format_note)
      : ''

  // 纯音频流：显示码率比显示 "medium/high" 这种 note 更直观
  const audioOnly = (f.vcodec === 'none' || !f.vcodec) && f.acodec && f.acodec !== 'none'
  if (audioOnly) {
    const kbps = f.abr || f.tbr
    if (kbps) return `${Math.round(kbps)} kbps`
    return note || L('仅音频', 'Audio only')
  }

  let res = ''
  if (f.resolution && f.resolution !== 'audio only') res = f.resolution
  else if (f.height) res = `${f.height}p`

  if (res) {
    if (!note || note === res) return res
    return `${res} · ${note}`
  }
  if (note) return note

  if (f.format) {
    const match = f.format.match(/-(\d{3,4}p)/)
    if (match) return match[1]
  }

  if (f.vcodec && f.vcodec !== 'none') return L('未知画质', 'Unknown quality')
  return L('仅音频', 'Audio only')
}

const MAX_GENERIC_TITLE_HTML_BYTES = 262_144

async function fetchHtmlForGenericTitle(targetUrl: string): Promise<string> {
  if (!/^https?:\/\//i.test(targetUrl)) return ''
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 3500)
  try {
    const dlSession = session.fromPartition('persist:hls-sniff')
    await dlSession.setProxy(getElectronProxyConfig()).catch(() => undefined)
    const res = await dlSession.fetch(targetUrl, {
      redirect: 'follow',
      signal: controller.signal
    })
    if (!res.ok) return ''
    const contentType = String(res.headers.get('content-type') || '').toLowerCase()
    if (!contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
      return ''
    }
    if (!res.body || typeof res.body.getReader !== 'function') {
      const text = await res.text()
      return text.slice(0, MAX_GENERIC_TITLE_HTML_BYTES)
    }
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    while (total < MAX_GENERIC_TITLE_HTML_BYTES) {
      const { done, value } = await reader.read()
      if (done || !value) break
      const remaining = MAX_GENERIC_TITLE_HTML_BYTES - total
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining))
        total += remaining
        await reader.cancel().catch(() => undefined)
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')
  } catch {
    return ''
  } finally {
    clearTimeout(timer)
  }
}

export function setupIpcHandlers(mainWindow: BrowserWindow) {
  // 迁移旧版明文 Cookie 至 safeStorage 加密存储
  const legacyCookie = store.get('sessData') as string | undefined
  if (legacyCookie !== undefined) {
    migrateLegacyPlainCookie(legacyCookie, () => store.delete('sessData'))
  }

  // --- 任务持久化 ---
  ipcMain.handle('get-tasks', () => store.get('tasks', []))
  ipcMain.handle('set-tasks', (_event, tasks) => {
    store.set('tasks', tasks || [])
    return true
  })

  // --- 基础配置 ---
  ipcMain.handle('get-saved-path', () => {
    const saved = String(store.get('downloadPath', '') || '').trim()
    return saved || app.getPath('downloads')
  })
  ipcMain.handle('get-cookie', () => getStoredCookie())
  ipcMain.handle('set-cookie', (_event, val: string) => setStoredCookie(val))
  ipcMain.handle('get-network-config', () => getNetworkConfig())
  ipcMain.handle('save-network-config', (_event, patch: Partial<NetworkConfig>) =>
    saveNetworkConfig(patch || {})
  )
  ipcMain.handle('show-item-in-folder', async (_event, filePath: string) => {
    try {
      if (!filePath || typeof filePath !== 'string') return false
      const target = filePath.replace(/\r?\n/g, '').replace(/^"+|"+$/g, '').trim()
      if (!target) return false

      try {
        const st = await fs.stat(target)
        if (st.isDirectory()) {
          const openErr = await shell.openPath(target)
          return !openErr
        }
        shell.showItemInFolder(target)
        return true
      } catch {
        const parent = dirname(target)
        const pst = await fs.stat(parent).catch(() => null)
        if (pst?.isDirectory()) {
          const openErr = await shell.openPath(parent)
          return !openErr
        }
        return false
      }
    } catch (e) {
      console.error('[show-item-in-folder] failed:', e)
      return false
    }
  })

  ipcMain.handle('get-file-size', async (_event, filePath: string) => {
    try {
      if (!filePath || typeof filePath !== 'string') return 0
      const target = filePath.replace(/\r?\n/g, '').replace(/^"+|"+$/g, '').trim()
      const st = await fs.stat(target)
      return st.isFile() ? st.size : 0
    } catch {
      return 0
    }
  })

  ipcMain.handle('select-folder', async () => {
    const { filePaths } = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    if (filePaths[0]) {
      store.set('downloadPath', filePaths[0])
      return filePaths[0]
    }
    return null
  })

  // 分析专用 — 不污染 downloadPath（修复 article 目录嵌套 bug）
  ipcMain.handle('select-analysis-folder', async () => {
    const { filePaths } = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    return filePaths[0] || null
  })

  // 单次下载目录选择 — 仅本次下载生效，不修改全局 downloadPath
  ipcMain.handle('select-download-folder-once', async (_event, defaultPath?: string) => {
    const { filePaths } = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      ...(defaultPath ? { defaultPath } : {})
    })
    return filePaths[0] || null
  })

  // --- 登录窗口 (B站专用) ---
  ipcMain.handle('open-login-window', async () => {
    const loginWin = new BrowserWindow({
      width: 500,
      height: 600,
      autoHideMenuBar: true,
      title: 'Login Bilibili',
      webPreferences: {
        partition: 'persist:bilibili',
        nodeIntegration: false,
        contextIsolation: true
      }
    })
    loginWin.loadURL('https://passport.bilibili.com/login')

    return new Promise((resolve) => {
      let isLogged = false
      const interval = setInterval(async () => {
        if (loginWin.isDestroyed()) {
          clearInterval(interval)
          resolve(null)
          return
        }
        try {
          const cookies = await loginWin.webContents.session.cookies.get({ domain: 'bilibili.com' })
          const sessData = cookies.find((c) => c.name === 'SESSDATA')
          const biliJct = cookies.find((c) => c.name === 'bili_jct')
          if (sessData && biliJct) {
            clearInterval(interval)
            isLogged = true
            const cookieString = cookies.map((c) => `${c.name}=${c.value}`).join('; ')
            setStoredCookie(cookieString)
            loginWin.close()
            resolve(cookieString)
          }
        } catch {}
      }, 1500)

      loginWin.on('closed', () => {
        clearInterval(interval)
        if (!isLogged) resolve(null)
      })
    })
  })

  // Windows 上进程刚被 taskkill 结束时文件句柄可能有短暂锁死，带退避重试删除
  const unlinkWithRetry = async (targetPath: string, retries = 4, delayMs = 250): Promise<boolean> => {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        await fs.unlink(targetPath)
        return true
      } catch (e: any) {
        if (e?.code === 'ENOENT') return true
        if (
          attempt < retries &&
          (e?.code === 'EBUSY' || e?.code === 'EPERM' || e?.code === 'EACCES')
        ) {
          await new Promise((r) => setTimeout(r, delayMs * (attempt + 1)))
          continue
        }
        return false
      }
    }
    return false
  }

  ipcMain.handle(
    'delete-local-file',
    async (_event, filePath: string, title: string, ext: string) => {
      try {
        if (!filePath || !title) return true

        // 1) 生成多个候选标题：原始 / 删除非法字符 / yt-dlp Windows 全角替换规则
        const sanitize = (s: string) => s.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '').trim()
        const ytdlpWinSanitize = (s: string) =>
          s
            .replace(/\|/g, '｜')
            .replace(/:/g, '：')
            .replace(/\?/g, '？')
            .replace(/"/g, '＂')
            .replace(/\*/g, '＊')
            .replace(/</g, '＜')
            .replace(/>/g, '＞')
            .replace(/\//g, '⧸')
            .replace(/\\/g, '⧹')
            .trim()
        // 统一归一化（剔除半角/全角非法符号与多余空格），解决 yt-dlp 全角替换、韩文/日文 cp936 路径乱码与长标题截断
        const normalizeForMatch = (s: string) =>
          s
            .replace(/[<>:"/\\|?*｜：？＂＊＜＞⧸⧹\u0000-\u001F]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase()

        const t1 = title.trim()
        const t2 = sanitize(title)
        const t3 = ytdlpWinSanitize(title)
        const normTitle = normalizeForMatch(title)

        const exts = new Set([ext, 'mp4', 'webm', 'mkv', 'm4a', 'mp3', 'opus'])
        const candidates: string[] = []

        for (const t of new Set([t1, t2, t3])) {
          if (!t) continue
          for (const e of exts) {
            if (!e) continue
            candidates.push(join(filePath, `${t}.${e}`))
            candidates.push(join(filePath, `${t}.${e}.part`))
            candidates.push(join(filePath, `${t}.${e}.ytdl`))
          }
        }

        // 2) 先按候选精确删
        for (const p of candidates) {
          await unlinkWithRetry(p, 2, 200)
        }

        // 3) 再扫描目录：同时支持精确前缀与归一化前缀匹配（覆盖全角替换、.fXXX.webm/.part/.ytdl/.temp/.part-FragN）
        const files = await fs.readdir(filePath).catch(() => [])
        const prefixes = Array.from(new Set([t1, t2, t3].filter(Boolean)))

        const isDeletableMediaOrTemp = (lower: string) =>
          lower.endsWith('.mp4') ||
          lower.endsWith('.webm') ||
          lower.endsWith('.mkv') ||
          lower.endsWith('.m4a') ||
          lower.endsWith('.mp3') ||
          lower.endsWith('.opus') ||
          lower.endsWith('.flv') ||
          lower.endsWith('.ts') ||
          lower.endsWith('.srt') ||
          lower.endsWith('.vtt') ||
          lower.endsWith('.part') ||
          lower.endsWith('.ytdl') ||
          lower.endsWith('.temp') ||
          lower.includes('.part-frag')

        for (const f of files) {
          const lower = f.toLowerCase()
          if (!isDeletableMediaOrTemp(lower)) continue

          const stripSuffixes = f
            .replace(/\.part-frag\d+$/i, '')
            .replace(/\.(part|ytdl|temp)$/i, '')
            .replace(/\.(mp4|webm|mkv|m4a|mp3|opus|flv|ts|srt|vtt)$/i, '')
            .replace(/\.f\d+$/i, '')
          const normFileStem = normalizeForMatch(stripSuffixes)

          const exactMatch = prefixes.some((prefix) => f.startsWith(prefix))
          const normalizedMatch =
            normTitle.length >= 6 &&
            normFileStem.length >= 6 &&
            (normFileStem.startsWith(normTitle) ||
              (normFileStem.length >= 16 && normTitle.startsWith(normFileStem)))

          if (exactMatch || normalizedMatch) {
            await unlinkWithRetry(join(filePath, f), 4, 250)
          }
        }

        const downloadRoot =
          String(store.get('downloadPath', '') || '').trim() || app.getPath('downloads')
        await cleanupHlsCacheEntries({
          searchDirs: [filePath, downloadRoot],
          targetPaths: candidates,
          titles: [title, t1, t2, t3]
        })

        return true
      } catch (e) {
        console.error('[delete-local-file] failed:', e)
        return false
      }
    }
  )

  // ✅ 新接口：按“真实路径数组”删除（用于删除 .part / 合并后的 mp4 / 中间文件）
  ipcMain.handle('delete-local-files', async (_event, paths: string[]) => {
    if (!Array.isArray(paths) || paths.length === 0) return true

    const norm = (p: string) =>
      String(p || '')
        .replace(/\r?\n/g, '')
        .replace(/^"+|"+$/g, '')
        .trim()

    const downloadRoot = String(store.get('downloadPath', '') || '').trim() || app.getPath('downloads')
    const resolvedRoot = resolvePath(downloadRoot)
    const isUnderDownloadRoot = (target: string) => {
      const normalizedTarget = process.platform === 'win32' ? target.toLowerCase() : target
      const normalizedRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot
      const sep = process.platform === 'win32' ? '\\' : '/'
      return normalizedTarget.startsWith(normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`)
    }
    const isAllowedMediaFile = (target: string) =>
      /\.(mp4|webm|mkv|m4a|mp3|opus|wav|flac|flv|ts|srt|vtt|ass|ttml|part|ytdl|temp)$/i.test(target) ||
      /\.part-frag\d+$/i.test(target)

    let ok = true
    const searchDirs = new Set<string>([resolvedRoot])
    const cleanedTargets: string[] = []
    for (const raw of paths) {
      const cleaned = norm(raw)
      if (!cleaned) continue
      const target = resolvePath(cleaned)
      searchDirs.add(dirname(target))
      cleanedTargets.push(target)
      const st = await fs.lstat(target).catch(() => null)
      if (!st) continue
      if (!st.isFile() || (!isUnderDownloadRoot(target) && !isAllowedMediaFile(target))) {
        ok = false
        continue
      }
      const removed = await unlinkWithRetry(target, 4, 250)
      if (!removed) ok = false
    }

    if (cleanedTargets.length > 0) {
      await cleanupHlsCacheEntries({
        searchDirs: Array.from(searchDirs),
        targetPaths: cleanedTargets
      })
    }
    return ok
  })

  const runYtdlpFlatPlaylist = async (
    targetUrl: string,
    sessData: string
  ): Promise<PlaylistData> => {
    const ytDlpPath = getBinaryPath('yt-dlp')
    const cookieFilePath = createCookieFile(sessData)
    const proxyArgs = await getProxyArgsAsync(targetUrl)

    return new Promise((resolve, reject) => {
      const args = [
        targetUrl,
        '-J',
        '--flat-playlist',
        '--yes-playlist',
        '--playlist-end',
        '500',
        '--rm-cache-dir',
        '--socket-timeout',
        '15',
        '--retries',
        '1',
        '--user-agent',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        ...getJsRuntimeArgs(),
        ...proxyArgs
      ]
      if (cookieFilePath) args.push('--cookies', cookieFilePath)

      const child = spawnManaged(ytDlpPath, args)
      const stdoutChunks: Buffer[] = []
      let stderrData = ''
      let settled = false

      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        cleanupCookieFile(cookieFilePath)
        fn()
      }

      child.stdout?.on('data', (data) => {
        stdoutChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data))
      })
      child.stderr?.on('data', (data) => {
        stderrData += String(data)
      })
      child.on('error', (err) => {
        finish(() =>
          reject(
            err?.message ||
              L('无法启动播放列表解析进程', 'Failed to start playlist parser process')
          )
        )
      })
      child.on('close', (code) => {
        finish(() => {
          if (code !== 0) {
            reject(stderrData || L('播放列表解析异常退出', 'Playlist parser exited unexpectedly'))
            return
          }
          try {
            const stdoutText = Buffer.concat(stdoutChunks).toString('utf8')
            const json = JSON.parse(stdoutText)
            const playlist = buildPlaylistFromYtdlpJson(json, targetUrl)
            if (!playlist || playlist.items.length === 0) {
              reject(L('未在合集或播放列表中找到可下载视频', 'No downloadable videos found in playlist'))
              return
            }
            resolve(playlist)
          } catch (e) {
            console.error('Playlist JSON Parse Error:', e)
            reject(
              L('播放列表解析失败: 返回数据格式错误', 'Playlist parse failed: invalid JSON output')
            )
          }
        })
      })
    })
  }

  const analyzePlaylistUrl = async (rawUrl: string, sessData: string): Promise<PlaylistData> => {
    const cleanedUrl = extractFirstUrl(rawUrl)
    const classified = classifyPlaylistUrl(cleanedUrl)

    if (classified.kind === 'bilibili-season' && classified.mid && classified.sid) {
      const apiPlaylist = await fetchBilibiliSeasonPlaylist({
        mid: classified.mid,
        seasonId: classified.sid,
        sourceUrl: cleanedUrl,
        currentBvid: classified.bvid,
        sessData
      }).catch(() => null)
      if (apiPlaylist && apiPlaylist.items.length > 0) return apiPlaylist
    } else if (classified.kind === 'bilibili-series' && classified.mid && classified.sid) {
      const apiPlaylist = await fetchBilibiliSeriesPlaylist({
        mid: classified.mid,
        seriesId: classified.sid,
        sourceUrl: cleanedUrl,
        currentBvid: classified.bvid,
        sessData
      }).catch(() => null)
      if (apiPlaylist && apiPlaylist.items.length > 0) return apiPlaylist
    } else if (classified.kind === 'bilibili-list' && classified.mid && classified.sid) {
      const seasonPlaylist = await fetchBilibiliSeasonPlaylist({
        mid: classified.mid,
        seasonId: classified.sid,
        sourceUrl: cleanedUrl,
        currentBvid: classified.bvid,
        sessData
      }).catch(() => null)
      if (seasonPlaylist && seasonPlaylist.items.length > 0) return seasonPlaylist

      const seriesPlaylist = await fetchBilibiliSeriesPlaylist({
        mid: classified.mid,
        seriesId: classified.sid,
        sourceUrl: cleanedUrl,
        currentBvid: classified.bvid,
        sessData
      }).catch(() => null)
      if (seriesPlaylist && seriesPlaylist.items.length > 0) return seriesPlaylist
    } else if (classified.kind === 'bilibili-favlist' && classified.fid) {
      const favPlaylist = await fetchBilibiliFavPlaylist({
        mediaId: classified.fid,
        sourceUrl: cleanedUrl,
        sessData
      }).catch(() => null)
      if (favPlaylist && favPlaylist.items.length > 0) return favPlaylist
    }

    return runYtdlpFlatPlaylist(cleanedUrl, sessData)
  }

  ipcMain.handle('analyze-playlist', async (_event, { url, sessData }) => {
    const cleanedUrl = extractFirstUrl(url)
    return analyzePlaylistUrl(cleanedUrl, sessData)
  })

  // --- 核心解析逻辑 ---
  ipcMain.handle('analyze-url', async (_event, { url, sessData }) => {
    const cleanedUrl = extractFirstUrl(url)
    const classified = classifyPlaylistUrl(cleanedUrl)

    if (classified.isExplicitPlaylist) {
      const playlist = await analyzePlaylistUrl(cleanedUrl, sessData)
      return { kind: 'playlist', playlist }
    }

    const collectionsPromise: Promise<PlaylistData[]> =
      classified.kind === 'bilibili-video' && (classified.bvid || classified.aid)
        ? fetchBilibiliViewCollections({
            bvid: classified.bvid,
            aid: classified.aid,
            page: classified.page,
            sourceUrl: cleanedUrl,
            sessData
          }).catch(() => [])
        : Promise.resolve([])

    const ytDlpPath = getBinaryPath('yt-dlp')
    const cookieFilePath = createCookieFile(sessData)
    const proxyArgs = await getProxyArgsAsync(cleanedUrl)

    return new Promise((resolve, reject) => {
      const args = [
        cleanedUrl,
        '-J',
        '--no-playlist',
        '--rm-cache-dir',
        '--socket-timeout',
        '12',
        '--retries',
        '1',
        '--user-agent',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        ...getJsRuntimeArgs(),
        ...proxyArgs
      ]
      if (cookieFilePath) args.push('--cookies', cookieFilePath)

      const child = spawnManaged(ytDlpPath, args)
      const stdoutChunks: Buffer[] = []
      let stderrData = ''
      let settled = false

      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        cleanupCookieFile(cookieFilePath)
        fn()
      }

      child.stdout?.on('data', (data) => {
        stdoutChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data))
      })
      child.stderr?.on('data', (data) => {
        stderrData += String(data)
      })
      child.on('error', (err) => {
        finish(() =>
          reject(err?.message || L('解析进程启动失败', 'Failed to start parser process'))
        )
      })

      child.on('close', (code) => {
        finish(async () => {
          if (code === 0) {
            try {
              const stdoutData = Buffer.concat(stdoutChunks).toString('utf8')
              let json = JSON.parse(stdoutData)

              if (json && json._type === 'playlist' && Array.isArray(json.entries)) {
                if (
                  json.entries.length > 1 ||
                  (json.entries.length === 1 && !Array.isArray(json.entries[0]?.formats))
                ) {
                  const playlist = buildPlaylistFromYtdlpJson(json, cleanedUrl)
                  if (playlist && playlist.items.length > 0) {
                    resolve({ kind: 'playlist', playlist })
                    return
                  }
                } else if (json.entries.length === 1 && Array.isArray(json.entries[0]?.formats)) {
                  json = json.entries[0]
                }
              }

              const durationSec = Number(json.duration) || 0
              const rawTitle = String(json.title || json.fulltitle || '').trim()
              const extractorKey = String(json.extractor_key || json.extractor || '').toLowerCase()
              const effectivePageUrl = String(json.webpage_url || cleanedUrl || '').trim()
              let finalTitle = rawTitle

              if (extractorKey === 'generic') {
                const needsHtmlEnrich =
                  isUnusableTitle(rawTitle, effectivePageUrl) ||
                  /\s[-|—–_::·»«/]\s/.test(rawTitle)
                const html = needsHtmlEnrich ? await fetchHtmlForGenericTitle(effectivePageUrl) : ''
                const htmlSignals = html ? extractHtmlTitleSignals(html) : {}
                finalTitle = resolveBestVideoTitle({
                  ...htmlSignals,
                  documentTitle: htmlSignals.documentTitle || rawTitle,
                  pageUrl: effectivePageUrl,
                  mediaUrl: typeof json.url === 'string' ? json.url : undefined
                })
              } else if (isUnusableTitle(rawTitle, effectivePageUrl)) {
                finalTitle = resolveBestVideoTitle({
                  documentTitle: rawTitle,
                  pageUrl: effectivePageUrl
                })
              }

              const rawFormats = Array.isArray(json.formats) ? json.formats : []
              const formats = rawFormats
                .filter((f: any) => f.ext !== 'mhtml')
                .sort((a: any, b: any) => compareYtdlpFormats(a, b))
                .map((f: any) => {
                  const sizeStr = formatYtdlpSizeLabel(f, durationSec, formatBytes, {
                    unknown: L('未知', 'Unknown'),
                    unknownHls: L('未知（分段流）', 'Unknown (HLS)')
                  })
                  const resolutionStr = getQualityString(f)

                  return {
                    format_id: f.format_id,
                    ext: f.ext,
                    resolution: resolutionStr,
                    quality: f.quality,
                    filesize: sizeStr,
                    vcodec: f.vcodec,
                    acodec: f.acodec, // ✅ 新增：ConfirmModal 用来区分 audio/video
                    abr: f.abr,
                    tbr: f.tbr || 0
                  }
                })

              let collections = await collectionsPromise
              if (collections.length === 0 && classified.kind === 'bilibili-video') {
                const resolvedClassified = classifyPlaylistUrl(effectivePageUrl)
                if (
                  resolvedClassified.kind === 'bilibili-video' &&
                  (resolvedClassified.bvid || resolvedClassified.aid) &&
                  (resolvedClassified.bvid !== classified.bvid ||
                    resolvedClassified.aid !== classified.aid)
                ) {
                  collections = await fetchBilibiliViewCollections({
                    bvid: resolvedClassified.bvid,
                    aid: resolvedClassified.aid,
                    page: resolvedClassified.page ?? classified.page,
                    sourceUrl: effectivePageUrl,
                    sessData
                  }).catch(() => [])
                }
              }

              resolve({
                kind: 'video',
                resolvedUrl: effectivePageUrl,
                title: finalTitle,
                rawTitle,
                titleOverridden: Boolean(finalTitle && finalTitle !== rawTitle),
                thumbnail: json.thumbnail,
                duration: json.duration_string,
                formats,
                subtitles: extractSubtitleTracks(json),
                ...(collections.length > 0 ? { collections } : {}),
                ...(classified.playlistHintUrl
                  ? { playlistHintUrl: classified.playlistHintUrl }
                  : {})
              })
            } catch (e) {
              console.error('JSON Parse Error:', e)
              reject(L('解析失败: 返回数据格式错误', 'Parse failed: invalid JSON output'))
            }
          } else {
            reject(stderrData || L('解析进程异常退出', 'Parser process exited unexpectedly'))
          }
        })
      })
    })
  })

  // --- yt-dlp 更新 ---
  ipcMain.handle('update-ytdlp', async () => {
    const ytDlpPath = getBinaryPath('yt-dlp')
    const proxyArgs = await getProxyArgsAsync('https://github.com/yt-dlp/yt-dlp')
    return new Promise((resolve) => {
      const child = spawnManaged(ytDlpPath, ['-U', ...proxyArgs])
      let stdout = ''
      let stderr = ''

      child.stdout?.on('data', (data) => {
        const text = data.toString()
        stdout += text
        mainWindow.webContents.send('ytdlp-update-progress', { text })
      })

      child.stderr?.on('data', (data) => {
        const text = data.toString()
        stderr += text
        mainWindow.webContents.send('ytdlp-update-progress', { text })
      })

      child.on('close', (code) => {
        const output = stdout + stderr
        // 尝试提取版本号: "Updated yt-dlp to stable@2026.xx.xx"
        const versionMatch = output.match(/Updated yt-dlp to\s+(\S+)/)
        if (code === 0) {
          resolve({
            success: true,
            version: versionMatch?.[1] || 'latest',
            message: L('yt-dlp 更新成功', 'yt-dlp updated successfully')
          })
        } else {
          resolve({
            success: false,
            message: stderr.trim() || stdout.trim() || L(`退出码: ${code}`, `Exit code: ${code}`)
          })
        }
      })

      child.on('error', (err) => {
        resolve({
          success: false,
          message: L(`无法启动 yt-dlp: ${err.message}`, `Failed to start yt-dlp: ${err.message}`)
        })
      })
    })
  })

  ipcMain.handle('restart-app', async () => {
    if (app.isPackaged) {
      app.relaunch()
      app.exit(0)
      return true
    }
    // 开发模式：vite dev server 已随进程退出，无法 relaunch
    // 返回 false 让前端提示用户手动重启
    return false
  })
}
