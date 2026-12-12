export interface YtdlpFormatLike {
  format_id?: string
  ext?: string
  resolution?: string
  format?: string
  height?: number
  filesize?: number
  filesize_approx?: number
  tbr?: number
  abr?: number
  protocol?: string
  vcodec?: string
  acodec?: string
}

export function isM3u8FormatProtocol(protocol?: string): boolean {
  return typeof protocol === 'string' && /m3u8/i.test(protocol)
}

export function extractFormatHeight(f: Pick<YtdlpFormatLike, 'height' | 'resolution' | 'format'>): number {
  if (typeof f.height === 'number' && Number.isFinite(f.height) && f.height > 0) {
    return f.height
  }
  const res = String(f.resolution || '').trim()
  const wh = res.match(/(\d+)\s*x\s*(\d+)/i)
  if (wh) {
    const h = Number(wh[2])
    if (Number.isFinite(h) && h > 0) return h
  }
  const pMatch = `${res} ${String(f.format || '')}`.match(/\b(\d{3,4})p\b/i)
  if (pMatch) {
    const h = Number(pMatch[1])
    if (Number.isFinite(h) && h > 0) return h
  }
  return 0
}

/**
 * Format yt-dlp stream filesize while avoiding peak-bitrate `BANDWIDTH * duration`
 * overestimates on `m3u8_native` segmented playlists.
 */
export function formatYtdlpSizeLabel(
  f: Pick<YtdlpFormatLike, 'filesize' | 'filesize_approx' | 'tbr' | 'protocol'>,
  durationSec: number,
  formatBytes: (bytes: number) => string,
  labels: { unknown: string; unknownHls: string }
): string {
  const exactBytes = f.filesize || f.filesize_approx
  if (typeof exactBytes === 'number' && Number.isFinite(exactBytes) && exactBytes > 0) {
    return formatBytes(exactBytes)
  }

  if (isM3u8FormatProtocol(f.protocol)) {
    return labels.unknownHls
  }

  if (typeof f.tbr === 'number' && f.tbr > 0 && durationSec > 0) {
    return `~${formatBytes((f.tbr * 1000 * durationSec) / 8)}`
  }

  return labels.unknown
}

/**
 * Sort formats by resolution descending, preferring direct streams with known sizes
 * over `m3u8_native` playlists at the same resolution before falling back to bitrate.
 */
export function compareYtdlpFormats(a: YtdlpFormatLike, b: YtdlpFormatLike): number {
  const heightDiff = extractFormatHeight(b) - extractFormatHeight(a)
  if (heightDiff !== 0) return heightDiff

  const aIsM3u8 = isM3u8FormatProtocol(a.protocol)
  const bIsM3u8 = isM3u8FormatProtocol(b.protocol)
  if (aIsM3u8 !== bIsM3u8) {
    return aIsM3u8 ? 1 : -1
  }

  const aHasExact = Boolean((a.filesize || a.filesize_approx || 0) > 0)
  const bHasExact = Boolean((b.filesize || b.filesize_approx || 0) > 0)
  if (aHasExact !== bHasExact) {
    return aHasExact ? -1 : 1
  }

  return (b.tbr || b.abr || 0) - (a.tbr || a.abr || 0)
}
