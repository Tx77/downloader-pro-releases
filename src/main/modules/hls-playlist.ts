import { createHash } from 'crypto'

export interface HlsVariant {
  url: string
  bandwidth: number
  resolution: string | null
  codecs: string | null
  audioGroup: string | null
}

export interface HlsSegmentKey {
  method: 'AES-128'
  uri: string
  iv: Buffer
}

export interface HlsSegment {
  index: number
  mediaSequence: number
  url: string
  duration: number
  key: HlsSegmentKey | null
  discontinuity: boolean
}

export type HlsPlaylistUnsupportedReason =
  | 'not_m3u8'
  | 'live_stream'
  | 'unsupported_encryption'
  | 'invalid_key'
  | 'byterange_not_supported'
  | 'multiple_init_maps'
  | 'separate_audio_rendition'
  | 'no_segments'
  | 'invalid_url'

export interface ParsedMasterPlaylist {
  kind: 'master'
  variants: HlsVariant[]
  bestVariant: HlsVariant | null
  hasExternalAudioForBest: boolean
}

export type ParsedMediaPlaylist =
  | {
      kind: 'media'
      supported: true
      mediaSequence: number
      hasEndList: boolean
      totalDurationSec: number
      initSegmentUrl: string | null
      segmentExt: 'ts' | 'm4s'
      segments: HlsSegment[]
    }
  | {
      kind: 'media'
      supported: false
      reason: HlsPlaylistUnsupportedReason
      detail?: string
    }

export type ParsedHlsPlaylist = ParsedMasterPlaylist | ParsedMediaPlaylist

/**
 * Sanitize video title into a filesystem-safe filename stem matching hls-sniffer.ts.
 */
export function sanitizeHlsFileName(name: string): string {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  return cleaned.slice(0, 120) || 'video'
}

/**
 * Strip query string and hash fragment from a playlist URL to keep cache keys stable across signed URL refreshes.
 */
export function stripUrlQuery(urlStr: string): string {
  try {
    const parsed = new URL(urlStr)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return String(urlStr || '').replace(/[?#].*$/, '')
  }
}

/**
 * Compute a deterministic 16-char hex cache directory key from title, output extension, and query-stripped playlist URL.
 */
export function computeHlsCacheKey(title: string, outExt: string, m3u8Url: string): string {
  const stablePlaylistPath = stripUrlQuery(m3u8Url)
  const raw = `${sanitizeHlsFileName(title)}|${outExt}|${stablePlaylistPath}`
  return createHash('sha256').update(raw).digest('hex').slice(0, 16)
}

/**
 * Parse M3U8 attribute lists (KEY=VALUE,KEY2="quoted,value"), preserving commas inside quotes and uppercasing keys.
 */
export function parseM3u8Attributes(raw: string): Record<string, string> {
  const result: Record<string, string> = {}
  const input = String(raw || '').trim()
  let i = 0

  while (i < input.length) {
    while (i < input.length && (input[i] === ' ' || input[i] === '\t' || input[i] === ',')) {
      i++
    }
    if (i >= input.length) break

    const eqIdx = input.indexOf('=', i)
    if (eqIdx === -1) break

    const key = input.slice(i, eqIdx).trim().toUpperCase()
    i = eqIdx + 1

    if (!key) break

    if (input[i] === '"') {
      i++
      let val = ''
      while (i < input.length) {
        if (input[i] === '\\' && i + 1 < input.length) {
          val += input[i + 1]
          i += 2
          continue
        }
        if (input[i] === '"') {
          i++
          break
        }
        val += input[i]
        i++
      }
      result[key] = val
    } else {
      const commaIdx = input.indexOf(',', i)
      const val = (commaIdx === -1 ? input.slice(i) : input.slice(i, commaIdx)).trim()
      result[key] = val
      i = commaIdx === -1 ? input.length : commaIdx + 1
    }
  }

  return result
}

/**
 * Derive a 16-byte AES-128-CBC IV from an explicit hex string (`0x...`) or big-endian media sequence number.
 */
export function deriveAes128Iv(sequenceNumber: number, explicitIvHex?: string | null): Buffer | null {
  if (explicitIvHex !== undefined && explicitIvHex !== null) {
    const raw = String(explicitIvHex).trim().replace(/^0x/i, '')
    if (!/^[0-9a-fA-F]{1,32}$/.test(raw)) {
      return null
    }
    return Buffer.from(raw.padStart(32, '0'), 'hex')
  }

  if (!Number.isInteger(sequenceNumber) || sequenceNumber < 0) {
    return null
  }

  const buf = Buffer.alloc(16, 0)
  buf.writeBigUInt64BE(BigInt(sequenceNumber), 8)
  return buf
}

/**
 * Resolve a relative or absolute playlist/segment URI against a base URL and allow http(s) only.
 */
export function resolvePlaylistUrl(uri: string, baseUrl: string): string | null {
  const trimmed = String(uri || '').trim()
  if (!trimmed) return null
  try {
    const resolved = new URL(trimmed, baseUrl)
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return null
    }
    return resolved.toString()
  } catch {
    return null
  }
}

function parseMasterPlaylist(lines: string[], baseUrl: string): ParsedMasterPlaylist {
  const externalAudioGroups = new Set<string>()
  for (const line of lines) {
    if (!line.startsWith('#EXT-X-MEDIA:')) continue
    const attrs = parseM3u8Attributes(line.slice('#EXT-X-MEDIA:'.length))
    if ((attrs.TYPE || '').toUpperCase() === 'AUDIO' && attrs['GROUP-ID'] && attrs.URI) {
      externalAudioGroups.add(attrs['GROUP-ID'])
    }
  }

  const variants: HlsVariant[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue

    const attrs = parseM3u8Attributes(line.slice('#EXT-X-STREAM-INF:'.length))
    let uriLine = ''
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j]
      if (!candidate || candidate.startsWith('#')) continue
      uriLine = candidate
      i = j
      break
    }

    const resolvedUrl = resolvePlaylistUrl(uriLine, baseUrl)
    if (!resolvedUrl) continue

    const bwRaw = Number(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || 0)
    const bandwidth = Number.isFinite(bwRaw) && bwRaw >= 0 ? bwRaw : 0

    variants.push({
      url: resolvedUrl,
      bandwidth,
      resolution: attrs.RESOLUTION || null,
      codecs: attrs.CODECS || null,
      audioGroup: attrs.AUDIO || null
    })
  }

  variants.sort((a, b) => b.bandwidth - a.bandwidth)
  const bestVariant = variants[0] ?? null
  const hasExternalAudioForBest = Boolean(
    bestVariant?.audioGroup && externalAudioGroups.has(bestVariant.audioGroup)
  )

  return {
    kind: 'master',
    variants,
    bestVariant,
    hasExternalAudioForBest
  }
}

/**
 * Parse an M3U8 Master or Media playlist and determine whether it can be downloaded concurrently.
 */
export function parseM3u8(content: string, baseUrl: string): ParsedHlsPlaylist {
  const cleaned = String(content || '').replace(/^\uFEFF/, '')
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  if (lines.length === 0 || !lines[0].startsWith('#EXTM3U')) {
    return {
      kind: 'media',
      supported: false,
      reason: 'not_m3u8',
      detail: 'Missing #EXTM3U header'
    }
  }

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:'))) {
    return parseMasterPlaylist(lines, baseUrl)
  }

  let mediaSequence = 0
  let hasEndList = false
  let initSegmentUrl: string | null = null
  let currentKey: { uri: string; explicitIv: Buffer | null } | null = null
  let pendingDuration: number | null = null
  let pendingDiscontinuity = false
  const segments: HlsSegment[] = []

  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const seq = Number.parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim(), 10)
      if (Number.isInteger(seq) && seq >= 0) {
        mediaSequence = seq
      }
      continue
    }

    if (line === '#EXT-X-ENDLIST' || line.startsWith('#EXT-X-ENDLIST')) {
      hasEndList = true
      continue
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      return {
        kind: 'media',
        supported: false,
        reason: 'byterange_not_supported',
        detail: line
      }
    }

    if (line === '#EXT-X-DISCONTINUITY') {
      pendingDiscontinuity = true
      continue
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseM3u8Attributes(line.slice('#EXT-X-MAP:'.length))
      if (attrs.BYTERANGE) {
        return {
          kind: 'media',
          supported: false,
          reason: 'byterange_not_supported',
          detail: 'BYTERANGE in #EXT-X-MAP'
        }
      }
      const resolvedMap = resolvePlaylistUrl(attrs.URI || '', baseUrl)
      if (!resolvedMap) {
        return {
          kind: 'media',
          supported: false,
          reason: 'invalid_url',
          detail: 'Invalid #EXT-X-MAP URI'
        }
      }
      if (initSegmentUrl && initSegmentUrl !== resolvedMap) {
        return {
          kind: 'media',
          supported: false,
          reason: 'multiple_init_maps',
          detail: 'Multiple #EXT-X-MAP URIs are not supported'
        }
      }
      initSegmentUrl = resolvedMap
      continue
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseM3u8Attributes(line.slice('#EXT-X-KEY:'.length))
      const method = (attrs.METHOD || '').toUpperCase()

      if (method === 'NONE') {
        currentKey = null
        continue
      }

      if (method !== 'AES-128') {
        return {
          kind: 'media',
          supported: false,
          reason: 'unsupported_encryption',
          detail: method || 'UNKNOWN'
        }
      }

      if (attrs.KEYFORMAT && attrs.KEYFORMAT.toLowerCase() !== 'identity') {
        return {
          kind: 'media',
          supported: false,
          reason: 'unsupported_encryption',
          detail: `Unsupported KEYFORMAT: ${attrs.KEYFORMAT}`
        }
      }

      const resolvedKeyUri = resolvePlaylistUrl(attrs.URI || '', baseUrl)
      if (!resolvedKeyUri) {
        return {
          kind: 'media',
          supported: false,
          reason: 'invalid_key',
          detail: 'Missing or invalid #EXT-X-KEY URI'
        }
      }

      let explicitIv: Buffer | null = null
      if (attrs.IV !== undefined) {
        explicitIv = deriveAes128Iv(0, attrs.IV)
        if (!explicitIv) {
          return {
            kind: 'media',
            supported: false,
            reason: 'invalid_key',
            detail: `Invalid #EXT-X-KEY IV: ${attrs.IV}`
          }
        }
      }

      currentKey = { uri: resolvedKeyUri, explicitIv }
      continue
    }

    if (line.startsWith('#EXTINF:')) {
      const rawDur = line.slice('#EXTINF:'.length).split(',')[0].trim()
      const parsedDur = Number.parseFloat(rawDur)
      pendingDuration = Number.isFinite(parsedDur) && parsedDur >= 0 ? parsedDur : 0
      continue
    }

    if (line.startsWith('#')) {
      continue
    }

    const segmentUrl = resolvePlaylistUrl(line, baseUrl)
    if (!segmentUrl) {
      return {
        kind: 'media',
        supported: false,
        reason: 'invalid_url',
        detail: `Invalid segment URL: ${line}`
      }
    }

    const index = segments.length
    const seq = mediaSequence + index
    let key: HlsSegmentKey | null = null
    if (currentKey) {
      const iv = currentKey.explicitIv ?? deriveAes128Iv(seq)
      if (!iv) {
        return {
          kind: 'media',
          supported: false,
          reason: 'invalid_key',
          detail: `Failed to derive IV for sequence ${seq}`
        }
      }
      key = {
        method: 'AES-128',
        uri: currentKey.uri,
        iv
      }
    }

    segments.push({
      index,
      mediaSequence: seq,
      url: segmentUrl,
      duration: pendingDuration ?? 0,
      key,
      discontinuity: pendingDiscontinuity
    })
    pendingDuration = null
    pendingDiscontinuity = false
  }

  if (!hasEndList) {
    return {
      kind: 'media',
      supported: false,
      reason: 'live_stream',
      detail: 'Missing #EXT-X-ENDLIST'
    }
  }

  if (segments.length === 0) {
    return {
      kind: 'media',
      supported: false,
      reason: 'no_segments',
      detail: 'Playlist contains zero segments'
    }
  }

  let firstPath = ''
  try {
    firstPath = new URL(segments[0].url).pathname
  } catch {
    firstPath = segments[0].url
  }
  const segmentExt: 'ts' | 'm4s' =
    initSegmentUrl !== null || /\.(m4s|mp4|m4a|m4v|cmf[av]?)$/i.test(firstPath) ? 'm4s' : 'ts'
  const totalDurationSec = segments.reduce((sum, seg) => sum + seg.duration, 0)

  return {
    kind: 'media',
    supported: true,
    mediaSequence,
    hasEndList,
    totalDurationSec,
    initSegmentUrl,
    segmentExt,
    segments
  }
}
