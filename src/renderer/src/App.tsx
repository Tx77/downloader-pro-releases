import { useState, useEffect, useRef, JSX } from 'react'
import { useTranslation } from 'react-i18next'
import i18n, { setUiLanguage } from './i18n'
import {
  Download,
  FolderOpen,
  Music2,
  Link2,
  Trash2,
  Film,
  Captions,
  Users,
  Copy,
  CheckSquare,
  RefreshCw,
  RotateCw,
  ClipboardPaste,
  SlidersHorizontal,
  ShieldCheck,
  Sparkles,
  Globe,
  Languages,
  ArrowUpCircle,
  Check
} from 'lucide-react'
import { APP_META, type NetworkProxyMode } from '../../shared/app-meta'
import {
  computeMappedProgress,
  createProgressTracker,
  parseProgressLogChunk,
  pickMaxActiveEta,
  type ProgressTrackerState
} from '../../shared/download-progress'
import {
  buildBatchTaskTitle,
  deduplicateBatchTitles,
  formatPlaylistQualitySelector,
  joinSaveSubfolder,
  type DownloadOutputFormat,
  type PlaylistData
} from '../../shared/playlist-types'
import type { RuntimeSection } from '../../shared/runtime-types'
import { isVersionNewer, type UpdateStatus } from '../../shared/updater-types'
import './assets/base.css'
import './assets/App.css'
import { Toast, type ToastItem } from './components/Toast'
import {
  ConfirmModal,
  type ConfirmBatchPayload,
  type ConfirmSinglePayload,
  type SubtitleOptions
} from './components/ConfirmModal'
import {
  ConfirmHlsModal,
  type HlsVideo,
  type HlsSniffData
} from './components/ConfirmHlsModal'
import { ConfirmDeleteModal, type DeleteMode } from './components/ConfirmDeleteModal'
import { CookieManager } from './components/CookieManager'
import { VideoAnalysisPanel } from './components/VideoAnalysisPanel'
import { RuntimeCenter } from './components/RuntimeCenter'
import { UpdateModal } from './components/UpdateModal'
import { WindowTitleBar, TacticalSwitchNav, GridJoint } from './components/MarathonHud'
import appLogo from './assets/app-logo.png'

interface DownloadTask {
  id: string
  url: string
  title: string
  status: 'queued' | 'downloading' | 'completed' | 'error' | 'canceled'
  percent: number
  totalSize: string
  downloadedSize?: string
  speed?: string
  speedMb?: number
  eta?: string
  formatId: string | null
  isAudioOnly: boolean
  savePath: string
  ext: string
  log: string
  files: string[]
  subtitleOptions?: SubtitleOptions
  customTitle?: string
  outputFormat?: DownloadOutputFormat
  kind?: 'ytdlp' | 'hls'
  m3u8Url?: string
  referer?: string
  durationSec?: number
  userAgent?: string
  cookie?: string
}

interface SubtitleSegment {
  id: string
  index: number
  startTime: number
  endTime: number
  text: string
  speaker?: string
  speakerSource?: 'detected' | 'manual' | 'ai' | 'unknown'
}

type ActiveView = 'downloads' | 'analysis' | 'interview' | 'settings'
type DownloadFilter = 'all' | 'active' | 'completed'

const SEGMENTS_COUNT = 44
const SPEC_HEIGHTS = [35, 65, 45, 85, 55, 95, 40, 75, 60, 90, 50, 70, 35, 80, 55, 65, 45, 75]

function speedTextToMb(raw: string): number {
  if (!raw) return 0
  const m = raw.match(/([\d.]+)\s*([KMGT])?i?B\/s/i)
  if (!m) return 0
  const val = parseFloat(m[1])
  if (isNaN(val)) return 0
  const unit = (m[2] || '').toUpperCase()
  if (!unit) return val / (1024 * 1024)
  const mult = unit === 'K' ? 1 / 1024 : unit === 'M' ? 1 : unit === 'G' ? 1024 : 1024 * 1024
  return val * mult
}

function formatSpeed(mbPerSec: number): string {
  if (!mbPerSec || mbPerSec <= 0) return '0.0 KB/s'
  if (mbPerSec < 1) return `${(mbPerSec * 1024).toFixed(1)} KB/s`
  return `${mbPerSec.toFixed(1)} MB/s`
}

function cleanIpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '')
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
    .replace(/^Error:\s*/i, '')
    .trim()
}

function sanitizeDisplayUnits(text: string): string {
  if (!text) return text
  return text
    .replace(/KiB\/s/gi, 'KB/s')
    .replace(/MiB\/s/gi, 'MB/s')
    .replace(/GiB\/s/gi, 'GB/s')
    .replace(/KiB/gi, 'KB')
    .replace(/MiB/gi, 'MB')
    .replace(/GiB/gi, 'GB')
}

function sizeTextToMb(raw: string): number {
  if (!raw) return 0
  const m = raw.match(/^\s*~?\s*([\d.]+)\s*([KMGT])i?B\s*$/i)
  if (!m) return 0
  const value = parseFloat(m[1])
  if (isNaN(value)) return 0
  const unit = m[2].toUpperCase()
  const mult = unit === 'K' ? 1 / 1024 : unit === 'M' ? 1 : unit === 'G' ? 1024 : 1024 * 1024
  return value * mult
}

function mbToText(mb: number): string {
  if (!mb || mb <= 0) return ''
  return mb < 0.1 ? '<0.1 MB' : `${mb.toFixed(1)} MB`
}

function toMb(raw: string): string {
  if (!raw) return raw
  const mb = sizeTextToMb(raw)
  return mb > 0 ? mbToText(mb) : raw
}

function detectPlatform(rawUrl: string): string | null {
  const lower = rawUrl.trim().toLowerCase()
  if (!lower) return null
  if (lower.includes('bilibili.com') || lower.includes('b23.tv')) {
    if (
      /\/(?:lists|list)\//.test(lower) ||
      lower.includes('collectiondetail') ||
      lower.includes('seriesdetail') ||
      lower.includes('favlist') ||
      lower.includes('medialist') ||
      /\/(?:bangumi|cheese)\/play\/ss\d+/.test(lower)
    ) {
      return 'BILIBILI · PLAYLIST'
    }
    return 'BILIBILI'
  }
  if (lower.includes('youtube.com') || lower.includes('youtu.be')) {
    if (/youtube\.com\/playlist\?/.test(lower)) {
      return 'YOUTUBE · PLAYLIST'
    }
    return 'YOUTUBE'
  }
  if (/https?:\/\//.test(lower)) return 'WEB / HLS'
  return null
}

const VIEW_META: Record<ActiveView, { num: string; title: string; sub: string }> = {
  downloads: { num: '01', title: 'DOWNLOADS', sub: 'MEDIA INGESTION // QUEUE ENGINE' },
  analysis: { num: '02', title: 'ANALYSIS', sub: 'ASR + LLM // DEEP WORKBENCH' },
  interview: { num: '03', title: 'INTERVIEW', sub: 'SUBTITLE TIMELINE // SPEAKER MAP' },
  settings: { num: '04', title: 'CONFIG', sub: 'SYSTEM CONTROL // PARAMETERS' }
}

function SegmentedProgress({
  percent,
  status
}: {
  percent: number
  status: DownloadTask['status']
}): JSX.Element {
  const clamped = Math.min(100, Math.max(0, percent || 0))
  const filledCount = Math.round((clamped / 100) * SEGMENTS_COUNT)
  const isDownloading = status === 'downloading'

  return (
    <div className={`seg-progress-box ${isDownloading ? 'active' : ''} status-${status}`}>
      <span className="seg-pct">{clamped.toFixed(1)}%</span>
      <span className="seg-bracket">[</span>
      <div className="seg-track">
        {Array.from({ length: SEGMENTS_COUNT }).map((_, i) => {
          const isFilled = i < filledCount
          const isLeading = isDownloading && i === Math.min(filledCount, SEGMENTS_COUNT - 1)
          let cls = 'seg-block'
          if (isLeading) cls += ' leading'
          else if (isFilled) {
            cls += ' filled'
            if (status === 'completed') cls += ' completed'
            else if (status === 'error' || status === 'canceled') cls += ' error'
          } else {
            cls += ' empty-dot'
          }
          return <span key={i} className={cls} />
        })}
      </div>
      <span className="seg-bracket">]</span>
    </div>
  )
}

function App(): JSX.Element {
  const { t } = useTranslation()
  const [savePath, setSavePath] = useState('')
  const [sessData, setSessData] = useState('')
  const [maxConcurrent, setMaxConcurrent] = useState(5)
  const [networkMode, setNetworkMode] = useState<NetworkProxyMode>('system')
  const [networkProxyUrl, setNetworkProxyUrl] = useState('')
  const [networkSaving, setNetworkSaving] = useState(false)
  const [networkFeedback, setNetworkFeedback] = useState<{ ok: boolean; message: string } | null>(
    null
  )

  const [url, setUrl] = useState('')
  const [mode, setMode] = useState<'video' | 'audio'>('video')
  const [isAnalyzing, setIsAnalyzing] = useState(false)
  const [videoData, setVideoData] = useState<any>(null)
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [playlistData, setPlaylistData] = useState<PlaylistData | null>(null)
  const [isLoadingPlaylistHint, setIsLoadingPlaylistHint] = useState(false)
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const toastSeqRef = useRef(0)

  const [view, setView] = useState<ActiveView>('downloads')
  const [runtimeFocusSection, setRuntimeFocusSection] = useState<RuntimeSection | null>(null)
  const [runtimeRevision, setRuntimeRevision] = useState(0)
  const [downloadFilter, setDownloadFilter] = useState<DownloadFilter>('all')
  const [terminalOpen, setTerminalOpen] = useState(false)
  const [analysisIncomingUrl, setAnalysisIncomingUrl] = useState<{ url: string; ts: number } | null>(
    null
  )

  const [tasks, setTasks] = useState<DownloadTask[]>([])
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false)

  const [hlsData, setHlsData] = useState<HlsSniffData | null>(null)
  const [isHlsModalOpen, setIsHlsModalOpen] = useState(false)
  const [retryingTaskIds, setRetryingTaskIds] = useState<string[]>([])
  const [batchMode, setBatchMode] = useState(false)
  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>([])
  const lastSelectedIdRef = useRef<string | null>(null)

  const [globalLogs, setGlobalLogs] = useState<string[]>([])
  const [ytdlpUpdating, setYtdlpUpdating] = useState(false)
  const [ytdlpUpdateResult, setYtdlpUpdateResult] = useState<{
    success: boolean
    version?: string
    message: string
  } | null>(null)
  const [restartNote, setRestartNote] = useState('')
  const [isVideoAnalyzing, setIsVideoAnalyzing] = useState(false)
  const [isUpdateModalOpen, setIsUpdateModalOpen] = useState(false)
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>({
    phase: 'idle',
    stage: null,
    currentVersion: __APP_VERSION__,
    latestVersion: null,
    releaseNotes: null,
    percent: 0,
    bytesPerSecond: 0,
    transferred: 0,
    total: 0,
    mode: window.electron?.platform === 'darwin' ? 'manual-zip' : 'auto',
    releaseUrl: APP_META.releasesUrl
  })
  const logEndRef = useRef<HTMLDivElement>(null)
  const persistTimerRef = useRef<any>(null)
  const tasksLoadedRef = useRef(false)
  const maxStreamMbRef = useRef<Record<string, number>>({})
  const lastFileRef = useRef<Record<string, string>>({})
  const progressTrackRef = useRef<Record<string, ProgressTrackerState>>({})

  const [deleteTargets, setDeleteTargets] = useState<DownloadTask[]>([])
  const [deleteMode, setDeleteMode] = useState<'single' | 'bulk'>('single')
  const [interviewTask, setInterviewTask] = useState<DownloadTask | null>(null)
  const [subtitleSegments, setSubtitleSegments] = useState<SubtitleSegment[]>([])
  const [selectedSpeaker, setSelectedSpeaker] = useState('all')
  const [manualSpeaker, setManualSpeaker] = useState(() =>
    i18n.language?.toLowerCase().startsWith('zh') ? '嘉宾' : 'Speaker 1'
  )
  const [isParsingSubtitle, setIsParsingSubtitle] = useState(false)

  useEffect(() => {
    const init = async () => {
      const savedTasks = await window.electron.getTasks?.()
      if (Array.isArray(savedTasks) && savedTasks.length) {
        const fixed = savedTasks.map((task) => {
          if (task.status === 'downloading' || task.status === 'queued') {
            return { ...task, status: 'error', log: i18n.t('downloads.appRestartInterrupted') }
          }
          return task
        })
        setTasks(fixed)
      }

      const path = await window.electron.getSavedPath()
      if (path) setSavePath(path)

      const cookie = await window.electron.getCookie()
      if (cookie) setSessData(cookie)

      const netCfg = await window.electron.getNetworkConfig?.()
      if (netCfg) {
        setNetworkMode(netCfg.mode || 'system')
        setNetworkProxyUrl(netCfg.customUrl || '')
      }

      const initialUpdate = await window.electron.updaterGetStatus?.().catch(() => null)
      if (initialUpdate) {
        setUpdateStatus(initialUpdate)
      }

      tasksLoadedRef.current = true
    }
    init()

    const offUpdater = window.electron.onUpdaterStatus?.((nextStatus) => {
      setUpdateStatus(nextStatus)
    })

    window.electron.onFile?.(({ id, path }) => {
      const lower = String(path).toLowerCase()
      if (!/\.(part|ytdl|temp)$/.test(lower)) {
        lastFileRef.current[id] = path
      }
      setTasks((prev) =>
        prev.map((t) => {
          if (t.id !== id) return t
          const files = Array.isArray(t.files) ? t.files : []
          if (files.includes(path)) return t
          return { ...t, files: [...files, path] }
        })
      )
    })

    window.electron.onProgress(
      ({
        id,
        log,
        percent,
        totalSize,
        downloadedSize: payloadDownloadedSize,
        speed: payloadSpeed,
        speedMb: payloadSpeedMb
      }) => {
      const tracker = (progressTrackRef.current[id] ||= createProgressTracker())
      const parsed = parseProgressLogChunk(log, tracker)
      const parsedRawPct = parsed.parsedRawPct
      const parsedTotal = parsed.parsedTotal
      const parsedEta = parsed.parsedEta

      let parsedSpeedText: string | null = null
      let parsedSpeedMb: number | null = null
      if (parsed.parsedSpeedRaw) {
        const spdMb = speedTextToMb(parsed.parsedSpeedRaw)
        if (spdMb > 0) {
          parsedSpeedMb = spdMb
          parsedSpeedText = formatSpeed(spdMb)
        }
      }

      const rawSizeSource = parsedTotal || totalSize
      let shownSize: string | null = null
      let streamMb = 0
      if (rawSizeSource) {
        const mb = sizeTextToMb(rawSizeSource)
        if (mb > 0) {
          streamMb = mb
          const prevMax = maxStreamMbRef.current[id] || 0
          const nextMb =
            tracker.streamIndex === 0 && parsed.isEstimatedTotal ? mb : Math.max(prevMax, mb)
          maxStreamMbRef.current[id] = nextMb
          shownSize = mbToText(nextMb)
        } else {
          shownSize = toMb(rawSizeSource)
        }
      }

      setTasks((prev) =>
        prev.map((t) => {
          if (t.id !== id) return t
          if (t.status === 'canceled') return t

          const nextPercent = computeMappedProgress({
            tracker,
            isHls: t.kind === 'hls',
            isAudioOnly: Boolean(t.isAudioOnly),
            isSubtitleOnly: t.subtitleOptions?.mode === 'subtitle-only',
            parsedRawPct,
            payloadPercent: percent
          })

          const downloadedSize =
            payloadDownloadedSize && payloadDownloadedSize.trim()
              ? payloadDownloadedSize
              : streamMb > 0 && parsedRawPct !== null
                ? mbToText((streamMb * parsedRawPct) / 100)
                : t.downloadedSize

          const hasPayloadSpeed =
            (typeof payloadSpeedMb === 'number' && payloadSpeedMb > 0) || Boolean(payloadSpeed)

          return {
            ...t,
            percent: nextPercent,
            totalSize: shownSize || t.totalSize,
            downloadedSize,
            speed: hasPayloadSpeed ? payloadSpeed || t.speed : parsedSpeedText || t.speed,
            speedMb:
              typeof payloadSpeedMb === 'number' && payloadSpeedMb > 0
                ? payloadSpeedMb
                : parsedSpeedMb !== null
                  ? parsedSpeedMb
                  : t.speedMb,
            eta: parsedEta || t.eta,
            log: tracker.isMerging ? i18n.t('downloads.mergingLog') : sanitizeDisplayUnits(log),
            status: 'downloading'
          }
        })
      )

      if (log && log.trim()) {
        setGlobalLogs((prev) => [...prev, log].slice(-100))
      }
    })

    window.electron.onComplete(({ id, code, error }) => {
      setTasks((prev) =>
        prev.map((task) => {
          if (task.id === id) {
            const ok = code === 0
            let finalSize = task.totalSize
            if (ok) {
              if (
                task.totalSize === '计算中...' ||
                task.totalSize === '等待中...' ||
                task.totalSize === i18n.t('downloads.calculating') ||
                task.totalSize === i18n.t('downloads.waiting')
              ) {
                finalSize = i18n.t('common.unknownSize')
              }
            }
            return {
              ...task,
              status: ok ? 'completed' : 'error',
              percent: ok ? 100 : task.percent,
              totalSize: finalSize,
              log: ok
                ? i18n.t('downloads.downloadSuccess')
                : error
                  ? i18n.t('downloads.errorPrefix', { error })
                  : task.log.startsWith('错误:') || task.log.startsWith('Error:') || task.log.startsWith('❌')
                    ? task.log
                    : i18n.t('downloads.downloadFailed')
            }
          }
          return task
        })
      )

      if (code === 0) {
        const finalPath = lastFileRef.current[id]
        if (finalPath && window.electron.getFileSize) {
          window.electron
            .getFileSize(finalPath)
            .then((bytes) => {
              if (bytes > 0) {
                const text = mbToText(bytes / 1024 / 1024)
                setTasks((prev) =>
                  prev.map((task) => (task.id === id ? { ...task, totalSize: text } : task))
                )
              }
            })
            .catch(() => undefined)
        }
      }
      delete maxStreamMbRef.current[id]
      delete progressTrackRef.current[id]
    })

    window.electron.onError(({ id, error }) => {
      setTasks((prev) =>
        prev.map((task) => {
          if (task.id !== id) return task
          if (task.status === 'canceled') return task
          return { ...task, status: 'error', log: i18n.t('downloads.errorPrefix', { error }) }
        })
      )
      showToastMsg(i18n.t('downloads.taskFailedToast'), 'error')
    })

    window.electron.onCanceled(({ id, removed }) => {
      setTasks((prev) =>
        prev.map((task) =>
          task.id === id
            ? { ...task, status: 'canceled', log: i18n.t('downloads.taskCanceled') }
            : task
        )
      )
      if (removed > 0) {
        setGlobalLogs((prev) =>
          [...prev, i18n.t('downloads.cleanedTempFiles', { count: removed })].slice(-100)
        )
      }
    })

    window.electron.onYtdlpUpdateProgress(({ text }) => {
      setGlobalLogs((prev) => [...prev, text.trim()].slice(-100))
    })

    return () => {
      offUpdater?.()
      window.electron.removeListeners && window.electron.removeListeners()
    }
  }, [])

  useEffect(() => {
    if (terminalOpen) {
      logEndRef.current?.scrollIntoView({ behavior: 'smooth' })
    }
  }, [globalLogs, terminalOpen])

  useEffect(() => {
    if (!window.electron.setTasks) return
    if (!tasksLoadedRef.current) return

    if (persistTimerRef.current) clearTimeout(persistTimerRef.current)
    persistTimerRef.current = setTimeout(() => {
      window.electron.setTasks(tasks)
    }, 500)

    return () => {
      if (persistTimerRef.current) clearTimeout(persistTimerRef.current)
    }
  }, [tasks])

  useEffect(() => {
    const activeCount = tasks.filter((t) => t.status === 'downloading').length
    const nextTask = tasks.find((t) => t.status === 'queued')

    if (activeCount < maxConcurrent && nextTask) {
      startTask(nextTask)
    }
  }, [tasks, maxConcurrent])

  const startTask = (task: DownloadTask) => {
    setTasks((prev) =>
      prev.map((item) =>
        item.id === task.id
          ? {
              ...item,
              status: 'downloading',
              log: t('downloads.connecting'),
              totalSize:
                item.totalSize && item.totalSize !== t('downloads.waiting')
                  ? item.totalSize
                  : t('downloads.calculating')
            }
          : item
      )
    )

    if (task.kind === 'hls' && task.m3u8Url) {
      window.electron.startDownloadHls({
        id: task.id,
        m3u8Url: task.m3u8Url,
        referer: task.referer || task.url,
        savePath: task.savePath,
        title: task.title,
        isAudioOnly: task.isAudioOnly,
        expectedDurationSec: task.durationSec,
        userAgent: task.userAgent,
        cookie: task.cookie
      })
      return
    }

    window.electron.startDownload(
      task.url,
      task.formatId,
      task.savePath,
      task.isAudioOnly,
      sessData,
      task.id,
      task.subtitleOptions,
      task.customTitle,
      task.outputFormat
    )
  }

  const showToastMsg = (msg: string, type: 'success' | 'error' = 'success') => {
    const id = Date.now() * 1000 + (++toastSeqRef.current % 1000)
    setToasts((prev) => [{ id, message: msg, type }, ...prev].slice(0, 3))
  }

  const dismissToast = (id: number) => {
    setToasts((prev) => prev.filter((item) => item.id !== id))
  }

  const handlePasteUrl = async () => {
    try {
      const text = await navigator.clipboard.readText()
      if (text?.trim()) {
        setUrl(text.trim())
        showToastMsg(t('downloads.pasteSuccess'))
      }
    } catch {
      showToastMsg(t('downloads.pasteError'), 'error')
    }
  }

  const handleSendToAnalysis = (targetUrl: string) => {
    const cleaned = targetUrl.trim()
    if (!cleaned) {
      showToastMsg(t('downloads.enterUrlFirst'), 'error')
      return
    }
    setAnalysisIncomingUrl({ url: cleaned, ts: Date.now() })
    setView('analysis')
    showToastMsg(t('downloads.loadedAnalysis'))
  }

  const handleAnalyze = async () => {
    if (!url.trim()) return showToastMsg(t('downloads.enterLink'), 'error')
    if (!savePath) return showToastMsg(t('downloads.selectSaveDirFirst'), 'error')

    setIsAnalyzing(true)
    setVideoData(null)
    setPlaylistData(null)
    try {
      const data = await window.electron.analyzeUrl({ url: url.trim(), sessData })
      if (data?.kind === 'playlist' && data.playlist) {
        setPlaylistData(data.playlist)
        setIsModalOpen(true)
      } else {
        setVideoData(data)
        setIsModalOpen(true)
      }
    } catch (err) {
      setGlobalLogs((prev) =>
        [...prev, t('downloads.parseErrorLog', { err: String(err) })].slice(-100)
      )
      await fallbackToHlsSniff()
    } finally {
      setIsAnalyzing(false)
    }
  }

  const handleLoadPlaylistHint = async (playlistUrl: string) => {
    if (isLoadingPlaylistHint) return
    setIsLoadingPlaylistHint(true)
    try {
      const data = await window.electron.analyzePlaylist({ url: playlistUrl, sessData })
      if (!data || !data.items?.length) {
        showToastMsg(t('downloads.playlistLoadFailedToast'), 'error')
        return
      }
      setPlaylistData(data)
      setIsModalOpen(true)
    } catch (err) {
      const reason = cleanIpcError(err)
      showToastMsg(reason || t('downloads.playlistLoadFailedToast'), 'error')
      setGlobalLogs((prev) =>
        [...prev, t('downloads.parseErrorLog', { err: reason || String(err) })].slice(-100)
      )
    } finally {
      setIsLoadingPlaylistHint(false)
    }
  }

  const handleConfirmBatch = ({
    playlist,
    items,
    mediaMode,
    qualityPreset,
    videoContainer,
    audioFormat,
    subtitleOptions,
    folderName,
    createSubfolder,
    prefixIndex,
    savePath: overrideSavePath
  }: ConfirmBatchPayload) => {
    setIsModalOpen(false)
    if (!playlist || !items.length) return

    const baseDir = overrideSavePath || savePath
    const targetSavePath = createSubfolder
      ? joinSaveSubfolder(baseDir, folderName || playlist.title)
      : baseDir
    const isAudio = mediaMode === 'audio'
    const formatId = isAudio ? null : formatPlaylistQualitySelector(qualityPreset)
    const outputFormat: DownloadOutputFormat = isAudio
      ? { audioFormat }
      : { videoContainer }
    const ext =
      subtitleOptions.mode === 'subtitle-only'
        ? subtitleOptions.format
        : isAudio
          ? audioFormat
          : videoContainer

    const rawTitles = items.map((item) =>
      buildBatchTaskTitle(item.title, item.index, playlist.items.length, prefixIndex)
    )
    const finalTitles = deduplicateBatchTitles(rawTitles)

    const newTasks: DownloadTask[] = items.map((item, idx) => {
      const finalTitle = finalTitles[idx]
      return {
        id: crypto.randomUUID(),
        url: item.url,
        title: finalTitle,
        customTitle: finalTitle,
        status: 'queued',
        percent: 0,
        totalSize: t('downloads.waiting'),
        formatId,
        isAudioOnly: isAudio,
        savePath: targetSavePath,
        ext,
        log: t('downloads.queuedLog'),
        files: [],
        subtitleOptions,
        outputFormat
      }
    })

    setTasks((prev) => [...prev, ...newTasks])
    setUrl('')
    setPlaylistData(null)
    setVideoData(null)
    showToastMsg(
      newTasks.length > 1
        ? t('downloads.hlsAddedQueueBatch', { count: newTasks.length })
        : t('downloads.hlsAddedQueueSingle')
    )
    setGlobalLogs((prev) =>
      [
        ...prev,
        t('downloads.playlistQueuedLog', {
          title: folderName || playlist.title,
          count: newTasks.length
        })
      ].slice(-100)
    )
  }

  const fallbackToHlsSniff = async () => {
    setGlobalLogs((prev) => [...prev, t('downloads.hlsFallbackLog')].slice(-100))
    try {
      const sniff = await window.electron.analyzeUrlHls({ url: url.trim() })
      setHlsData(sniff)
      setIsHlsModalOpen(true)
      setGlobalLogs((prev) =>
        [
          ...prev,
          t('downloads.hlsSniffFoundLog', {
            candidates: sniff.candidates,
            count: sniff.videos.length
          })
        ].slice(-100)
      )
    } catch (e: any) {
      const reason = cleanIpcError(e)
      const toastText = reason
        ? reason.length > 120
          ? `${reason.slice(0, 117)}...`
          : reason
        : t('downloads.parseFailedToast')
      showToastMsg(toastText, 'error')
      setGlobalLogs((prev) =>
        [...prev, t('downloads.hlsSniffErrorLog', { err: reason || String(e) })].slice(-100)
      )
    }
  }

  const handleConfirmHls = (videos: HlsVideo[]) => {
    setIsHlsModalOpen(false)
    if (!videos.length || !hlsData) return

    const pageUrl = hlsData.pageUrl
    const referer = hlsData.referer

    const newTasks: DownloadTask[] = videos.map((v) => ({
      id: crypto.randomUUID(),
      url: pageUrl,
      title: v.title,
      status: 'queued',
      percent: 0,
      totalSize: t('downloads.waiting'),
      formatId: null,
      isAudioOnly: mode === 'audio',
      savePath,
      ext: mode === 'audio' ? 'mp3' : 'mp4',
      log: t('downloads.hlsQueuedLog'),
      files: [],
      kind: 'hls' as const,
      m3u8Url: v.url,
      referer,
      durationSec: v.durationSec,
      userAgent: hlsData.userAgent,
      cookie: hlsData.cookie
    }))

    setTasks((prev) => [...prev, ...newTasks])
    setUrl('')
    setHlsData(null)
    showToastMsg(
      newTasks.length > 1
        ? t('downloads.hlsAddedQueueBatch', { count: newTasks.length })
        : t('downloads.hlsAddedQueueSingle')
    )
    setGlobalLogs((prev) =>
      [...prev, `[QUEUE] ${newTasks.map((item) => item.title).join(' / ').slice(0, 160)}`].slice(
        -100
      )
    )
  }

  const handleConfirmSingle = ({
    mediaMode,
    formatId,
    videoContainer,
    audioFormat,
    subtitleOptions,
    title,
    titleEdited,
    savePath: overrideSavePath
  }: ConfirmSinglePayload) => {
    setIsModalOpen(false)

    const selectedFormat = formatId
      ? videoData?.formats.find((f: any) => f.format_id === formatId)
      : null
    if (formatId && !selectedFormat) {
      return showToastMsg(t('downloads.formatInvalid'), 'error')
    }

    const isAudio = mediaMode === 'audio'
    const finalTitle = title.trim() || videoData?.title || 'video'
    const outputFormat: DownloadOutputFormat | undefined = isAudio
      ? audioFormat
        ? { audioFormat }
        : undefined
      : { videoContainer }

    const newTask: DownloadTask = {
      id: crypto.randomUUID(),
      url: videoData?.resolvedUrl || url.trim(),
      title: finalTitle,
      customTitle: titleEdited ? finalTitle : undefined,
      status: 'queued',
      percent: 0,
      totalSize: t('downloads.waiting'),
      formatId,
      isAudioOnly: isAudio,
      savePath: overrideSavePath || savePath,
      ext:
        subtitleOptions.mode === 'subtitle-only'
          ? subtitleOptions.format
          : isAudio
            ? audioFormat || selectedFormat?.ext || 'mp3'
            : videoContainer,
      log: t('downloads.queuedLog'),
      files: [],
      subtitleOptions,
      outputFormat
    }

    setTasks((prev) => [...prev, newTask])
    setPlaylistData(null)
    showToastMsg(t('downloads.hlsAddedQueueSingle'))
    setUrl('')
  }

  const handleDeleteClick = (task: DownloadTask) => {
    setDeleteMode('single')
    setDeleteTargets([task])
    setIsDeleteModalOpen(true)
  }

  const isFinishedTask = (t: DownloadTask) =>
    t.status === 'completed' || t.status === 'error' || t.status === 'canceled'

  const finishedTasks = tasks.filter(isFinishedTask)
  const activeTasks = tasks.filter((t) => t.status === 'downloading' || t.status === 'queued')
  const downloadingCount = tasks.filter((t) => t.status === 'downloading').length
  const queuedCount = tasks.filter((t) => t.status === 'queued').length
  const errorCount = tasks.filter((t) => t.status === 'error').length
  const totalSpeedMb = tasks
    .filter((t) => t.status === 'downloading')
    .reduce((sum, t) => sum + (t.speedMb || 0), 0)
  const maxActiveEta = pickMaxActiveEta(tasks)

  const handleDeleteAllClick = () => {
    if (finishedTasks.length === 0) return
    setDeleteMode('bulk')
    setDeleteTargets([...finishedTasks])
    setIsDeleteModalOpen(true)
  }

  const handleConfirmDelete = async (mode: DeleteMode) => {
    if (!deleteTargets.length) return

    setIsDeleteModalOpen(false)

    const targets = [...deleteTargets]
    setDeleteTargets([])

    const deleteFile = mode !== 'record-only'
    const removeRecord = mode !== 'file-only'

    const needCancel = targets.filter((t) => t.status === 'downloading' || t.status === 'queued')
    if (needCancel.length > 0) {
      await Promise.allSettled(
        needCancel.map(async (t) => {
          const ok = await window.electron.cancelDownload(t.id)
          if (!ok) await window.electron.cancelDownloadHls(t.id)
        })
      )
      // Windows 上 taskkill 后进程释放文件句柄有短暂延迟，等待后再删临时文件避免 EBUSY 锁死
      if (deleteFile) {
        await new Promise((r) => setTimeout(r, 600))
      }
    }

    if (deleteFile) {
      const paths: string[] = []
      for (const t of targets) {
        if (Array.isArray(t.files) && t.files.length > 0) {
          for (const p of t.files) {
            paths.push(p)
            if (!p.endsWith('.part')) paths.push(`${p}.part`)
            if (!p.endsWith('.ytdl')) paths.push(`${p}.ytdl`)
            if (!p.endsWith('.temp')) paths.push(`${p}.temp`)
          }
        }
        // 无论任务是否已完成，都按目录+标题兜底扫一遍（覆盖 .part / .ytdl / .fXXX.mp4.part 等临时文件）
        if (t.savePath && t.title) {
          await window.electron.deleteLocalFile(t.savePath, t.title, t.ext)
        }
      }

      const uniq = Array.from(new Set(paths)).filter(Boolean)
      if (uniq.length && window.electron.deleteLocalFiles) {
        await window.electron.deleteLocalFiles(uniq)
      }
    }

    const removeIds = new Set(targets.map((t) => t.id))
    setSelectedTaskIds((prev) => prev.filter((id) => !removeIds.has(id)))
    if (removeRecord) {
      setTasks((prev) => prev.filter((item) => !removeIds.has(item.id)))
      if (batchMode && tasks.length <= removeIds.size) {
        setBatchMode(false)
        lastSelectedIdRef.current = null
      }
    } else {
      setTasks((prev) =>
        prev.map((item) =>
          removeIds.has(item.id)
            ? { ...item, files: [], log: t('downloads.fileDeletedKeepRecord') }
            : item
        )
      )
    }

    const msg =
      mode === 'file-only'
        ? t('downloads.deletedFileKeepRecordToast')
        : deleteMode === 'bulk'
          ? mode === 'record-and-file'
            ? t('downloads.purgedBatchWithFiles', { count: targets.length })
            : t('downloads.purgedBatchOnly', { count: targets.length })
          : mode === 'record-and-file'
            ? t('downloads.deletedTaskAndFile')
            : t('downloads.taskRemoved')

    showToastMsg(msg, 'success')
  }

  const handleCancelTask = async (id: string) => {
    const target = tasks.find((item) => item.id === id)
    if (target?.status === 'queued') {
      setTasks((prev) =>
        prev.map((item) =>
          item.id === id ? { ...item, status: 'canceled', log: t('downloads.taskCanceled') } : item
        )
      )
      showToastMsg(t('downloads.taskCanceled'))
      return
    }

    try {
      let ok = await window.electron.cancelDownload(id)
      if (!ok) ok = await window.electron.cancelDownloadHls(id)
      if (!ok) {
        showToastMsg(t('downloads.cancelFailedNoProc'), 'error')
        return
      }
      setTasks((prev) =>
        prev.map((item) =>
          item.id === id ? { ...item, status: 'canceled', log: t('downloads.taskCanceled') } : item
        )
      )
      showToastMsg(t('downloads.taskCanceled'))
    } catch (e: any) {
      showToastMsg(t('downloads.cancelFailedErr', { err: String(e) }), 'error')
    }
  }

  const isHlsLinkExpiredLog = (log?: string): boolean =>
    /401|403|过期|expired|forbidden|rejected/i.test(String(log || ''))

  const canResumeTask = (task: DownloadTask): boolean =>
    task.status !== 'completed' && task.log !== t('downloads.fileDeletedKeepRecord')

  const shouldResniffHls = (task: DownloadTask): boolean =>
    task.kind === 'hls' && (!task.m3u8Url || isHlsLinkExpiredLog(task.log))

  const handleRedownload = async (task: DownloadTask) => {
    if (task.status === 'downloading' || task.status === 'queued') {
      return showToastMsg(t('downloads.taskRunning'), 'error')
    }
    if (retryingTaskIds.includes(task.id)) {
      return
    }

    const resuming = canResumeTask(task)
    const enqueue = (patch: {
      m3u8Url?: string
      referer?: string
      durationSec?: number
      userAgent?: string
      cookie?: string
      percent?: number
      downloadedSize?: string
      totalSize?: string
      log: string
    }) => {
      const newTask: DownloadTask = {
        id: crypto.randomUUID(),
        url: task.url,
        title: task.title,
        status: 'queued',
        percent: patch.percent ?? 0,
        totalSize: patch.totalSize ?? t('downloads.waiting'),
        downloadedSize: patch.downloadedSize,
        formatId: task.formatId,
        isAudioOnly: task.isAudioOnly,
        savePath: task.savePath || savePath,
        ext: task.ext,
        log: patch.log,
        files: [],
        subtitleOptions: task.subtitleOptions,
        customTitle: task.customTitle,
        outputFormat: task.outputFormat,
        kind: task.kind,
        m3u8Url: patch.m3u8Url,
        referer: patch.referer,
        durationSec: patch.durationSec ?? task.durationSec,
        userAgent: patch.userAgent ?? task.userAgent,
        cookie: patch.cookie ?? task.cookie
      }
      setTasks((prev) => [...prev.filter((item) => item.id !== task.id), newTask])
      setSelectedTaskIds((prev) => prev.filter((id) => id !== task.id))
    }

    if (task.kind === 'hls' && !shouldResniffHls(task)) {
      enqueue({
        m3u8Url: task.m3u8Url,
        referer: task.referer || task.url,
        durationSec: task.durationSec,
        userAgent: task.userAgent,
        cookie: task.cookie,
        percent: resuming ? task.percent : 0,
        downloadedSize: resuming ? task.downloadedSize : undefined,
        totalSize: resuming ? task.totalSize : undefined,
        log: resuming ? t('downloads.hlsResumeLog') : t('downloads.queuedLog')
      })
      showToastMsg(resuming ? t('downloads.hlsResumeToast') : t('downloads.resniffSuccess'))
      return
    }

    if (task.kind === 'hls') {
      setRetryingTaskIds((prev) => (prev.includes(task.id) ? prev : [...prev, task.id]))
      setTasks((prev) =>
        prev.map((item) =>
          item.id === task.id ? { ...item, log: t('downloads.resniffingCardLog') } : item
        )
      )
      setGlobalLogs((prev) =>
        [...prev, t('downloads.resniffLog', { title: task.title })].slice(-100)
      )
      try {
        const sniff = await window.electron.analyzeUrlHls({ url: task.url })
        const match = sniff.videos.find((v) => v.title === task.title) || sniff.videos[0]
        if (!match) throw new Error(t('downloads.resniffNotFound'))
        enqueue({
          m3u8Url: match.url,
          referer: sniff.referer,
          durationSec: match.durationSec,
          userAgent: sniff.userAgent,
          cookie: sniff.cookie,
          percent: resuming ? task.percent : 0,
          downloadedSize: resuming ? task.downloadedSize : undefined,
          totalSize: resuming ? task.totalSize : undefined,
          log: resuming ? t('downloads.hlsResumeLog') : t('downloads.hlsResniffLog')
        })
        showToastMsg(resuming ? t('downloads.hlsResumeToast') : t('downloads.resniffSuccess'))
      } catch (e: any) {
        const reason = cleanIpcError(e)
        const toastText = reason
          ? reason.length > 120
            ? `${reason.slice(0, 117)}...`
            : reason
          : t('downloads.resniffFailed')
        setTasks((prev) =>
          prev.map((item) =>
            item.id === task.id
              ? { ...item, log: t('downloads.errorPrefix', { error: toastText }) }
              : item
          )
        )
        showToastMsg(toastText, 'error')
        setGlobalLogs((prev) =>
          [...prev, t('downloads.resniffErrLog', { err: reason || String(e) })].slice(-100)
        )
      } finally {
        setRetryingTaskIds((prev) => prev.filter((id) => id !== task.id))
      }
      return
    }

    enqueue({
      percent: resuming ? task.percent : 0,
      downloadedSize: resuming ? task.downloadedSize : undefined,
      totalSize: resuming ? task.totalSize : undefined,
      log: resuming ? t('downloads.hlsResumeLog') : t('downloads.queuedLog')
    })
    showToastMsg(resuming ? t('downloads.hlsResumeToast') : t('downloads.resniffSuccess'))
  }

  const handleSelectFolder = async () => {
    const path = await window.electron.selectFolder()
    if (path) {
      setSavePath(path)
      showToastMsg(t('settings.saveDirUpdated'))
    }
  }

  const handleBiliLogin = async () => {
    const c = await window.electron.openLoginWindow()
    if (c) {
      setSessData(c)
      showToastMsg(t('settings.biliLoginSuccess'))
    }
  }

  const handleUpdateYtdlp = async () => {
    if (ytdlpUpdating) return
    setYtdlpUpdating(true)
    setYtdlpUpdateResult(null)
    setGlobalLogs((prev) => [...prev, t('settings.ytdlpUpdatingLog')].slice(-100))
    try {
      const result = await window.electron.updateYtdlp()
      setYtdlpUpdateResult(result)
      if (result.success) {
        setGlobalLogs((prev) =>
          [...prev, `[OK] ${result.message} (${result.version || 'latest'})`].slice(-100)
        )
      } else {
        setGlobalLogs((prev) =>
          [...prev, t('settings.ytdlpUpdateFailLog', { msg: result.message })].slice(-100)
        )
      }
    } catch (err) {
      const msg = (err as Error).message || String(err)
      setYtdlpUpdateResult({ success: false, message: msg })
      setGlobalLogs((prev) => [...prev, t('settings.ytdlpUpdateErrLog', { msg })].slice(-100))
    } finally {
      setYtdlpUpdating(false)
    }
  }

  const handleRestartApp = async () => {
    const result = await window.electron.restartApp()
    if (result === false) {
      setRestartNote(t('settings.restartDevNote'))
    }
  }

  const handleSaveNetworkConfig = async (
    nextMode: NetworkProxyMode = networkMode,
    nextUrl: string = networkProxyUrl
  ) => {
    setNetworkSaving(true)
    setNetworkFeedback(null)
    try {
      const res = await window.electron.saveNetworkConfig({
        mode: nextMode,
        customUrl: nextUrl
      })
      if (res.ok) {
        setNetworkMode(res.config.mode)
        setNetworkProxyUrl(res.config.customUrl)
        setNetworkFeedback({ ok: true, message: t('settings.proxySaved') })
        showToastMsg(t('settings.proxyUpdatedToast'))
      } else {
        setNetworkFeedback({ ok: false, message: res.error || t('settings.saveFailed') })
      }
    } catch (err) {
      setNetworkFeedback({
        ok: false,
        message: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setNetworkSaving(false)
    }
  }

  const getTaskPrimaryFilePath = (task: DownloadTask): string => {
    if (Array.isArray(task.files) && task.files.length > 0) {
      const preferred = task.files.find((p) => {
        const lower = p.toLowerCase()
        return !lower.endsWith('.part') && !lower.endsWith('.ytdl') && !lower.endsWith('.temp')
      })
      return preferred || task.files[0]
    }
    return task.savePath
  }

  const handleRevealFile = async (task: DownloadTask) => {
    const target = getTaskPrimaryFilePath(task)
    const ok = await window.electron.showItemInFolder(target)
    if (!ok) showToastMsg(t('downloads.revealMissing'), 'error')
  }

  const formatSubtitleTime = (seconds: number) => {
    const total = Math.max(0, Math.floor(seconds))
    const h = Math.floor(total / 3600)
    const m = Math.floor((total % 3600) / 60)
    const s = total % 60
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`
  }

  const getSubtitleFiles = (task: DownloadTask) => {
    const files = Array.isArray(task.files) ? task.files : []
    return files.filter((file) => /\.(srt|vtt)$/i.test(file))
  }

  const handleOpenInterview = async (task: DownloadTask) => {
    const subtitleFile = getSubtitleFiles(task)[0]
    if (!subtitleFile) {
      showToastMsg(t('downloads.noSubtitleRecorded'), 'error')
      return
    }

    setIsParsingSubtitle(true)
    try {
      const segments = await window.electron.parseSubtitleFile(subtitleFile)
      setInterviewTask(task)
      setSubtitleSegments(segments)
      setSelectedSpeaker('all')
      setView('interview')
      showToastMsg(t('downloads.parsedSubtitlesToast', { count: segments.length }))
    } catch (e: any) {
      showToastMsg(t('downloads.parseSubtitleFailed', { err: String(e) }), 'error')
    } finally {
      setIsParsingSubtitle(false)
    }
  }

  const applySpeakerToUnknown = () => {
    const speaker = manualSpeaker.trim()
    if (!speaker) return
    setSubtitleSegments((prev) =>
      prev.map((segment) =>
        segment.speaker
          ? segment
          : {
              ...segment,
              speaker,
              speakerSource: 'manual'
            }
      )
    )
  }

  const updateSegmentSpeaker = (id: string, speakerName: string) => {
    const speaker = speakerName.trim()
    setSubtitleSegments((prev) =>
      prev.map((segment) =>
        segment.id === id
          ? {
              ...segment,
              speaker: speaker || undefined,
              speakerSource: speaker ? 'manual' : 'unknown'
            }
          : segment
      )
    )
  }

  const copyInterviewText = async () => {
    const unlabeled = t('interview.unlabeled')
    const targetSegments =
      selectedSpeaker === 'all'
        ? subtitleSegments
        : subtitleSegments.filter((segment) => (segment.speaker || unlabeled) === selectedSpeaker)

    const text = targetSegments
      .map((segment) => {
        const speaker = segment.speaker ? `[${segment.speaker}]` : `[${unlabeled}]`
        return `${formatSubtitleTime(segment.startTime)} ${speaker} ${segment.text}`
      })
      .join('\n')

    await navigator.clipboard.writeText(text)
    showToastMsg(t('interview.copiedText'))
  }

  const visibleTasks = tasks
    .filter((item) => {
      if (downloadFilter === 'active') return item.status === 'downloading' || item.status === 'queued'
      if (downloadFilter === 'completed')
        return item.status === 'completed' || item.status === 'canceled' || item.status === 'error'
      return true
    })
    .sort((a, b) => {
      const statusOrder: Record<string, number> = {
        downloading: 1,
        queued: 2,
        error: 3,
        canceled: 4,
        completed: 5
      }
      return (statusOrder[a.status] || 9) - (statusOrder[b.status] || 9)
    })

  const visibleTaskIdSet = new Set(visibleTasks.map((item) => item.id))
  const effectiveSelectedIds = selectedTaskIds.filter((id) => visibleTaskIdSet.has(id))
  const selectedIdSet = new Set(effectiveSelectedIds)
  const selectedVisibleTasks = visibleTasks.filter((item) => selectedIdSet.has(item.id))
  const visiblePausableTasks = visibleTasks.filter(
    (item) => item.status === 'downloading' || item.status === 'queued'
  )
  const visibleResumableTasks = visibleTasks.filter(
    (item) => item.status !== 'downloading' && item.status !== 'queued' && canResumeTask(item)
  )
  const selectedPausableTasks = selectedVisibleTasks.filter(
    (item) => item.status === 'downloading' || item.status === 'queued'
  )
  const selectedResumableTasks = selectedVisibleTasks.filter(
    (item) => item.status !== 'downloading' && item.status !== 'queued' && canResumeTask(item)
  )
  const allVisibleSelected =
    visibleTasks.length > 0 && effectiveSelectedIds.length === visibleTasks.length

  const exitBatchMode = () => {
    setBatchMode(false)
    setSelectedTaskIds([])
    lastSelectedIdRef.current = null
  }

  useEffect(() => {
    if (!batchMode) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isDeleteModalOpen) {
        setBatchMode(false)
        setSelectedTaskIds([])
        lastSelectedIdRef.current = null
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [batchMode, isDeleteModalOpen])

  const toggleTaskSelection = (taskId: string, shiftKey = false) => {
    if (!batchMode) {
      setBatchMode(true)
    }
    if (shiftKey && lastSelectedIdRef.current) {
      const startIdx = visibleTasks.findIndex((item) => item.id === lastSelectedIdRef.current)
      const endIdx = visibleTasks.findIndex((item) => item.id === taskId)
      if (startIdx >= 0 && endIdx >= 0) {
        const [lo, hi] = startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx]
        const rangeIds = visibleTasks.slice(lo, hi + 1).map((item) => item.id)
        setSelectedTaskIds((prev) =>
          Array.from(new Set([...prev.filter((id) => visibleTaskIdSet.has(id)), ...rangeIds]))
        )
        lastSelectedIdRef.current = taskId
        return
      }
    }

    setSelectedTaskIds((prev) => {
      const scoped = prev.filter((id) => visibleTaskIdSet.has(id))
      return scoped.includes(taskId)
        ? scoped.filter((id) => id !== taskId)
        : [...scoped, taskId]
    })
    lastSelectedIdRef.current = taskId
  }

  const handleToggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedTaskIds([])
      lastSelectedIdRef.current = null
    } else {
      setSelectedTaskIds(visibleTasks.map((item) => item.id))
      lastSelectedIdRef.current = visibleTasks[visibleTasks.length - 1]?.id ?? null
    }
  }

  const handleBatchPause = async (targets: DownloadTask[]) => {
    const pausable = targets.filter(
      (item) => item.status === 'downloading' || item.status === 'queued'
    )
    if (pausable.length === 0) return

    const running = pausable.filter((item) => item.status === 'downloading')
    if (running.length > 0) {
      await Promise.allSettled(
        running.map(async (item) => {
          const ok = await window.electron.cancelDownload(item.id)
          if (!ok) await window.electron.cancelDownloadHls(item.id)
        })
      )
    }

    const pausedIds = new Set(pausable.map((item) => item.id))
    setTasks((prev) =>
      prev.map((item) =>
        pausedIds.has(item.id)
          ? { ...item, status: 'canceled', log: t('downloads.taskCanceled') }
          : item
      )
    )
    showToastMsg(t('downloads.batchPausedToast', { count: pausable.length }))
  }

  const handleBatchResume = async (targets: DownloadTask[]) => {
    const resumable = targets.filter(
      (item) =>
        item.status !== 'downloading' &&
        item.status !== 'queued' &&
        canResumeTask(item) &&
        !retryingTaskIds.includes(item.id)
    )
    if (resumable.length === 0) return

    const directTargets = resumable.filter(
      (item) => item.kind !== 'hls' || !shouldResniffHls(item)
    )
    const resniffTargets = resumable.filter(
      (item) => item.kind === 'hls' && shouldResniffHls(item)
    )

    if (directTargets.length > 0) {
      const directIds = new Set(directTargets.map((item) => item.id))
      const resumedTasks: DownloadTask[] = directTargets.map((item) => ({
        id: crypto.randomUUID(),
        url: item.url,
        title: item.title,
        status: 'queued',
        percent: item.percent,
        totalSize: item.totalSize || t('downloads.waiting'),
        downloadedSize: item.downloadedSize,
        formatId: item.formatId,
        isAudioOnly: item.isAudioOnly,
        savePath: item.savePath || savePath,
        ext: item.ext,
        log: t('downloads.hlsResumeLog'),
        files: [],
        subtitleOptions: item.subtitleOptions,
        kind: item.kind,
        m3u8Url: item.m3u8Url,
        referer: item.referer || item.url,
        durationSec: item.durationSec,
        userAgent: item.userAgent,
        cookie: item.cookie
      }))
      setTasks((prev) => [...prev.filter((item) => !directIds.has(item.id)), ...resumedTasks])
      setSelectedTaskIds((prev) => prev.filter((id) => !directIds.has(id)))
      showToastMsg(t('downloads.batchResumedToast', { count: directTargets.length }))
    }

    for (const item of resniffTargets) {
      await handleRedownload(item)
    }
  }

  const handleBatchDeleteSelected = () => {
    if (selectedVisibleTasks.length === 0) return
    setDeleteMode('bulk')
    setDeleteTargets([...selectedVisibleTasks])
    setIsDeleteModalOpen(true)
  }

  const unlabeledSpeaker = t('interview.unlabeled')
  const speakerNames = Array.from(
    new Set(subtitleSegments.map((segment) => segment.speaker || unlabeledSpeaker))
  )

  const visibleSubtitleSegments =
    selectedSpeaker === 'all'
      ? subtitleSegments
      : subtitleSegments.filter((segment) => (segment.speaker || unlabeledSpeaker) === selectedSpeaker)

  const detectedPlatform = detectPlatform(url)
  const latestLog = globalLogs[globalLogs.length - 1] || t('downloads.idleLog')

  function getStatusLabel(status: DownloadTask['status']) {
    switch (status) {
      case 'queued':
        return 'QUEUED // VERIFYING'
      case 'downloading':
        return 'DOWNLOADING'
      case 'completed':
        return 'COMPLETE'
      case 'error':
        return 'ERR // FAILED'
      case 'canceled':
        return 'ABORTED'
    }
  }

  const hasActiveJobs = downloadingCount > 0 || isAnalyzing || isVideoAnalyzing

  return (
    <div className="marathon-viewport">
      {/* === Frameless Marathon System Titlebar (28px) === */}
      <WindowTitleBar
        version={`v${__APP_VERSION__}-SYS`}
        statusText={downloadingCount > 0 ? `ACTIVE [${downloadingCount}]` : 'OPERATIONAL'}
        isBusy={hasActiveJobs}
        updatePhase={updateStatus.phase}
        onOpenUpdateModal={() => setIsUpdateModalOpen(true)}
      />

      <div className="marathon-workspace">
        {/* Vertical Edge Serial Labels */}
        <span className="edge-serial left">
          SYS.LOG // DL-PRO.V{__APP_VERSION__} // GRID.SEC-01
        </span>
        <span className="edge-serial right">MODE // OPERATIONAL // MARATHON_HUD</span>

        <div className="marathon-frame-shell">
          {/* Exact Blueprint Outer Corner Crosshairs (+) */}
          <GridJoint type="cross" style={{ top: 0, left: 0 }} />
          <GridJoint type="cross" style={{ top: 0, left: '100%' }} />
          <GridJoint type="cross" style={{ top: '100%', left: 0 }} />
          <GridJoint type="cross" style={{ top: '100%', left: '100%' }} />

          <div className="marathon-frame">
          {/* === Top Modular Tactical Header (Module Identity Plate + Vector Switches + Telemetry) === */}
          <header className="marathon-header">
            {/* Blueprint Joints on Header Seam */}
            <GridJoint type="t-down" style={{ top: 0, left: 340 }} />
            <GridJoint type="cross" style={{ top: '100%', left: 340 }} />
            <GridJoint type="cross" style={{ top: '100%', left: 0 }} />
            <GridJoint type="cross" style={{ top: '100%', left: '100%' }} />
            <div className="header-brand-block">
              <div className="brand-text-col">
                <h1 className="brand-headline">
                  <span className="brand-num">{VIEW_META[view].num} //</span>
                  {VIEW_META[view].title}
                </h1>
                <div className="brand-sub">{VIEW_META[view].sub}</div>
              </div>
              <div className="brand-logo-box dot-matrix-subtle" title="Downloader Pro">
                <img
                  className="brand-logo-img"
                  src={appLogo}
                  alt="Downloader Pro"
                  draggable={false}
                />
              </div>
            </div>

            <TacticalSwitchNav
              activeId={view}
              onSelect={setView}
              items={[
                {
                  id: 'downloads',
                  num: '01',
                  label: 'DOWNLOADS',
                  count: activeTasks.length,
                  pulse: downloadingCount > 0
                },
                { id: 'analysis', num: '02', label: 'ANALYSIS' },
                { id: 'interview', num: '03', label: 'INTERVIEW', count: subtitleSegments.length },
                { id: 'settings', num: '04', label: 'CONFIG' }
              ]}
            />

            <div className="header-telemetry">
            <button
              type="button"
              className={`telemetry-line-btn ${savePath ? '' : 'warn'}`}
              onClick={handleSelectFolder}
              title={
                savePath
                  ? t('downloads.outputDirTooltip', { path: savePath })
                  : t('downloads.outputDirUnsetTooltip')
              }
            >
              <span>DIR:</span>
              <span className="t-val">{savePath || 'UNSET'}</span>
            </button>
            <button
              type="button"
              className={`telemetry-line-btn ${sessData ? 'accent' : ''}`}
              onClick={() => setView('settings')}
              title={t('downloads.cookieTooltip')}
            >
              <span>AUTH:</span>
              <span className="t-val">{sessData ? 'BILI [ACTIVE]' : 'GUEST'}</span>
            </button>
            <div className="telemetry-line-btn" style={{ cursor: 'default' }}>
              <span>NODE:</span>
              <span className="t-val">CONC {maxConcurrent}/10</span>
            </div>
          </div>
        </header>

        {/* === Console Body === */}
        <div className="console-body">
          {/* VIEW 01: DOWNLOADS (340px / 1fr Swiss Grid) */}
          {view === 'downloads' && (
            <main className="downloads-grid">
              {/* Left Structural Command Column */}
              <aside className="dl-command-col">
                <div className="chamfer-shell bottom-right">
                  <section className="chamfer-inner ingestion-inner">
                    <div className="bay-top-bar">
                      <span className="bay-title">SOURCE // URL INGESTION [BAY_01]</span>
                      <div className="bay-hatch-mini hatch-strip" />
                    </div>
                    <div className="bay-content">
                      <div className="url-input-wrap">
                        <Link2 className="url-input-icon" size={14} />
                        <input
                          type="text"
                          className="styled-input url-field"
                          placeholder={t('downloads.urlPlaceholder')}
                          value={url}
                          onChange={(e) => setUrl(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !isAnalyzing && savePath) handleAnalyze()
                          }}
                        />
                        <button
                          type="button"
                          className="paste-inline-btn"
                          onClick={handlePasteUrl}
                          title={t('downloads.pasteClipboard')}
                        >
                          <ClipboardPaste size={10} /> {t('downloads.pasteBtn')}
                        </button>
                      </div>

                      <div className="tactical-mode-group">
                        <button
                          type="button"
                          className={`mode-toggle-btn ${mode === 'video' ? 'active' : ''}`}
                          onClick={() => setMode('video')}
                        >
                          <Film size={12} /> [ VIDEO ]
                        </button>
                        <button
                          type="button"
                          className={`mode-toggle-btn ${mode === 'audio' ? 'active' : ''}`}
                          onClick={() => setMode('audio')}
                        >
                          <Music2 size={12} /> [ AUDIO ]
                        </button>
                      </div>

                      {detectedPlatform && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span className="hud-label">TARGET DETECTED</span>
                          <span className="platform-chip">{detectedPlatform}</span>
                        </div>
                      )}
                    </div>
                    <div className="hatch-strip" />
                  </section>
                </div>

                {/* Giant Telemetry Counter + SVG Oscilloscope (Scheme A) */}
                <section className="telemetry-block">
                  <div className="telemetry-left">
                    <div className="telemetry-giant-num">
                      <span className="accent-num">{downloadingCount}</span>
                      <span className="telemetry-cap">/{maxConcurrent}</span>{' '}
                      {downloadingCount > 0 ? 'ACTIVE' : 'IDLE'}
                    </div>
                    <div className="telemetry-osc-row">
                      <span className="telemetry-rate">
                        {downloadingCount > 0 ? (
                          <>
                            <span className="telemetry-rate-label">TOTAL</span>{' '}
                            {formatSpeed(totalSpeedMb)}
                          </>
                        ) : (
                          'STANDBY'
                        )}
                      </span>
                      <div className={`osc-box ${downloadingCount > 0 ? 'active' : ''}`}>
                        <svg className="osc-svg" viewBox="0 0 120 28" preserveAspectRatio="none">
                          <polyline
                            className="osc-line"
                            points={
                              downloadingCount > 0
                                ? '0,16 10,16 16,6 22,22 28,11 36,18 44,5 52,23 60,13 68,19 76,7 84,21 92,12 100,17 108,8 114,20 120,14'
                                : '0,16 20,16 26,13 32,18 38,16 62,16 68,12 74,19 80,16 104,16 110,14 120,16'
                            }
                          />
                        </svg>
                      </div>
                    </div>
                    <div className="telemetry-meta-row">
                      <span>
                        {downloadingCount > 1 ? 'MAX ETA' : 'ETA'} // {maxActiveEta}
                      </span>
                      <span>QUEUED // {queuedCount}</span>
                    </div>
                  </div>
                  <div className="telemetry-matrix-decor dot-matrix" />
                </section>

                {/* Primary Execute CTA with Corner Micro-Arrows + Hazard Strip */}
                <div className="execute-wrapper">
                  <button
                    type="button"
                    className={`execute-btn ${isAnalyzing ? 'scanning' : ''}`}
                    onClick={handleAnalyze}
                    disabled={isAnalyzing || !savePath}
                  >
                    <span className="exec-corner tl">↖</span>
                    <span className="exec-corner tr">↗</span>
                    <span className="exec-corner bl">↙</span>
                    <span className="exec-corner br">↘</span>
                    <Download size={16} />
                    {isAnalyzing ? t('downloads.parsingBtn') : t('downloads.parseBtn')}
                  </button>
                  <div className={`hatch-strip ${isAnalyzing || downloadingCount > 0 ? 'accent animated' : ''}`} />
                </div>

                <button
                  type="button"
                  className="secondary-exec-btn"
                  onClick={() => handleSendToAnalysis(url)}
                  disabled={!url.trim()}
                >
                  <Sparkles size={12} /> {t('downloads.directAnalysisBtn')}
                </button>

                {detectedPlatform?.startsWith('BILIBILI') && !sessData && (
                  <div className="bili-alert-strip">
                    <span>{t('downloads.biliUnauth')}</span>
                    <button
                      type="button"
                      className="inline-link-btn"
                      onClick={() => setView('settings')}
                    >
                      {t('downloads.goAuth')}
                    </button>
                  </div>
                )}

                {!savePath && (
                  <div className="bili-alert-strip">
                    <span>{t('downloads.noSaveDir')}</span>
                    <button
                      type="button"
                      className="inline-link-btn"
                      onClick={handleSelectFolder}
                    >
                      {t('downloads.chooseDir')}
                    </button>
                  </div>
                )}

                {/* Left Bottom Hardware Diagnostics Module (Scheme A Footer Block) */}
                <div className="left-diag-module">
                  <div className="diag-matrix dot-matrix" />
                  <div className="diag-rows">
                    <div className="diag-row">
                      <span>THREADS</span>
                      <div className="diag-bars">
                        {Array.from({ length: 10 }).map((_, idx) => (
                          <span
                            key={idx}
                            className={`diag-bar ${idx < maxConcurrent ? 'on' : ''}`}
                          />
                        ))}
                      </div>
                    </div>
                    <div className="diag-row">
                      <span>ENGINE</span>
                      <span style={{ color: 'var(--bone-soft)' }}>YT-DLP + HLS</span>
                    </div>
                    <div className="diag-row">
                      <span>TOTAL</span>
                      <span style={{ color: 'var(--primary)' }}>{tasks.length} TASKS</span>
                    </div>
                  </div>
                </div>
              </aside>

              {/* Right Task Operations Console */}
              <section className="dl-queue-col">
                <div className={`queue-toolbar ${batchMode ? 'batch-active' : ''}`}>
                  {!batchMode ? (
                    <>
                      <div className="queue-filter-group">
                        <button
                          type="button"
                          className={`queue-filter-btn ${downloadFilter === 'all' ? 'active' : ''}`}
                          onClick={() => setDownloadFilter('all')}
                        >
                          ALL [{tasks.length}]
                        </button>
                        <button
                          type="button"
                          className={`queue-filter-btn ${downloadFilter === 'active' ? 'active' : ''}`}
                          onClick={() => setDownloadFilter('active')}
                        >
                          ACTIVE [{activeTasks.length}]
                        </button>
                        <button
                          type="button"
                          className={`queue-filter-btn ${downloadFilter === 'completed' ? 'active' : ''}`}
                          onClick={() => setDownloadFilter('completed')}
                        >
                          HISTORY [{finishedTasks.length}]
                        </button>
                      </div>

                      <div className="queue-toolbar-actions">
                        {visiblePausableTasks.length > 0 && (
                          <button
                            type="button"
                            className="queue-action-btn"
                            onClick={() => void handleBatchPause(visiblePausableTasks)}
                          >
                            {t('downloads.batchPauseAll')}
                          </button>
                        )}
                        {visibleResumableTasks.length > 0 && (
                          <button
                            type="button"
                            className="queue-action-btn accent"
                            onClick={() => void handleBatchResume(visibleResumableTasks)}
                          >
                            {t('downloads.batchResumeAll')}
                          </button>
                        )}
                        {visibleTasks.length > 0 && (
                          <button
                            type="button"
                            className="queue-action-btn"
                            onClick={() => setBatchMode(true)}
                          >
                            <CheckSquare size={11} /> {t('downloads.batchModeBtn')}
                          </button>
                        )}
                        <button
                          type="button"
                          className="queue-clear-btn"
                          onClick={handleDeleteAllClick}
                          disabled={finishedTasks.length === 0}
                        >
                          <Trash2 size={11} /> CLEAR HISTORY
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="queue-batch-left">
                        <button
                          type="button"
                          className={`queue-action-btn ${allVisibleSelected ? 'accent' : ''}`}
                          onClick={handleToggleSelectAll}
                          disabled={visibleTasks.length === 0}
                        >
                          <span
                            className={`queue-select-indicator ${
                              allVisibleSelected
                                ? 'checked'
                                : effectiveSelectedIds.length > 0
                                  ? 'partial'
                                  : ''
                            }`}
                          >
                            {allVisibleSelected && <Check size={9} strokeWidth={3} />}
                          </span>
                          {t('downloads.batchSelectAll')} {effectiveSelectedIds.length}/
                          {visibleTasks.length}
                        </button>
                        {effectiveSelectedIds.length > 0 && (
                          <button
                            type="button"
                            className="queue-action-btn"
                            onClick={() => {
                              setSelectedTaskIds([])
                              lastSelectedIdRef.current = null
                            }}
                          >
                            {t('downloads.batchUnselectAll')}
                          </button>
                        )}
                      </div>

                      <div className="queue-toolbar-actions">
                        <button
                          type="button"
                          className="queue-action-btn"
                          disabled={selectedPausableTasks.length === 0}
                          onClick={() => void handleBatchPause(selectedPausableTasks)}
                        >
                          {t('downloads.batchPauseCount', { count: selectedPausableTasks.length })}
                        </button>
                        <button
                          type="button"
                          className="queue-action-btn accent"
                          disabled={selectedResumableTasks.length === 0}
                          onClick={() => void handleBatchResume(selectedResumableTasks)}
                        >
                          {t('downloads.batchResumeCount', {
                            count: selectedResumableTasks.length
                          })}
                        </button>
                        <button
                          type="button"
                          className="queue-action-btn danger"
                          disabled={selectedVisibleTasks.length === 0}
                          onClick={handleBatchDeleteSelected}
                        >
                          <Trash2 size={11} />{' '}
                          {t('downloads.batchDeleteCount', { count: selectedVisibleTasks.length })}
                        </button>
                        <button
                          type="button"
                          className="queue-action-btn done"
                          onClick={exitBatchMode}
                        >
                          {t('downloads.batchDone')}
                        </button>
                      </div>
                    </>
                  )}
                </div>

                {visibleTasks.length === 0 ? (
                  <div className="standby-deck dot-matrix-subtle">
                    <span className="standby-corner tl" />
                    <span className="standby-corner tr" />
                    <span className="standby-corner bl" />
                    <span className="standby-corner br" />
                    <span className="standby-badge">QUEUE // STANDBY</span>
                    <div className="standby-title">
                      {downloadFilter === 'all' && 'OPERATIONS QUEUE READY'}
                      {downloadFilter === 'active' && 'NO ACTIVE TRANSFERS'}
                      {downloadFilter === 'completed' && 'NO ARCHIVED RECORDS'}
                    </div>
                    <div className="standby-steps">
                      <span className="standby-step">
                        <strong>01</strong> {t('downloads.emptyStep1')}
                      </span>
                      <span>→</span>
                      <span className="standby-step">
                        <strong>02</strong> {t('downloads.emptyStep2')}
                      </span>
                      <span>→</span>
                      <span className="standby-step">
                        <strong>03</strong> {t('downloads.emptyStep3')}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="m-task-list">
                    {visibleTasks.map((task, idx) => {
                      const isSelected = batchMode && selectedIdSet.has(task.id)
                      return (
                        <div
                          key={task.id}
                          className={`m-task-shell status-${task.status}${
                            batchMode ? ' batch-mode' : ''
                          }${isSelected ? ' is-selected' : ''}`}
                        >
                          <article
                            className="m-task-card"
                            onClick={(e) => {
                              if (!batchMode) return
                              if ((e.target as HTMLElement).closest('button')) return
                              toggleTaskSelection(task.id, e.shiftKey)
                            }}
                          >
                            <div
                              className="m-task-index-col selectable"
                              title={t('downloads.batchSlotTitle')}
                              onClick={(e) => {
                                e.stopPropagation()
                                toggleTaskSelection(task.id, e.shiftKey)
                              }}
                            >
                              {batchMode && (
                                <span
                                  className={`m-task-select-box${isSelected ? ' is-checked' : ''}`}
                                  aria-hidden="true"
                                >
                                  {isSelected && <Check size={10} strokeWidth={3} />}
                                </span>
                              )}
                              <span className="m-task-num">
                                [{String(idx + 1).padStart(2, '0')}]
                              </span>
                              <div
                                className={`m-task-hatch hatch-strip ${
                                  task.status === 'downloading' ? 'accent animated' : ''
                                }`}
                              />
                            </div>

                          <div className="m-task-main">
                            <div className="m-task-top">
                              <div className="m-task-title-wrap">
                                <span className="m-task-title" title={task.title}>
                                  {task.title}
                                </span>
                              </div>
                              <span className={`m-task-status ${task.status}`}>
                                {task.status === 'downloading' && (
                                  <span className="status-led pulsing" />
                                )}
                                {task.status === 'completed'
                                  ? t('downloads.doneStatus')
                                  : getStatusLabel(task.status)}
                              </span>
                            </div>

                            <SegmentedProgress percent={task.percent} status={task.status} />

                            <div className="m-task-bottom">
                              <div className="m-task-meta-line">
                                {task.status === 'downloading' && task.downloadedSize ? (
                                  <>
                                    <span className="m-task-size">
                                      {task.downloadedSize} / {task.totalSize}
                                    </span>
                                    {task.speed && (
                                      <span className="m-task-speed">{task.speed}</span>
                                    )}
                                  </>
                                ) : (
                                  <>
                                    <span className="m-task-size">{task.totalSize}</span>
                                    <span className="m-task-sep">//</span>
                                    <span className="m-task-log" title={task.log}>
                                      {task.log}
                                    </span>
                                  </>
                                )}
                              </div>

                              <div className="m-task-actions">
                                {task.status === 'completed' && task.url && (
                                  <button
                                    type="button"
                                    className="tactical-text-btn"
                                    onClick={() => handleSendToAnalysis(task.url)}
                                    title={t('downloads.sendToAnalysisTitle')}
                                  >
                                    {t('downloads.actionAnalyze')}
                                  </button>
                                )}
                                {task.status === 'completed' &&
                                  getSubtitleFiles(task).length > 0 && (
                                    <button
                                      type="button"
                                      className="tactical-text-btn"
                                      onClick={() => handleOpenInterview(task)}
                                      disabled={isParsingSubtitle}
                                      title={t('downloads.organizeSubtitlesTitle')}
                                    >
                                      {t('downloads.actionSubtitles')}
                                    </button>
                                  )}
                                {task.status === 'completed' && (
                                  <button
                                    type="button"
                                    className="tactical-text-btn"
                                    onClick={() => handleRevealFile(task)}
                                    title={t('downloads.revealFileTitle')}
                                  >
                                    {t('downloads.actionFolder')}
                                  </button>
                                )}
                                {task.status !== 'downloading' &&
                                  task.status !== 'queued' &&
                                  (() => {
                                    const isRetrying = retryingTaskIds.includes(task.id)
                                    const canResume = canResumeTask(task)
                                    return (
                                      <button
                                        type="button"
                                        className="tactical-text-btn"
                                        disabled={isRetrying}
                                        onClick={() => handleRedownload(task)}
                                        title={
                                          isRetrying
                                            ? t('downloads.resniffingCardLog')
                                            : canResume
                                              ? t('downloads.resumeDownloadTitle')
                                              : t('downloads.retryDownloadTitle')
                                        }
                                      >
                                        {isRetrying
                                          ? t('downloads.actionResniffing')
                                          : canResume
                                            ? t('downloads.actionResume')
                                            : t('downloads.actionRetry')}
                                      </button>
                                    )
                                  })()}
                                {task.status === 'downloading' || task.status === 'queued' ? (
                                  <button
                                    type="button"
                                    className="tactical-text-btn"
                                    onClick={() => handleCancelTask(task.id)}
                                    title={t('downloads.cancelTaskTitle')}
                                  >
                                    {t('downloads.actionPause')}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="tactical-text-btn danger"
                                    onClick={() => handleDeleteClick(task)}
                                    title={t('downloads.deleteTaskTitle')}
                                  >
                                    [DEL]
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                          </article>
                        </div>
                      )
                    })}
                  </div>
                )}

                {/* Right Column Bottom Industrial Telemetry Strip (Scheme A) */}
                <div className="queue-footer-strip">
                  <div className="q-foot-card">
                    <div className="q-foot-label">
                      <span>IO_SPECTRUM</span>
                      <span>{downloadingCount > 0 ? 'LIVE' : 'IDLE'}</span>
                    </div>
                    <div className={`q-spectrum ${downloadingCount > 0 ? 'active' : ''}`}>
                      {SPEC_HEIGHTS.map((h, i) => (
                        <span
                          key={i}
                          className="q-spec-bar"
                          style={{
                            height: `${downloadingCount > 0 ? h : Math.max(18, Math.round(h * 0.35))}%`,
                            animationDelay: `${(i % 6) * 0.12}s`
                          }}
                        />
                      ))}
                    </div>
                  </div>

                  <div
                    className="q-foot-card"
                    style={{ cursor: 'pointer' }}
                    onClick={handleSelectFolder}
                    title={t('downloads.clickSwitchSaveDir')}
                  >
                    <div className="q-foot-label">
                      <span>STORAGE_TARGET</span>
                      <FolderOpen size={10} />
                    </div>
                    <div className="q-foot-val">{savePath || t('downloads.unsetClickConfig')}</div>
                  </div>

                  <div className="q-foot-card dot-matrix-subtle">
                    <div className="q-foot-label">
                      <span>SESSION_METRICS</span>
                      <span>CONC {maxConcurrent}/10</span>
                    </div>
                    <div className="q-foot-val">
                      DONE {tasks.filter((t) => t.status === 'completed').length} // TOTAL{' '}
                      {tasks.length}
                    </div>
                  </div>
                </div>
              </section>
            </main>
          )}

          {/* VIEW 02: VIDEO ANALYSIS (kept mounted so running analysis never resets) */}
          <main
            style={{
              display: view === 'analysis' ? 'flex' : 'none',
              flex: 1,
              minHeight: 0,
              flexDirection: 'column',
              overflow: 'hidden'
            }}
          >
            <VideoAnalysisPanel
              savePath={savePath}
              sessData={sessData}
              incomingUrl={analysisIncomingUrl}
              runtimeRevision={runtimeRevision}
              onOpenRuntimeCenter={(section) => {
                setRuntimeFocusSection(section || 'whisper')
                setView('settings')
              }}
              onAnalyzingChange={setIsVideoAnalyzing}
              onLog={(msg) => setGlobalLogs((prev) => [...prev, msg].slice(-100))}
            />
          </main>

          {/* VIEW 03: INTERVIEW SUBTITLE ORGANIZER */}
          {view === 'interview' && (
            <main className="interview-panel">
              <div className="interview-toolbar">
                <div>
                  <div className="interview-title">
                    <Users size={16} color="var(--primary)" />
                    <span>{interviewTask?.title || t('interview.titleFallback')}</span>
                  </div>
                  <div className="interview-subtitle">
                    {subtitleSegments.length
                      ? t('interview.subtitleCount', {
                          segments: subtitleSegments.length,
                          speakers: speakerNames.length
                        })
                      : t('interview.emptyHint')}
                  </div>
                </div>

                <button
                  type="button"
                  className="icon-btn"
                  onClick={copyInterviewText}
                  disabled={subtitleSegments.length === 0}
                >
                  <Copy size={13} /> COPY TEXT
                </button>
              </div>

              {subtitleSegments.length > 0 ? (
                <>
                  <div className="interview-controls">
                    <div className="speaker-filter">
                      <button
                        type="button"
                        className={`speaker-chip ${selectedSpeaker === 'all' ? 'active' : ''}`}
                        onClick={() => setSelectedSpeaker('all')}
                      >
                        ALL
                      </button>
                      {speakerNames.map((speaker) => (
                        <button
                          type="button"
                          key={speaker}
                          className={`speaker-chip ${selectedSpeaker === speaker ? 'active' : ''}`}
                          onClick={() => setSelectedSpeaker(speaker)}
                        >
                          {speaker}
                        </button>
                      ))}
                    </div>

                    <div className="speaker-assign">
                      <input
                        className="speaker-input"
                        value={manualSpeaker}
                        onChange={(e) => setManualSpeaker(e.target.value)}
                        placeholder={t('interview.speakerInputPlaceholder')}
                      />
                      <button type="button" className="icon-btn" onClick={applySpeakerToUnknown}>
                        <CheckSquare size={13} /> {t('interview.applyToUnknown')}
                      </button>
                    </div>
                  </div>

                  <div className="subtitle-segment-list">
                    {visibleSubtitleSegments.map((segment) => (
                      <div key={segment.id} className="subtitle-segment">
                        <div className="segment-time">
                          {formatSubtitleTime(segment.startTime)} -{' '}
                          {formatSubtitleTime(segment.endTime)}
                        </div>
                        <input
                          className="segment-speaker-input"
                          value={segment.speaker || ''}
                          placeholder={t('interview.unlabeled')}
                          onChange={(e) => updateSegmentSpeaker(segment.id, e.target.value)}
                        />
                        <div className="segment-text">{segment.text}</div>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <div className="empty-deck dot-matrix-subtle">
                  <Captions size={36} strokeWidth={1.3} color="var(--text-muted)" />
                  <div className="empty-deck-title">NO SUBTITLE STREAM LOADED</div>
                  <div className="empty-deck-sub">{t('interview.emptySubHint')}</div>
                </div>
              )}
            </main>
          )}

          {/* VIEW 04: SYSTEM CONFIG */}
          {view === 'settings' && (
            <main className="config-stage">
              <div className="settings-grid">
                <section className="settings-card">
                  <div className="settings-card-header">
                    <div className="settings-card-title">
                      <Languages size={15} />
                      <span>{t('settings.langTitle')}</span>
                    </div>
                    <span className="hud-pill accent">
                      {i18n.language?.toLowerCase().startsWith('zh') ? 'ZH' : 'EN'}
                    </span>
                  </div>
                  <span className="setting-desc">{t('settings.langDesc')}</span>
                  <div className="setting-field">
                    <span className="hud-label">{t('settings.langLabel')}</span>
                    <div className="tactical-mode-group">
                      <button
                        type="button"
                        className={`mode-toggle-btn ${!i18n.language?.toLowerCase().startsWith('zh') ? 'active' : ''}`}
                        onClick={() => setUiLanguage('en')}
                      >
                        {t('settings.langEnglish')}
                      </button>
                      <button
                        type="button"
                        className={`mode-toggle-btn ${i18n.language?.toLowerCase().startsWith('zh') ? 'active' : ''}`}
                        onClick={() => setUiLanguage('zh')}
                      >
                        {t('settings.langChinese')}
                      </button>
                    </div>
                  </div>
                </section>

                <section className="settings-card">
                  <div className="settings-card-header">
                    <div className="settings-card-title">
                      <SlidersHorizontal size={15} />
                      <span>{t('settings.storageTitle')}</span>
                    </div>
                    <span className="hud-pill">CORE</span>
                  </div>

                  <div className="setting-field">
                    <span className="hud-label">{t('settings.outputDirLabel')}</span>
                    <div className="path-display-row">
                      <div className="path-display" title={savePath}>
                        {savePath || t('settings.notSelected')}
                      </div>
                      <button type="button" className="icon-btn" onClick={handleSelectFolder}>
                        <FolderOpen size={13} /> {t('settings.changeDir')}
                      </button>
                    </div>
                    <span className="setting-desc">{t('settings.outputDirDesc')}</span>
                  </div>

                  <div className="setting-field">
                    <div className="setting-field-row">
                      <span className="hud-label">{t('settings.maxConcurrent')}</span>
                      <span className="hud-pill accent">{maxConcurrent} / 10</span>
                    </div>
                    <input
                      type="range"
                      min="1"
                      max="10"
                      value={maxConcurrent}
                      onChange={(e) => setMaxConcurrent(parseInt(e.target.value))}
                      className="range-input"
                    />
                    <div className="range-ticks">
                      <span>01</span>
                      <span>05</span>
                      <span>10</span>
                    </div>
                  </div>
                </section>

                <section className="settings-card">
                  <div className="settings-card-header">
                    <div className="settings-card-title">
                      <ShieldCheck size={15} />
                      <span>{t('settings.biliAuthTitle')}</span>
                    </div>
                    <span className={`hud-pill ${sessData ? 'accent' : ''}`}>
                      {sessData ? 'AUTH_OK' : 'GUEST'}
                    </span>
                  </div>
                  <span className="setting-desc">{t('settings.biliAuthDesc')}</span>
                  <CookieManager
                    sessData={sessData}
                    setSessData={setSessData}
                    handleLogin={handleBiliLogin}
                    showToastMsg={showToastMsg}
                    defaultExpanded
                  />
                </section>

                <section className="settings-card">
                  <div className="settings-card-header">
                    <div className="settings-card-title">
                      <RefreshCw size={15} />
                      <span>{t('settings.ytdlpTitle')}</span>
                    </div>
                    <span className="hud-pill">ENGINE</span>
                  </div>
                  <span className="setting-desc">{t('settings.ytdlpDesc')}</span>

                  {!ytdlpUpdateResult?.success ? (
                    <button
                      type="button"
                      className="secondary-exec-btn"
                      onClick={handleUpdateYtdlp}
                      disabled={ytdlpUpdating}
                    >
                      <RefreshCw size={13} className={ytdlpUpdating ? 'spin-icon' : ''} />
                      {ytdlpUpdating ? t('settings.ytdlpUpdating') : t('settings.ytdlpUpdateBtn')}
                    </button>
                  ) : (
                    <button type="button" className="execute-btn" onClick={handleRestartApp}>
                      <RotateCw size={15} /> {t('settings.restartBtn')}
                    </button>
                  )}

                  {ytdlpUpdateResult && !ytdlpUpdateResult.success && (
                    <div className="status-feedback error">{ytdlpUpdateResult.message}</div>
                  )}
                  {restartNote && <div className="status-feedback warn">{restartNote}</div>}
                </section>

                <section className="settings-card">
                  <div className="settings-card-header">
                    <div className="settings-card-title">
                      <Globe size={15} />
                      <span>{t('settings.proxyTitle')}</span>
                    </div>
                    <span className="hud-pill accent">{networkMode.toUpperCase()}</span>
                  </div>
                  <span className="setting-desc">{t('settings.proxyDesc')}</span>

                  <div className="setting-field">
                    <span className="hud-label">{t('settings.proxyModeLabel')}</span>
                    <div className="tactical-mode-group">
                      <button
                        type="button"
                        className={`mode-toggle-btn ${networkMode === 'direct' ? 'active' : ''}`}
                        onClick={() => {
                          setNetworkMode('direct')
                          void handleSaveNetworkConfig('direct', networkProxyUrl)
                        }}
                        disabled={networkSaving}
                      >
                        {t('settings.proxyDirect')}
                      </button>
                      <button
                        type="button"
                        className={`mode-toggle-btn ${networkMode === 'system' ? 'active' : ''}`}
                        onClick={() => {
                          setNetworkMode('system')
                          void handleSaveNetworkConfig('system', networkProxyUrl)
                        }}
                        disabled={networkSaving}
                      >
                        {t('settings.proxySystem')}
                      </button>
                      <button
                        type="button"
                        className={`mode-toggle-btn ${networkMode === 'custom' ? 'active' : ''}`}
                        onClick={() => {
                          setNetworkMode('custom')
                          setNetworkFeedback(null)
                        }}
                        disabled={networkSaving}
                      >
                        {t('settings.proxyCustom')}
                      </button>
                    </div>
                  </div>

                  {networkMode === 'custom' && (
                    <div className="setting-field">
                      <span className="hud-label">{t('settings.proxyUrlLabel')}</span>
                      <div className="path-display-row">
                        <input
                          type="text"
                          className="styled-input"
                          value={networkProxyUrl}
                          onChange={(e) => setNetworkProxyUrl(e.target.value)}
                          placeholder={t('settings.proxyPlaceholder')}
                          disabled={networkSaving}
                        />
                        <button
                          type="button"
                          className="icon-btn"
                          onClick={() => void handleSaveNetworkConfig('custom', networkProxyUrl)}
                          disabled={networkSaving}
                        >
                          {networkSaving ? t('common.saving') : t('common.save')}
                        </button>
                      </div>
                    </div>
                  )}

                  {networkFeedback && (
                    <div
                      className={`status-feedback ${networkFeedback.ok ? '' : 'error'}`}
                    >
                      {networkFeedback.message}
                    </div>
                  )}
                </section>

                <section className="settings-card" data-testid="config-update-card">
                  <div className="settings-card-header">
                    <div className="settings-card-title">
                      <ArrowUpCircle size={15} />
                      <span>{t('settings.updateTitle')}</span>
                    </div>
                    <span className="hud-pill accent">v{updateStatus.currentVersion}</span>
                  </div>
                  <span className="setting-desc">{t('settings.updateDesc')}</span>

                  <div className="setting-field">
                    <span className="hud-label">{t('settings.updateCurrentLabel')}</span>
                    <div className="path-display mono">
                      v{updateStatus.currentVersion}
                      {isVersionNewer(updateStatus.latestVersion, updateStatus.currentVersion)
                        ? ` → v${updateStatus.latestVersion}`
                        : ''}
                    </div>
                  </div>

                  {updateStatus.phase === 'available' && updateStatus.latestVersion && (
                    <div className="status-feedback">
                      {t('settings.updateAvailableStatus', { version: updateStatus.latestVersion })}
                    </div>
                  )}
                  {updateStatus.phase === 'downloaded' && updateStatus.latestVersion && (
                    <div className="status-feedback">
                      {t('settings.updateDownloadedStatus', { version: updateStatus.latestVersion })}
                    </div>
                  )}
                  {updateStatus.phase === 'not-available' && (
                    <div className="status-feedback">
                      {t('settings.updateUpToDateStatus', {
                        version: updateStatus.latestVersion || updateStatus.currentVersion
                      })}
                    </div>
                  )}
                  {updateStatus.phase === 'error' && updateStatus.error && (
                    <div className="status-feedback error">{updateStatus.error}</div>
                  )}

                  <div className="path-display-row" style={{ flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="icon-btn primary"
                      disabled={updateStatus.phase === 'checking' || updateStatus.phase === 'downloading'}
                      onClick={() => {
                        setIsUpdateModalOpen(true)
                        void window.electron.updaterCheck?.()
                      }}
                    >
                      <RefreshCw size={12} />
                      {updateStatus.phase === 'checking'
                        ? t('settings.updateCheckingBtn')
                        : t('settings.updateCheckBtn')}
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => setIsUpdateModalOpen(true)}
                    >
                      {t('settings.updateOpenModalBtn')}
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() =>
                        void window.electron.updaterOpenReleases?.(
                          updateStatus.releaseUrl || APP_META.releasesUrl
                        )
                      }
                    >
                      {t('settings.updateOpenReleasesBtn')}
                    </button>
                  </div>
                </section>
              </div>

              <RuntimeCenter
                focusSection={runtimeFocusSection}
                onFocusHandled={() => setRuntimeFocusSection(null)}
                networkMode={networkMode}
                showToastMsg={(msg, isError) => showToastMsg(msg, isError ? 'error' : 'success')}
                onModelsUpdated={() => setRuntimeRevision((n) => n + 1)}
              />
            </main>
          )}
        </div>

        {/* === Bottom Pure Telemetry Status Bar (Exact Figure 4 Fidelity) === */}
        <footer className="terminal-dock">
          {/* Blueprint Joints on Footer Seam (+ left/right, ┴ at 340px vertical seam) */}
          <GridJoint type="cross" style={{ top: 0, left: 0 }} />
          <GridJoint type="cross" style={{ top: 0, left: '100%' }} />
          {(view === 'downloads' || view === 'analysis') && (
            <GridJoint type="t-up" style={{ top: 0, left: 340 }} />
          )}

          <div
            className="terminal-bar"
            onClick={() => setTerminalOpen(!terminalOpen)}
            title={t('downloads.toggleTerminalTitle')}
          >
            <div className="terminal-telemetry-line">
              <span className="t-kv">
                SYS:{' '}
                <strong className={downloadingCount > 0 ? 'accent' : ''}>
                  {downloadingCount > 0 ? 'ACTIVE' : 'STANDBY'}
                </strong>
              </span>
              <span className="t-sep">//</span>
              <span className="t-kv">
                NET_FLOW: <strong>{formatSpeed(totalSpeedMb)}</strong>
              </span>
              <span className="t-sep">//</span>
              <span className="t-kv">
                ERR:{' '}
                <strong className={errorCount > 0 ? 'err' : ''}>{errorCount}</strong>
              </span>
              <span className="t-sep">//</span>
              <span className="t-kv">
                QUEUED: <strong>{queuedCount}</strong>
              </span>
              <span className="t-sep">//</span>
              <span className="t-kv">
                BUFFER: <strong>100% OK</strong>
              </span>
              <span className="t-sep">//</span>
              <span className="t-kv">
                TERM:{' '}
                <strong className={terminalOpen ? 'accent' : ''}>
                  {terminalOpen ? 'OPEN' : 'READY'}
                </strong>
              </span>
              <span className="t-sep">//</span>
              <span className="t-plus">+ + +</span>
            </div>

            <div className="terminal-bar-right" onClick={(e) => e.stopPropagation()}>
              {terminalOpen && globalLogs.length > 0 && (
                <button
                  type="button"
                  className="tactical-text-btn"
                  onClick={() => setGlobalLogs([])}
                >
                  [CLEAR]
                </button>
              )}
              <button
                type="button"
                className="tactical-text-btn"
                onClick={() => setTerminalOpen(!terminalOpen)}
              >
                {terminalOpen ? '[HIDE]' : `[LOGS:${globalLogs.length}]`}
              </button>
            </div>
          </div>

          {terminalOpen && (
            <div className="terminal-body">
              {globalLogs.length === 0 ? (
                <div className="terminal-empty">{t('downloads.emptyLogs', { latest: latestLog })}</div>
              ) : (
                globalLogs.map((log, i) => (
                  <div key={i} className="terminal-line">
                    {log}
                  </div>
                ))
              )}
              <div ref={logEndRef} />
            </div>
          )}
        </footer>
        </div>
        </div>
      </div>

      {/* === Modals & Toast === */}
      <ConfirmModal
        isOpen={isModalOpen}
        onClose={() => {
          setIsModalOpen(false)
          setPlaylistData(null)
        }}
        onConfirmSingle={handleConfirmSingle}
        onConfirmBatch={handleConfirmBatch}
        videoData={videoData}
        playlistData={playlistData}
        collections={videoData?.collections}
        playlistHintUrl={videoData?.playlistHintUrl}
        isLoadingPlaylist={isLoadingPlaylistHint}
        onLoadPlaylistHint={handleLoadPlaylistHint}
        mode={mode}
        savePath={savePath}
      />

      <ConfirmDeleteModal
        isOpen={isDeleteModalOpen}
        onClose={() => setIsDeleteModalOpen(false)}
        onConfirm={handleConfirmDelete}
        taskTitle={deleteTargets[0]?.title || t('common.unknownTask')}
        isBatch={deleteMode === 'bulk'}
        count={deleteTargets.length}
        activeCount={activeTasks.length}
        allowFileOnly={deleteMode !== 'bulk'}
      />

      <ConfirmHlsModal
        isOpen={isHlsModalOpen}
        data={hlsData}
        onClose={() => {
          setIsHlsModalOpen(false)
          setHlsData(null)
          setGlobalLogs((prev) => [...prev, t('downloads.hlsCanceledLog')].slice(-100))
        }}
        onConfirm={handleConfirmHls}
      />

      <Toast toasts={toasts} onDismiss={dismissToast} />

      <UpdateModal
        isOpen={isUpdateModalOpen}
        onClose={() => setIsUpdateModalOpen(false)}
        status={updateStatus}
        hasActiveJobs={hasActiveJobs}
        onCheck={() => void window.electron.updaterCheck?.()}
        onDownload={(opts) => void window.electron.updaterDownload?.(opts)}
        onCancel={() => void window.electron.updaterCancel?.()}
        onInstall={(opts) => void window.electron.updaterInstall?.(opts)}
        onOpenReleases={(targetUrl) => void window.electron.updaterOpenReleases?.(targetUrl)}
      />
    </div>
  )
}

export default App
