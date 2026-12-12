import test from 'node:test'
import assert from 'node:assert/strict'

const {
  computeMappedProgress,
  createProgressTracker,
  parseEtaToSeconds,
  parseProgressLogChunk,
  pickMaxActiveEta
} = await import('../src/shared/download-progress.ts')

const {
  compareYtdlpFormats,
  extractFormatHeight,
  formatYtdlpSizeLabel,
  isM3u8FormatProtocol
} = await import('../src/main/modules/ytdlp-format-utils.ts')

test('yt-dlp fragmented stream transient 100% does not lock 85% or switch streamIndex', () => {
  const tracker = createProgressTracker()

  // Step 1: Video Destination
  let parsed = parseProgressLogChunk('[download] Destination: video.f614.mp4', tracker)
  let pct = computeMappedProgress({
    tracker,
    isHls: false,
    isAudioOnly: false,
    isSubtitleOnly: false,
    parsedRawPct: parsed.parsedRawPct,
    payloadPercent: 0
  })
  assert.equal(tracker.streamIndex, 0)
  assert.equal(pct, 0)

  // Step 2: Transient 100.0% at frag 0/828
  parsed = parseProgressLogChunk(
    '[download] 100.0% of ~ 1.25MiB at  500.00KiB/s ETA 00:00 (frag 0/828)',
    tracker
  )
  pct = computeMappedProgress({
    tracker,
    isHls: false,
    isAudioOnly: false,
    isSubtitleOnly: false,
    parsedRawPct: parsed.parsedRawPct,
    payloadPercent: 100
  })
  assert.equal(tracker.streamIndex, 0)
  assert.equal(pct, 0)

  // Step 3: Fragment 15/828 (~1.8%)
  parsed = parseProgressLogChunk(
    '[download]   1.8% of ~ 731.60MiB at  733.30KiB/s ETA 16:30 (frag 15/828)',
    tracker
  )
  pct = computeMappedProgress({
    tracker,
    isHls: false,
    isAudioOnly: false,
    isSubtitleOnly: false,
    parsedRawPct: parsed.parsedRawPct,
    payloadPercent: 1.8
  })
  assert.equal(tracker.streamIndex, 0)
  assert.ok(Math.abs(pct - 1.8 * 0.85) < 0.01, `Expected ~1.53%, got ${pct}`)
  assert.equal(parsed.isEstimatedTotal, true)
  assert.equal(parsed.parsedTotal, '731.60MiB')

  // Step 4: Fragment 134/828 (16.1%) with refined lower estimate (~611.28MB)
  parsed = parseProgressLogChunk(
    '[download]  16.1% of ~ 611.28MB at  715.53KB/s ETA 11:02 (frag 134/828)',
    tracker
  )
  pct = computeMappedProgress({
    tracker,
    isHls: false,
    isAudioOnly: false,
    isSubtitleOnly: false,
    parsedRawPct: parsed.parsedRawPct,
    payloadPercent: 16.1
  })
  assert.equal(tracker.streamIndex, 0)
  assert.ok(Math.abs(pct - 16.1 * 0.85) < 0.01, `Expected ~13.685%, got ${pct}`)
  assert.equal(parsed.isEstimatedTotal, true)
  assert.equal(parsed.parsedTotal, '611.28MB')
})

test('subtitle 100% followed by media Destination does not leak stale 100% into video progress', () => {
  const tracker = createProgressTracker()

  let parsed = parseProgressLogChunk('Writing video subtitles to: demo.zh-Hans.vtt', tracker)
  let pct = computeMappedProgress({
    tracker,
    isHls: false,
    isAudioOnly: false,
    isSubtitleOnly: false,
    parsedRawPct: parsed.parsedRawPct,
    payloadPercent: 100
  })
  assert.equal(tracker.isSubtitlePhase, true)
  assert.equal(pct, 0)

  // Non-progress Destination line carrying stale payloadPercent = 100 from main cache
  parsed = parseProgressLogChunk('[download] Destination: demo.f137.mp4', tracker)
  pct = computeMappedProgress({
    tracker,
    isHls: false,
    isAudioOnly: false,
    isSubtitleOnly: false,
    parsedRawPct: parsed.parsedRawPct,
    payloadPercent: 100
  })
  assert.equal(tracker.isSubtitlePhase, false)
  assert.equal(tracker.streamIndex, 0)
  assert.equal(pct, 0)
})

test('dual-stream video + audio maps 0..85% -> 85..98% -> 99% on real Destination transition', () => {
  const tracker = createProgressTracker()

  parseProgressLogChunk('[download] Destination: video.f137.mp4', tracker)
  let parsed = parseProgressLogChunk('[download]  50.0% of 1.19GiB at  2.50MiB/s ETA 03:20', tracker)
  assert.equal(parsed.isEstimatedTotal, false)
  let pct = computeMappedProgress({
    tracker,
    isHls: false,
    isAudioOnly: false,
    isSubtitleOnly: false,
    parsedRawPct: parsed.parsedRawPct
  })
  assert.equal(pct, 42.5)

  parsed = parseProgressLogChunk('[download] 100.0% of 1.19GiB at  2.50MiB/s ETA 00:00', tracker)
  pct = computeMappedProgress({
    tracker,
    isHls: false,
    isAudioOnly: false,
    isSubtitleOnly: false,
    parsedRawPct: parsed.parsedRawPct
  })
  assert.equal(pct, 85)

  // Audio stream begins
  parseProgressLogChunk('[download] Destination: audio.f140.m4a', tracker)
  assert.equal(tracker.streamIndex, 1)
  parsed = parseProgressLogChunk('[download]  50.0% of 60.00MiB at  1.00MiB/s ETA 00:30', tracker)
  pct = computeMappedProgress({
    tracker,
    isHls: false,
    isAudioOnly: false,
    isSubtitleOnly: false,
    parsedRawPct: parsed.parsedRawPct
  })
  assert.equal(pct, 91.5)

  // Merger
  parsed = parseProgressLogChunk('[Merger] Merging formats into "final.mp4"', tracker)
  pct = computeMappedProgress({
    tracker,
    isHls: false,
    isAudioOnly: false,
    isSubtitleOnly: false,
    parsedRawPct: parsed.parsedRawPct
  })
  assert.equal(pct, 99)
})

test('pickMaxActiveEta picks longest remaining ETA across downloading tasks', () => {
  assert.equal(parseEtaToSeconds('07:17'), 437)
  assert.equal(parseEtaToSeconds('1:02:05'), 3725)
  assert.equal(
    pickMaxActiveEta([
      { status: 'downloading', eta: '07:17' },
      { status: 'downloading', eta: '12:05' },
      { status: 'queued', eta: '59:59' }
    ]),
    '12:05'
  )
  assert.equal(
    pickMaxActiveEta([
      { status: 'downloading', eta: '45:00' },
      { status: 'downloading', eta: '1:02:00' }
    ]),
    '1:02:00'
  )
  assert.equal(pickMaxActiveEta([{ status: 'downloading' }]), '--:--:--')
})

test('ytdlp-format-utils ranks direct HTTPS formats ahead of m3u8_native at same resolution and avoids peak-bitrate size bloat', () => {
  const durationSec = 4176
  const formatBytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`
  const labels = { unknown: 'Unknown', unknownHls: 'Unknown (HLS)' }

  const formats = [
    { format_id: '614', protocol: 'm3u8_native', resolution: '1920x1080', tbr: 7657.665 },
    { format_id: '616', protocol: 'm3u8_native', resolution: '1920x1080', tbr: 6917.637 },
    { format_id: '270', protocol: 'm3u8_native', resolution: '1920x1080', tbr: 5473.398 },
    {
      format_id: '137',
      protocol: 'https',
      resolution: '1920x1080',
      tbr: 2394.096,
      filesize: 1249789948
    },
    {
      format_id: '248',
      protocol: 'https',
      resolution: '1920x1080',
      tbr: 1395.447,
      filesize: 728465508
    },
    {
      format_id: '313',
      protocol: 'https',
      resolution: '3840x2160',
      tbr: 12000,
      filesize: 6000000000
    }
  ]

  assert.equal(isM3u8FormatProtocol('m3u8_native'), true)
  assert.equal(isM3u8FormatProtocol('https'), false)
  assert.equal(extractFormatHeight({ resolution: '1920x1080' }), 1080)

  const sortedIds = [...formats].sort(compareYtdlpFormats).map((f) => f.format_id)
  assert.deepEqual(sortedIds, ['313', '137', '248', '614', '616', '270'])

  assert.equal(formatYtdlpSizeLabel(formats[0], durationSec, formatBytes, labels), 'Unknown (HLS)')
  assert.equal(formatYtdlpSizeLabel(formats[3], durationSec, formatBytes, labels), '1191.9 MB')
})
