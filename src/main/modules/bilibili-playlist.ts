import { session } from 'electron'
import { getElectronProxyConfig } from './network-config'
import {
  buildCollectionsFromBilibiliView,
  buildPlaylistFromBilibiliFavApi,
  buildPlaylistFromBilibiliSeasonApi,
  buildPlaylistFromBilibiliSeriesApi
} from './playlist-utils'
import type { PlaylistData } from '../../shared/playlist-types'

const BILI_API_PARTITION = 'persist:bilibili-api'
const BILI_REFERRER = 'https://www.bilibili.com/'
const BILI_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

function isBilibiliHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase()
    return host === 'bilibili.com' || host.endsWith('.bilibili.com')
  } catch {
    return false
  }
}

function normalizeCookieHeader(rawCookie?: string): string {
  const trimmed = String(rawCookie || '').trim()
  if (!trimmed) return ''
  return trimmed.replace(/^Cookie:\s*/i, '').trim()
}

async function fetchBilibiliJson(
  url: string,
  sessData?: string,
  timeoutMs = 6000
): Promise<any | null> {
  if (!isBilibiliHost(url)) return null

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const biliSession = session.fromPartition(BILI_API_PARTITION)
    await biliSession.setProxy(getElectronProxyConfig()).catch(() => undefined)

    const headers: Record<string, string> = {
      'User-Agent': BILI_UA,
      Accept: 'application/json, text/plain, */*'
    }
    const cookie = normalizeCookieHeader(sessData)
    if (cookie) {
      headers.Cookie = cookie
    }

    // Do not set forbidden Referer/Origin headers on Electron session.fetch.
    const res = await biliSession.fetch(url, {
      headers,
      signal: controller.signal,
      redirect: 'follow',
      bypassCustomProtocolHandlers: true,
      referrer: BILI_REFERRER,
      referrerPolicy: 'unsafe-url'
    })
    if (!res.ok) return null
    const json = await res.json()
    if (!json || json.code !== 0) return null
    return json.data ?? null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchBilibiliViewCollections(params: {
  bvid?: string
  aid?: string
  page?: number
  sourceUrl: string
  sessData?: string
}): Promise<PlaylistData[]> {
  const query = params.bvid
    ? `bvid=${encodeURIComponent(params.bvid)}`
    : params.aid
      ? `aid=${encodeURIComponent(params.aid)}`
      : ''
  if (!query) return []

  const data = await fetchBilibiliJson(
    `https://api.bilibili.com/x/web-interface/view?${query}`,
    params.sessData
  )
  if (!data) return []
  return buildCollectionsFromBilibiliView(data, params.sourceUrl, params.page)
}

export async function fetchBilibiliSeasonPlaylist(params: {
  mid: string
  seasonId: string
  sourceUrl: string
  currentBvid?: string
  sessData?: string
}): Promise<PlaylistData | null> {
  const pageSize = 100
  const maxPages = 5
  const allArchives: any[] = []
  let meta: any = null

  for (let page = 1; page <= maxPages; page++) {
    const apiUrl =
      `https://api.bilibili.com/x/polymer/web-space/seasons_archives_list` +
      `?mid=${encodeURIComponent(params.mid)}` +
      `&season_id=${encodeURIComponent(params.seasonId)}` +
      `&sort_reverse=false&page_num=${page}&page_size=${pageSize}`
    const data = await fetchBilibiliJson(apiUrl, params.sessData)
    if (!data) break
    if (!meta && data.meta) meta = data.meta
    const archives = Array.isArray(data.archives) ? data.archives : []
    allArchives.push(...archives)

    const total = Number(meta?.total ?? data.page?.total ?? 0)
    if (archives.length < pageSize || (total > 0 && allArchives.length >= total)) {
      break
    }
  }

  return buildPlaylistFromBilibiliSeasonApi(meta, allArchives, params.sourceUrl, params.currentBvid)
}

export async function fetchBilibiliSeriesPlaylist(params: {
  mid: string
  seriesId: string
  sourceUrl: string
  currentBvid?: string
  sessData?: string
}): Promise<PlaylistData | null> {
  const metaData = await fetchBilibiliJson(
    `https://api.bilibili.com/x/series/series?series_id=${encodeURIComponent(params.seriesId)}`,
    params.sessData
  )
  const seriesTitle = String(metaData?.meta?.name || params.sourceUrl).trim()
  const totalFromMeta = Number(metaData?.meta?.total) || 0

  const pageSize = 100
  const maxPages = 5
  const allArchives: any[] = []

  for (let page = 1; page <= maxPages; page++) {
    const apiUrl =
      `https://api.bilibili.com/x/series/archives` +
      `?mid=${encodeURIComponent(params.mid)}` +
      `&series_id=${encodeURIComponent(params.seriesId)}` +
      `&only_normal=true&sort=desc&pn=${page}&ps=${pageSize}`
    const data = await fetchBilibiliJson(apiUrl, params.sessData)
    if (!data) break
    const archives = Array.isArray(data.archives) ? data.archives : []
    allArchives.push(...archives)

    const total = Number(totalFromMeta || data.page?.total || 0)
    if (archives.length < pageSize || (total > 0 && allArchives.length >= total)) {
      break
    }
  }

  return buildPlaylistFromBilibiliSeriesApi(
    seriesTitle,
    allArchives,
    params.sourceUrl,
    params.currentBvid,
    undefined,
    totalFromMeta
  )
}

export async function fetchBilibiliFavPlaylist(params: {
  mediaId: string
  sourceUrl: string
  sessData?: string
}): Promise<PlaylistData | null> {
  const pageSize = 20
  const maxPages = 15
  const allMedias: any[] = []
  let info: any = null

  for (let page = 1; page <= maxPages; page++) {
    const apiUrl =
      `https://api.bilibili.com/x/v3/fav/resource/list` +
      `?media_id=${encodeURIComponent(params.mediaId)}` +
      `&pn=${page}&ps=${pageSize}&platform=web`
    const data = await fetchBilibiliJson(apiUrl, params.sessData)
    if (!data) break
    if (!info && data.info) info = data.info
    const medias = Array.isArray(data.medias) ? data.medias : []
    allMedias.push(...medias)

    if (!data.has_more || medias.length === 0) {
      break
    }
  }

  return buildPlaylistFromBilibiliFavApi(info, allMedias, params.sourceUrl)
}
