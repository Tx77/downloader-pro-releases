export interface ProgressTrackerState {
  streamIndex: number
  mediaDestinationCount: number
  lastRawPct: number
  lastMappedPct: number
  isSubtitlePhase: boolean
  isMerging: boolean
}

export interface ParsedProgressChunk {
  parsedRawPct: number | null
  parsedTotal: string | null
  isEstimatedTotal: boolean
  parsedSpeedRaw: string | null
  parsedEta: string | null
}

export function createProgressTracker(): ProgressTrackerState {
  return {
    streamIndex: 0,
    mediaDestinationCount: 0,
    lastRawPct: 0,
    lastMappedPct: 0,
    isSubtitlePhase: false,
    isMerging: false
  }
}

/**
 * Parse a yt-dlp/HLS progress log chunk and update stream-phase state without
 * falling back to unstable heuristics.
 */
export function parseProgressLogChunk(
  log: string | undefined,
  tracker: ProgressTrackerState
): ParsedProgressChunk {
  let parsedRawPct: number | null = null
  let parsedTotal: string | null = null
  let isEstimatedTotal = false
  let parsedSpeedRaw: string | null = null
  let parsedEta: string | null = null

  if (!log) {
    return { parsedRawPct, parsedTotal, isEstimatedTotal, parsedSpeedRaw, parsedEta }
  }

  const lines = String(log).split(/[\r\n]+/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue

    if (
      /Writing video (?:subtitles|automatic captions) to:/i.test(line) ||
      /\[download\]\s+Destination:.*\.(srt|vtt|ass|ttml)$/i.test(line)
    ) {
      tracker.isSubtitlePhase = true
      continue
    }

    if (/\[download\]\s+Destination:.*\.(mp4|webm|mkv|m4a|mp3|opus|flv|ts)$/i.test(line)) {
      tracker.isSubtitlePhase = false
      tracker.mediaDestinationCount += 1
      tracker.streamIndex = tracker.mediaDestinationCount >= 2 ? 1 : 0
      tracker.lastRawPct = 0
      parsedRawPct = null
      continue
    }

    if (/\[download\]\s+.+\.(mp4|webm|mkv|m4a|mp3|opus|flv|ts)\s+has already been downloaded/i.test(line)) {
      tracker.isSubtitlePhase = false
      if (tracker.mediaDestinationCount === 0) {
        tracker.mediaDestinationCount = 1
      }
      parsedRawPct = 100
      continue
    }

    if (/\[(?:ffmpeg|Merger)\]/i.test(line) || /Merging formats into/i.test(line)) {
      tracker.isMerging = true
      continue
    }

    const pctMatch = line.match(/\[download\]\s+(\d{1,3}(?:\.\d+)?)%/)
    if (pctMatch) {
      const pct = parseFloat(pctMatch[1])
      if (!isNaN(pct)) {
        const clampedPct = Math.min(100, Math.max(0, pct))
        const fragMatch = line.match(/\(frag\s+(\d+)\/(\d+)\)/i)
        if (fragMatch) {
          const fragCurrent = Number(fragMatch[1])
          const fragTotal = Number(fragMatch[2])
          if (fragTotal > 1 && fragCurrent < fragTotal) {
            const fragPct = (fragCurrent / fragTotal) * 100
            if (fragCurrent === 0 && clampedPct >= 50) {
              parsedRawPct = 0
            } else if (clampedPct >= 99 || Math.abs(clampedPct - fragPct) > 25) {
              parsedRawPct = fragPct
            } else {
              parsedRawPct = clampedPct
            }
          } else {
            parsedRawPct = clampedPct
          }
        } else {
          parsedRawPct = clampedPct
        }
      }
    }

    const sizeMatch = line.match(/\bof\s+(~)?\s*([\d.]+\s*[KMGTP]?i?B)\b/i)
    if (sizeMatch?.[2]) {
      parsedTotal = sizeMatch[2].replace(/\s+/g, '')
      isEstimatedTotal = Boolean(sizeMatch[1])
    }

    const spdMatch = line.match(/\bat\s+([\d.]+)\s*([KMGT])?i?B\/s/i)
    if (spdMatch) {
      parsedSpeedRaw = spdMatch[0]
    }

    const etaMatch = line.match(/\bETA\s+(\d{1,2}:\d{2}(?::\d{2})?)/i)
    if (etaMatch?.[1]) {
      parsedEta = etaMatch[1]
    }
  }

  return { parsedRawPct, parsedTotal, isEstimatedTotal, parsedSpeedRaw, parsedEta }
}

/**
 * Map parsed percentage onto the 0..99.5% progress range (dual-stream yt-dlp uses 0..85% video + 85..98% audio).
 */
export function computeMappedProgress(params: {
  tracker: ProgressTrackerState
  isHls: boolean
  isAudioOnly: boolean
  isSubtitleOnly: boolean
  parsedRawPct: number | null
  payloadPercent?: number
}): number {
  const { tracker, isHls, isAudioOnly, isSubtitleOnly, parsedRawPct, payloadPercent } = params
  const isDualStreamVideo = !isAudioOnly && !isHls && !isSubtitleOnly

  let nextPercent = tracker.lastMappedPct
  if (tracker.isMerging) {
    nextPercent = Math.max(tracker.lastMappedPct, 99)
  } else if (tracker.isSubtitlePhase && !isSubtitleOnly) {
    nextPercent = tracker.lastMappedPct
  } else {
    const effectiveRaw = isHls ? (parsedRawPct !== null ? parsedRawPct : payloadPercent) : parsedRawPct
    if (typeof effectiveRaw === 'number' && !isNaN(effectiveRaw)) {
      tracker.lastRawPct = effectiveRaw
      const mapped = isDualStreamVideo
        ? tracker.streamIndex === 0
          ? effectiveRaw * 0.85
          : 85 + effectiveRaw * 0.13
        : Math.min(99.5, effectiveRaw)

      nextPercent = Math.max(tracker.lastMappedPct, Math.min(99.5, mapped))
    }
  }

  tracker.lastMappedPct = nextPercent
  return nextPercent
}

export function parseEtaToSeconds(eta?: string): number | null {
  const raw = String(eta || '').trim()
  if (!raw) return null
  const parts = raw.split(':').map((p) => Number(p))
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1]
  }
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2]
  }
  return null
}

/**
 * Return the longest remaining ETA among actively downloading tasks.
 */
export function pickMaxActiveEta(tasks: Array<{ status: string; eta?: string }>): string {
  let maxSec = -1
  let maxEta = '--:--:--'
  for (const t of tasks) {
    if (t.status !== 'downloading' || !t.eta) continue
    const sec = parseEtaToSeconds(t.eta)
    if (sec !== null && sec > maxSec) {
      maxSec = sec
      maxEta = t.eta
    }
  }
  return maxEta
}
