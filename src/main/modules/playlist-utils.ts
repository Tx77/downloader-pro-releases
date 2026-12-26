import {
  formatDurationClock,
  type PlaylistData,
  type PlaylistItem,
  type PlaylistSourceKind
} from '../../shared/playlist-types'

export type ClassifiedUrlKind =
  | 'bilibili-season'
  | 'bilibili-series'
  | 'bilibili-favlist'
  | 'bilibili-watchlater'
  | 'bilibili-list'
  | 'bilibili-bangumi'
  | 'bilibili-video'
  | 'youtube-playlist'
  | 'youtube-watch-with-list'
  | 'other'

export interface ClassifiedUrl {
  url: string
  isExplicitPlaylist: boolean
  kind: ClassifiedUrlKind
  mid?: string
  sid?: string
  fid?: string
  bvid?: string
  aid?: string
  page?: number
  playlistHintUrl?: string
}

const TRAILING_URL_PUNCT_RE = /[）】」。，,;'"、\]}]+$/

export function extractFirstUrl(rawInput: string): string {
  const trimmed = String(rawInput || '').trim()
  if (!trimmed) return ''
  if (/^https?:\/\//i.test(trimmed)) {
    const firstToken = trimmed.split(/\s+/)[0] || trimmed
    return firstToken.replace(TRAILING_URL_PUNCT_RE, '')
  }
  const match = trimmed.match(/https?:\/\/[^\s<>"'）】」。，,；;、\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]+/)
  if (match?.[0]) {
    return match[0].replace(TRAILING_URL_PUNCT_RE, '')
  }
  return trimmed
}

export function normalizeBilibiliCoverUrl(url?: string): string {
  const raw = String(url || '').trim()
  if (!raw) return ''
  if (raw.startsWith('//')) return `https:${raw}`
  if (raw.startsWith('http://')) return `https://${raw.slice(7)}`
  return raw
}

function parsePositiveInt(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 1) return undefined
  return Math.floor(num)
}

export function classifyPlaylistUrl(rawUrl: string): ClassifiedUrl {
  const url = extractFirstUrl(rawUrl)
  if (!url) {
    return { url: '', isExplicitPlaylist: false, kind: 'other' }
  }

  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { url, isExplicitPlaylist: false, kind: 'other' }
  }

  const host = parsed.hostname.toLowerCase()
  const path = parsed.pathname
  const params = parsed.searchParams

  if (host === 'space.bilibili.com') {
    const listsMatch = path.match(/^\/(\d+)\/lists\/(\d+)/i)
    if (listsMatch) {
      const type = (params.get('type') || 'season').toLowerCase()
      return {
        url,
        isExplicitPlaylist: true,
        kind: type === 'series' ? 'bilibili-series' : 'bilibili-season',
        mid: listsMatch[1],
        sid: listsMatch[2]
      }
    }

    const channelCollectionMatch = path.match(/^\/(\d+)\/channel\/collectiondetail/i)
    if (channelCollectionMatch) {
      const sid = params.get('sid') || undefined
      return {
        url,
        isExplicitPlaylist: true,
        kind: 'bilibili-season',
        mid: channelCollectionMatch[1],
        sid
      }
    }

    const channelSeriesMatch = path.match(/^\/(\d+)\/channel\/seriesdetail/i)
    if (channelSeriesMatch) {
      const sid = params.get('sid') || undefined
      return {
        url,
        isExplicitPlaylist: true,
        kind: 'bilibili-series',
        mid: channelSeriesMatch[1],
        sid
      }
    }

    const favMatch = path.match(/^\/(\d+)\/favlist/i)
    if (favMatch) {
      const fid = params.get('fid') || undefined
      return {
        url,
        isExplicitPlaylist: true,
        kind: 'bilibili-favlist',
        mid: favMatch[1],
        fid
      }
    }
  }

  if (host === 'b23.tv' || host.endsWith('.b23.tv')) {
    return {
      url,
      isExplicitPlaylist: false,
      kind: 'bilibili-video'
    }
  }

  if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
    const medialistPlaySpace = path.match(/^\/medialist\/play\/(\d+)/i)
    if (medialistPlaySpace) {
      const business = (params.get('business') || '').toLowerCase()
      const businessId = params.get('business_id') || undefined
      if (business === 'space_collection' && businessId) {
        return {
          url,
          isExplicitPlaylist: true,
          kind: 'bilibili-season',
          mid: medialistPlaySpace[1],
          sid: businessId
        }
      }
      if (business === 'space_series' && businessId) {
        return {
          url,
          isExplicitPlaylist: true,
          kind: 'bilibili-series',
          mid: medialistPlaySpace[1],
          sid: businessId
        }
      }
      return {
        url,
        isExplicitPlaylist: true,
        kind: 'bilibili-list',
        mid: medialistPlaySpace[1],
        sid: businessId
      }
    }

    const favMlMatch = path.match(/^\/(?:medialist\/(?:detail|play)|list)\/ml(\d+)/i)
    if (favMlMatch) {
      return {
        url,
        isExplicitPlaylist: true,
        kind: 'bilibili-favlist',
        fid: favMlMatch[1]
      }
    }

    if (/^\/list\/watchlater(?:\/|$)/i.test(path)) {
      return {
        url,
        isExplicitPlaylist: true,
        kind: 'bilibili-watchlater'
      }
    }

    const listMatch = path.match(/^\/list\/(\d+)/i)
    if (listMatch) {
      return {
        url,
        isExplicitPlaylist: true,
        kind: 'bilibili-list',
        mid: listMatch[1],
        sid: params.get('sid') || undefined,
        bvid: params.get('bvid') || undefined
      }
    }

    if (/^\/(?:bangumi|cheese)\/play\/ss\d+/i.test(path)) {
      return {
        url,
        isExplicitPlaylist: true,
        kind: 'bilibili-bangumi'
      }
    }

    const videoBvMatch = path.match(/\/video\/(BV[0-9A-Za-z]+)/i)
    if (videoBvMatch) {
      return {
        url,
        isExplicitPlaylist: false,
        kind: 'bilibili-video',
        bvid: videoBvMatch[1],
        page: parsePositiveInt(params.get('p'))
      }
    }

    const videoAvMatch = path.match(/\/video\/av(\d+)/i)
    if (videoAvMatch) {
      return {
        url,
        isExplicitPlaylist: false,
        kind: 'bilibili-video',
        aid: videoAvMatch[1],
        page: parsePositiveInt(params.get('p'))
      }
    }
  }

  if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
    if (/^\/playlist(?:\/|$)/i.test(path) && params.get('list')) {
      return {
        url,
        isExplicitPlaylist: true,
        kind: 'youtube-playlist'
      }
    }
    if (/^\/watch(?:\/|$)/i.test(path) && params.get('v') && params.get('list')) {
      return {
        url,
        isExplicitPlaylist: false,
        kind: 'youtube-watch-with-list',
        playlistHintUrl: url
      }
    }
  }

  return { url, isExplicitPlaylist: false, kind: 'other' }
}

export function buildCollectionsFromBilibiliView(
  viewData: any,
  sourceUrl: string,
  currentPage?: number
): PlaylistData[] {
  if (!viewData || typeof viewData !== 'object') return []
  const collections: PlaylistData[] = []
  const bvid = String(viewData.bvid || '').trim()
  const cover = normalizeBilibiliCoverUrl(viewData.pic)
  const uploader = String(viewData.owner?.name || '').trim() || undefined
  const activePage = parsePositiveInt(String(currentPage ?? '')) ?? 1

  // 1) Multi-P (分P)
  const pages = Array.isArray(viewData.pages) ? viewData.pages : []
  if (bvid && pages.length > 1) {
    const items: PlaylistItem[] = pages.map((p: any, i: number) => {
      const pageNum = parsePositiveInt(String(p?.page ?? '')) ?? i + 1
      const durationSec = Number(p?.duration) || 0
      const partTitle = String(p?.part || '').trim() || `P${pageNum}`
      return {
        id: `${bvid}-p${pageNum}`,
        index: i + 1,
        title: partTitle,
        url: `https://www.bilibili.com/video/${bvid}/?p=${pageNum}`,
        durationSec,
        duration: formatDurationClock(durationSec),
        thumbnail: cover || undefined,
        bvid,
        page: pageNum
      }
    })
    const currentItem = items.find((item) => item.page === activePage) || items[0]
    collections.push({
      id: `multip-${bvid}`,
      title: String(viewData.title || bvid).trim(),
      sourceKind: 'bilibili-multip',
      sourceUrl: `https://www.bilibili.com/video/${bvid}/`,
      thumbnail: cover || undefined,
      uploader,
      totalCount: items.length,
      currentItemId: currentItem?.id,
      items
    })
  }

  // 2) UGC Season (合集)
  const season = viewData.ugc_season
  const sections = Array.isArray(season?.sections) ? season.sections : []
  if (sections.length > 0) {
    const rawEpisodes: Array<{ ep: any; sectionTitle?: string }> = []
    const multiSection = sections.length > 1
    for (const sec of sections) {
      const sectionTitle = multiSection ? String(sec?.title || '').trim() || undefined : undefined
      const eps = Array.isArray(sec?.episodes) ? sec.episodes : []
      for (const ep of eps) {
        if (!ep || !ep.bvid) continue
        rawEpisodes.push({ ep, sectionTitle })
      }
    }

    if (rawEpisodes.length > 1) {
      const bvidCounts = new Map<string, number>()
      for (const { ep } of rawEpisodes) {
        const id = String(ep.bvid)
        bvidCounts.set(id, (bvidCounts.get(id) ?? 0) + 1)
      }

      const items: PlaylistItem[] = rawEpisodes.map(({ ep, sectionTitle }, i) => {
        const epBvid = String(ep.bvid).trim()
        const epPage = parsePositiveInt(String(ep?.page?.page ?? '')) ?? 1
        const isRepeated = (bvidCounts.get(epBvid) ?? 0) > 1
        const includePage = isRepeated || epPage > 1
        const epUrl = includePage
          ? `https://www.bilibili.com/video/${epBvid}/?p=${epPage}`
          : `https://www.bilibili.com/video/${epBvid}/`
        const durationSec = Number(ep?.arc?.duration ?? ep?.page?.duration) || 0
        const epTitle = String(ep?.title || ep?.arc?.title || epBvid).trim()
        const epThumb = normalizeBilibiliCoverUrl(ep?.arc?.pic) || cover || undefined
        return {
          id: isRepeated ? `${epBvid}-p${epPage}-${i + 1}` : epBvid,
          index: i + 1,
          title: epTitle,
          url: epUrl,
          durationSec,
          duration: formatDurationClock(durationSec),
          thumbnail: epThumb,
          sectionTitle,
          bvid: epBvid,
          page: epPage
        }
      })

      let currentItemId: string | undefined
      if (bvid) {
        const matches = items.filter((item) => item.bvid === bvid)
        if (matches.length === 1) {
          currentItemId = matches[0].id
        } else if (matches.length > 1) {
          currentItemId = (matches.find((item) => item.page === activePage) || matches[0]).id
        }
      }

      const seasonId = String(season.id || bvid || 'season')
      const seasonTitle = String(season.title || viewData.title || sourceUrl).trim()
      const seasonCover = normalizeBilibiliCoverUrl(season.cover) || cover || undefined
      const mid = season.mid ? String(season.mid) : undefined
      const seasonSourceUrl =
        mid && season.id
          ? `https://space.bilibili.com/${mid}/lists/${season.id}?type=season`
          : sourceUrl

      collections.push({
        id: `season-${seasonId}`,
        title: seasonTitle,
        sourceKind: 'bilibili-season',
        sourceUrl: seasonSourceUrl,
        thumbnail: seasonCover,
        uploader,
        totalCount: items.length,
        currentItemId,
        items
      })
    }
  }

  return collections
}

export function buildPlaylistFromBilibiliSeasonApi(
  meta: any,
  archives: any[],
  sourceUrl: string,
  currentBvid?: string
): PlaylistData | null {
  const valid = (Array.isArray(archives) ? archives : []).filter((a) => a && a.bvid)
  if (!valid.length) return null

  const items: PlaylistItem[] = valid.map((arc, i) => {
    const bvid = String(arc.bvid).trim()
    const durationSec = Number(arc.duration) || 0
    return {
      id: bvid,
      index: i + 1,
      title: String(arc.title || bvid).trim(),
      url: `https://www.bilibili.com/video/${bvid}/`,
      durationSec,
      duration: formatDurationClock(durationSec),
      thumbnail: normalizeBilibiliCoverUrl(arc.pic) || undefined,
      bvid
    }
  })

  const total = Number(meta?.total) || items.length
  const currentItemId = currentBvid ? items.find((x) => x.bvid === currentBvid)?.id : undefined

  return {
    id: `season-${meta?.season_id || 'list'}`,
    title: String(meta?.name || meta?.title || sourceUrl).trim(),
    sourceKind: 'bilibili-season',
    sourceUrl,
    thumbnail: normalizeBilibiliCoverUrl(meta?.cover) || items[0]?.thumbnail,
    totalCount: items.length,
    truncated: total > items.length,
    currentItemId,
    items
  }
}

export function buildPlaylistFromBilibiliSeriesApi(
  seriesTitle: string,
  archives: any[],
  sourceUrl: string,
  currentBvid?: string,
  uploader?: string,
  totalFromMeta?: number
): PlaylistData | null {
  const valid = (Array.isArray(archives) ? archives : []).filter((a) => a && a.bvid)
  if (!valid.length) return null

  const items: PlaylistItem[] = valid.map((arc, i) => {
    const bvid = String(arc.bvid).trim()
    const durationSec = Number(arc.duration) || 0
    return {
      id: bvid,
      index: i + 1,
      title: String(arc.title || bvid).trim(),
      url: `https://www.bilibili.com/video/${bvid}/`,
      durationSec,
      duration: formatDurationClock(durationSec),
      thumbnail: normalizeBilibiliCoverUrl(arc.pic) || undefined,
      bvid
    }
  })

  const currentItemId = currentBvid ? items.find((x) => x.bvid === currentBvid)?.id : undefined
  const total = Number(totalFromMeta) || items.length

  return {
    id: `series-${seriesTitle || 'list'}`,
    title: String(seriesTitle || sourceUrl).trim(),
    sourceKind: 'bilibili-series',
    sourceUrl,
    thumbnail: items[0]?.thumbnail,
    uploader: uploader || undefined,
    totalCount: items.length,
    truncated: total > items.length,
    currentItemId,
    items
  }
}

export function buildPlaylistFromBilibiliFavApi(
  info: any,
  medias: any[],
  sourceUrl: string
): PlaylistData | null {
  const valid = (Array.isArray(medias) ? medias : []).filter(
    (m) => m && m.bvid && Number(m.attr) !== 9
  )
  if (!valid.length) return null

  const items: PlaylistItem[] = valid.map((m, i) => {
    const bvid = String(m.bvid).trim()
    const durationSec = Number(m.duration) || 0
    return {
      id: bvid,
      index: i + 1,
      title: String(m.title || bvid).trim(),
      url: `https://www.bilibili.com/video/${bvid}/`,
      durationSec,
      duration: formatDurationClock(durationSec),
      thumbnail: normalizeBilibiliCoverUrl(m.cover) || undefined,
      bvid
    }
  })

  const total = Number(info?.media_count) || items.length

  return {
    id: `fav-${info?.id || 'list'}`,
    title: String(info?.title || sourceUrl).trim(),
    sourceKind: 'bilibili-favlist',
    sourceUrl,
    thumbnail: normalizeBilibiliCoverUrl(info?.cover) || items[0]?.thumbnail,
    uploader: String(info?.upper?.name || '').trim() || undefined,
    totalCount: items.length,
    truncated: total > items.length,
    items
  }
}

function inferPlaylistSourceKind(json: any, sourceUrl: string): PlaylistSourceKind {
  const classified = classifyPlaylistUrl(sourceUrl)
  if (
    classified.kind === 'bilibili-season' ||
    classified.kind === 'bilibili-series' ||
    classified.kind === 'bilibili-favlist' ||
    classified.kind === 'bilibili-bangumi' ||
    classified.kind === 'bilibili-list'
  ) {
    return classified.kind
  }
  const key = String(json?.extractor_key || json?.extractor || '').toLowerCase()
  if (key.includes('collectionlist')) return 'bilibili-season'
  if (key.includes('serieslist')) return 'bilibili-series'
  if (key.includes('favoriteslist')) return 'bilibili-favlist'
  if (key.includes('bangumi') || key.includes('cheese')) return 'bilibili-bangumi'
  if (key.includes('watchlater')) return 'bilibili-list'
  return 'playlist'
}

function resolveYtdlpEntryUrl(entry: any, parentExtractorKey: string): string {
  const webpageUrl = String(entry?.webpage_url || '').trim()
  if (/^https?:\/\//i.test(webpageUrl)) return webpageUrl

  const rawUrl = String(entry?.url || '').trim()
  if (/^https?:\/\//i.test(rawUrl)) return rawUrl

  const id = String(entry?.id || rawUrl || '').trim()
  if (!id) return ''

  const ieKey = String(entry?.ie_key || entry?.extractor_key || parentExtractorKey || '').toLowerCase()
  if (ieKey.includes('bilibili')) {
    if (/^BV[0-9A-Za-z]+$/i.test(id)) return `https://www.bilibili.com/video/${id}/`
    if (/^av\d+$/i.test(id)) return `https://www.bilibili.com/video/${id}/`
    if (/^ep\d+$/i.test(id)) return `https://www.bilibili.com/bangumi/play/${id}`
    if (/^\d+$/.test(id)) return `https://www.bilibili.com/video/av${id}/`
  }
  if (ieKey.includes('youtube')) {
    return `https://www.youtube.com/watch?v=${id}`
  }

  return ''
}

function pickEntryThumbnail(entry: any): string | undefined {
  if (typeof entry?.thumbnail === 'string' && entry.thumbnail.trim()) {
    return normalizeBilibiliCoverUrl(entry.thumbnail)
  }
  if (Array.isArray(entry?.thumbnails) && entry.thumbnails.length > 0) {
    const last = entry.thumbnails[entry.thumbnails.length - 1]
    if (last?.url) return normalizeBilibiliCoverUrl(String(last.url))
  }
  return undefined
}

export function buildPlaylistFromYtdlpJson(json: any, sourceUrl: string): PlaylistData | null {
  if (!json || typeof json !== 'object') return null
  const entries = Array.isArray(json.entries) ? json.entries : []
  const parentExtractorKey = String(json.extractor_key || json.extractor || '')

  const items: PlaylistItem[] = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const itemUrl = resolveYtdlpEntryUrl(entry, parentExtractorKey)
    if (!itemUrl) continue
    const durationSec = Number(entry.duration) || 0
    const rawId = String(entry.id || itemUrl).trim()
    const index = items.length + 1
    const title = String(entry.title || entry.fulltitle || rawId || `Item ${index}`).trim()
    const bvidMatch = itemUrl.match(/\/video\/(BV[0-9A-Za-z]+)/i)
    items.push({
      id: `${rawId}-${index}`,
      index,
      title,
      url: itemUrl,
      durationSec,
      duration:
        typeof entry.duration_string === 'string' && entry.duration_string.trim()
          ? entry.duration_string.trim()
          : formatDurationClock(durationSec),
      thumbnail: pickEntryThumbnail(entry),
      bvid: bvidMatch?.[1]
    })
  }

  if (!items.length) return null

  const playlistCount = Number(json.playlist_count) || 0
  return {
    id: String(json.id || sourceUrl).trim(),
    title: String(json.title || json.playlist_title || sourceUrl).trim(),
    sourceKind: inferPlaylistSourceKind(json, sourceUrl),
    sourceUrl: String(json.webpage_url || sourceUrl).trim(),
    thumbnail: pickEntryThumbnail(json) || items[0]?.thumbnail,
    uploader: String(json.uploader || json.channel || '').trim() || undefined,
    totalCount: items.length,
    truncated: playlistCount > items.length,
    items
  }
}
