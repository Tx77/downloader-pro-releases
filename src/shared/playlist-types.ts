export type PlaylistSourceKind =
  | 'bilibili-season'
  | 'bilibili-series'
  | 'bilibili-multip'
  | 'bilibili-favlist'
  | 'bilibili-bangumi'
  | 'bilibili-list'
  | 'playlist'

export type BatchQualityPreset = 'best' | '2160' | '1080' | '720' | '480'

export type BatchVideoContainer = 'mp4' | 'mkv'

export type BatchAudioFormat = 'mp3' | 'm4a' | 'flac' | 'opus'

export type BatchSubtitleLangPreset = 'zh' | 'zh-hant' | 'en' | 'ja' | 'all'

export interface DownloadOutputFormat {
  videoContainer?: BatchVideoContainer
  audioFormat?: BatchAudioFormat
}

export function expandBatchSubtitleLangs(presets: BatchSubtitleLangPreset[]): string[] {
  if (!Array.isArray(presets) || presets.length === 0 || presets.includes('all')) {
    return ['all']
  }
  const map: Record<Exclude<BatchSubtitleLangPreset, 'all'>, string[]> = {
    zh: ['zh-Hans', 'zh-CN', 'zh'],
    'zh-hant': ['zh-Hant', 'zh-TW', 'zh-HK'],
    en: ['en'],
    ja: ['ja']
  }
  const out = new Set<string>()
  for (const preset of presets) {
    if (preset === 'all') return ['all']
    const items = map[preset]
    if (items) {
      for (const lang of items) out.add(lang)
    }
  }
  return out.size > 0 ? Array.from(out) : ['all']
}

export interface PlaylistItem {
  id: string
  index: number
  title: string
  url: string
  durationSec: number
  duration: string
  thumbnail?: string
  sectionTitle?: string
  bvid?: string
  page?: number
}

export interface PlaylistData {
  id: string
  title: string
  sourceKind: PlaylistSourceKind
  sourceUrl: string
  thumbnail?: string
  uploader?: string
  totalCount: number
  truncated?: boolean
  currentItemId?: string
  items: PlaylistItem[]
}

export function formatDurationClock(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '--:--'
  const total = Math.round(sec)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export function parseIndexRangeExpression(expr: string, maxIndex: number): number[] {
  if (!Number.isFinite(maxIndex) || maxIndex < 1) return []
  const cleaned = String(expr || '').trim()
  if (!cleaned) return []

  const tokens = cleaned
    .split(/[\s,，;；]+/)
    .map((t) => t.trim())
    .filter(Boolean)

  const selected = new Set<number>()
  for (const token of tokens) {
    const rangeMatch = token.match(/^(\d+)\s*[-–~]\s*(\d+)$/)
    if (rangeMatch) {
      let start = Number(rangeMatch[1])
      let end = Number(rangeMatch[2])
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue
      if (start > end) [start, end] = [end, start]
      const clampedStart = Math.max(1, start)
      const clampedEnd = Math.min(Math.floor(maxIndex), end)
      for (let i = clampedStart; i <= clampedEnd; i++) {
        selected.add(i)
      }
      continue
    }

    const singleMatch = token.match(/^(\d+)$/)
    if (singleMatch) {
      const idx = Number(singleMatch[1])
      if (Number.isFinite(idx) && idx >= 1 && idx <= Math.floor(maxIndex)) {
        selected.add(idx)
      }
    }
  }

  return Array.from(selected).sort((a, b) => a - b)
}

export function formatPlaylistQualitySelector(preset: BatchQualityPreset): string | null {
  if (preset === 'best') return null
  return `bestvideo[height<=${preset}]+bestaudio/best[height<=${preset}]/bestvideo+bestaudio/best`
}

export function sanitizeSubfolderName(name: string, fallback = 'collection'): string {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80)
    .replace(/[.\s]+$/g, '')
  return cleaned || fallback
}

export function joinSaveSubfolder(basePath: string, folderName: string): string {
  const base = String(basePath || '').trim()
  const safeFolder = sanitizeSubfolderName(folderName)
  if (!base) return safeFolder
  const sep = base.includes('\\') ? '\\' : '/'
  const trimmedBase = base.replace(/[\\/]+$/, '')
  if (!trimmedBase) {
    return `${sep}${safeFolder}`
  }
  return `${trimmedBase}${sep}${safeFolder}`
}

export function buildBatchTaskTitle(
  rawTitle: string,
  index: number,
  totalCount: number,
  withPrefix: boolean
): string {
  const cleanTitle = String(rawTitle || '').trim() || `episode-${index}`
  if (!withPrefix) return cleanTitle
  const width = Math.max(2, String(Math.max(1, totalCount)).length)
  const prefix = String(Math.max(1, index)).padStart(width, '0')
  return `${prefix} - ${cleanTitle}`
}

export function deduplicateBatchTitles(titles: string[]): string[] {
  const seen = new Map<string, number>()
  return titles.map((raw) => {
    const base = String(raw || '').trim() || 'video'
    const key = base.toLowerCase()
    const count = (seen.get(key) ?? 0) + 1
    seen.set(key, count)
    if (count === 1) return base
    return `${base} (${count})`
  })
}
