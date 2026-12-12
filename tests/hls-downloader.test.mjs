import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createCipheriv, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import * as os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-zA-Z0-9]+$/.test(specifier) &&
      context.parentURL?.startsWith('file:')
    ) {
      const parentDir = dirname(fileURLToPath(context.parentURL))
      const tsCandidate = resolve(parentDir, `${specifier}.ts`)
      if (existsSync(tsCandidate)) {
        return nextResolve(pathToFileURL(tsCandidate).href, context)
      }
    }
    return nextResolve(specifier, context)
  }
})

const {
  computeHlsCacheKey,
  deriveAes128Iv,
  parseM3u8,
  parseM3u8Attributes,
  sanitizeHlsFileName,
  stripUrlQuery
} = await import('../src/main/modules/hls-playlist.ts')

const {
  HLS_CACHE_DIR_NAME,
  cleanupHlsCacheEntries,
  downloadHlsConcurrent,
  formatSegmentFilename
} = await import('../src/main/modules/hls-downloader.ts')

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(join(os.tmpdir(), 'dlpro-hls-test-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function withMockServer(handler, fn) {
  const server = createServer(handler)
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const addr = server.address()
  const baseUrl = `http://127.0.0.1:${addr.port}`
  try {
    return await fn(baseUrl)
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose))
  }
}

function aes128CbcEncrypt(plaintext, key, iv) {
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

/**
 * Concat-based mock merge runner that reads local.m3u8 from params.cwd,
 * verifies no #EXT-X-KEY remains, and writes concatenated segment bytes to outPath.
 */
function createConcatMergeRunner(onInspect) {
  return async (params) => {
    const localM3u8 = await fs.readFile(join(params.cwd, 'local.m3u8'), 'utf8')
    const outPath = params.args[params.args.length - 1]
    onInspect?.({ localM3u8, args: params.args, cwd: params.cwd, outPath })

    const lines = localM3u8
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)

    const chunks = []
    const mapLine = lines.find((l) => l.startsWith('#EXT-X-MAP:'))
    if (mapLine) {
      const m = mapLine.match(/URI="([^"]+)"/)
      if (m) chunks.push(await fs.readFile(join(params.cwd, m[1])))
    }
    for (const line of lines) {
      if (line.startsWith('#')) continue
      chunks.push(await fs.readFile(join(params.cwd, line)))
    }
    await fs.writeFile(outPath, Buffer.concat(chunks))
    return { code: 0, stderr: '' }
  }
}

test('parseM3u8 selects highest BANDWIDTH variant from master playlist and resolves relative URLs', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.42e01e,mp4a.40.2"',
    'low/index.m3u8?token=1',
    '#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
    '/hls/1080p/main.m3u8?token=2',
    '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1280x720',
    'mid/index.m3u8'
  ].join('\n')

  const parsed = parseM3u8(master, 'https://cdn.example.com/videos/123/master.m3u8')
  assert.equal(parsed.kind, 'master')
  assert.equal(parsed.variants.length, 3)
  assert.equal(parsed.bestVariant?.bandwidth, 4200000)
  assert.equal(parsed.bestVariant?.url, 'https://cdn.example.com/hls/1080p/main.m3u8?token=2')
  assert.equal(parsed.bestVariant?.codecs, 'avc1.640028,mp4a.40.2')
  assert.equal(parsed.hasExternalAudioForBest, false)
})

test('parseM3u8 parses media playlist with AES-128 key rotation, default IV, explicit IV, NONE, and MAP', () => {
  const media = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:100',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/k1.key"',
    '#EXTINF:4.5,',
    'seg100.m4s',
    '#EXTINF:5.0,',
    'seg101.m4s',
    '#EXT-X-KEY:METHOD=AES-128,URI="/keys/k2.key",IV=0x0000000000000000000000000000002a',
    '#EXTINF:3.25,',
    'seg102.m4s',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:2.25,',
    'seg103.m4s',
    '#EXT-X-ENDLIST'
  ].join('\n')

  const parsed = parseM3u8(media, 'https://media.example.com/v1/stream.m3u8?auth=abc')
  assert.equal(parsed.kind, 'media')
  assert.equal(parsed.supported, true)
  assert.equal(parsed.mediaSequence, 100)
  assert.equal(parsed.segmentExt, 'm4s')
  assert.equal(parsed.initSegmentUrl, 'https://media.example.com/v1/init.mp4')
  assert.equal(parsed.totalDurationSec, 15)
  assert.equal(parsed.segments.length, 4)

  assert.equal(parsed.segments[0].key?.uri, 'https://media.example.com/v1/keys/k1.key')
  assert.deepEqual(parsed.segments[0].key?.iv, deriveAes128Iv(100))
  assert.deepEqual(parsed.segments[1].key?.iv, deriveAes128Iv(101))

  assert.equal(parsed.segments[2].key?.uri, 'https://media.example.com/keys/k2.key')
  assert.equal(parsed.segments[2].key?.iv.toString('hex'), '0000000000000000000000000000002a')

  assert.equal(parsed.segments[3].key, null)

  const attrs = parseM3u8Attributes('BANDWIDTH=100,CODECS="avc1.640028,mp4a.40.2",URI="a.m3u8"')
  assert.equal(attrs.CODECS, 'avc1.640028,mp4a.40.2')
  assert.equal(attrs.URI, 'a.m3u8')
})

test('parseM3u8 flags unsupported playlists for ffmpeg fallback', () => {
  const live = ['#EXTM3U', '#EXT-X-MEDIA-SEQUENCE:1', '#EXTINF:4,', 'seg1.ts'].join('\n')
  const liveParsed = parseM3u8(live, 'https://example.com/live.m3u8')
  assert.equal(liveParsed.kind, 'media')
  assert.equal(liveParsed.supported, false)
  assert.equal(liveParsed.reason, 'live_stream')

  const sampleAes = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key.bin"',
    '#EXTINF:4,',
    'seg1.ts',
    '#EXT-X-ENDLIST'
  ].join('\n')
  const sampleParsed = parseM3u8(sampleAes, 'https://example.com/enc.m3u8')
  assert.equal(sampleParsed.supported, false)
  assert.equal(sampleParsed.reason, 'unsupported_encryption')

  const byteRange = [
    '#EXTM3U',
    '#EXTINF:4,',
    '#EXT-X-BYTERANGE:1024@0',
    'all.ts',
    '#EXT-X-ENDLIST'
  ].join('\n')
  const brParsed = parseM3u8(byteRange, 'https://example.com/br.m3u8')
  assert.equal(brParsed.supported, false)
  assert.equal(brParsed.reason, 'byterange_not_supported')

  const empty = ['#EXTM3U', '#EXT-X-ENDLIST'].join('\n')
  assert.equal(parseM3u8(empty, 'https://example.com/empty.m3u8').reason, 'no_segments')
  assert.equal(parseM3u8('not a playlist', 'https://example.com/x.m3u8').reason, 'not_m3u8')
})

test('computeHlsCacheKey ignores signed query parameters for resume across re-sniffing', () => {
  const urlA = 'https://cdn.example.com/vod/42/index.m3u8?auth_key=1111-0-0-aaa'
  const urlB = 'https://cdn.example.com/vod/42/index.m3u8?auth_key=2222-0-0-bbb&expires=999'
  assert.equal(stripUrlQuery(urlA), 'https://cdn.example.com/vod/42/index.m3u8')
  assert.equal(
    computeHlsCacheKey('Episode 01: Intro?', 'mp4', urlA),
    computeHlsCacheKey('Episode 01: Intro?', 'mp4', urlB)
  )
  assert.notEqual(
    computeHlsCacheKey('Episode 01', 'mp4', urlA),
    computeHlsCacheKey('Episode 02', 'mp4', urlA)
  )
  assert.equal(sanitizeHlsFileName('a<b>c:d/e'), 'a_b_c_d_e')
})

test('downloadHlsConcurrent pulls master->media concurrently, passes headers, and cleans cache', async () => {
  await withTempDir(async (savePath) => {
    const segCount = 12
    const segments = Array.from({ length: segCount }, (_, i) =>
      Buffer.from(`SEG-${String(i).padStart(2, '0')}-${'X'.repeat(64)}`)
    )

    let inFlight = 0
    let maxInFlight = 0
    const seenHeaders = []

    await withMockServer(async (req, res) => {
      if (req.url?.startsWith('/master.m3u8')) {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
        res.end(
          [
            '#EXTM3U',
            '#EXT-X-STREAM-INF:BANDWIDTH=500000',
            '/low/media.m3u8',
            '#EXT-X-STREAM-INF:BANDWIDTH=2500000',
            '/high/media.m3u8?sig=v1'
          ].join('\n')
        )
        return
      }
      if (req.url?.startsWith('/high/media.m3u8')) {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
        const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:4']
        for (let i = 0; i < segCount; i++) {
          lines.push('#EXTINF:2.0,', `/high/seg_${i}.ts`)
        }
        lines.push('#EXT-X-ENDLIST')
        res.end(lines.join('\n'))
        return
      }
      const match = req.url?.match(/^\/high\/seg_(\d+)\.ts$/)
      if (match) {
        seenHeaders.push({
          referer: req.headers.referer,
          origin: req.headers.origin,
          ua: req.headers['user-agent'],
          cookie: req.headers.cookie
        })
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((r) => setTimeout(r, 35))
        inFlight--
        const payload = segments[Number(match[1])]
        res.writeHead(200, {
          'Content-Type': 'video/mp2t',
          'Content-Length': String(payload.length)
        })
        res.end(payload)
        return
      }
      res.writeHead(404)
      res.end('not found')
    }, async (baseUrl) => {
      let inspectedLocalM3u8 = ''
      const events = { progress: [], files: [], completes: [], errors: [] }

      const result = await downloadHlsConcurrent(
        {
          id: 'task-concurrent',
          m3u8Url: `${baseUrl}/master.m3u8?auth=1`,
          referer: `${baseUrl}/watch/1`,
          savePath,
          title: 'Concurrent Test',
          userAgent: 'TestAgent/1.0',
          cookie: 'sid=abc',
          concurrency: 8
        },
        {
          onProgress: (p) => events.progress.push(p),
          onFile: (f) => events.files.push(f),
          onComplete: (c) => events.completes.push(c),
          onError: (e) => events.errors.push(e)
        },
        {
          ffmpegPath: 'ffmpeg',
          mergeRunner: createConcatMergeRunner(({ localM3u8 }) => {
            inspectedLocalM3u8 = localM3u8
          })
        }
      )

      assert.equal(result.status, 'completed')
      assert.equal(result.downloadedSegments, segCount)
      assert.equal(result.resumedSegments, 0)
      assert.ok(maxInFlight >= 4, `Expected concurrent downloads >= 4, got ${maxInFlight}`)
      assert.equal(events.errors.length, 0)
      assert.deepEqual(events.completes, [{ id: 'task-concurrent', code: 0 }])
      assert.equal(events.files.length, 1)
      assert.equal(seenHeaders[0].referer, `${baseUrl}/watch/1`)
      assert.equal(seenHeaders[0].origin, baseUrl)
      assert.equal(seenHeaders[0].ua, 'TestAgent/1.0')
      assert.equal(seenHeaders[0].cookie, 'sid=abc')
      assert.equal(inspectedLocalM3u8.includes('#EXT-X-KEY'), false)
      assert.ok(inspectedLocalM3u8.includes('seg_000000.ts'))
      assert.ok(inspectedLocalM3u8.includes('#EXT-X-ENDLIST'))

      const merged = await fs.readFile(result.outPath)
      assert.deepEqual(merged, Buffer.concat(segments))
      assert.equal(existsSync(result.cacheDir), false)
    })
  })
})

test('downloadHlsConcurrent decrypts AES-128 segments with key cache, rotation, and NONE', async () => {
  await withTempDir(async (savePath) => {
    const key1 = randomBytes(16)
    const key2 = randomBytes(16)
    const explicitIvHex = '0x00112233445566778899aabbccddeeff'
    const explicitIvBuf = Buffer.from('00112233445566778899aabbccddeeff', 'hex')

    const plainSegments = [
      Buffer.from('plain-segment-00-with-default-iv-seq-500'),
      Buffer.from('plain-segment-01-with-default-iv-seq-501'),
      Buffer.from('plain-segment-02-with-rotated-key-and-explicit-iv'),
      Buffer.from('plain-segment-03-unencrypted-after-method-none')
    ]

    const encSegments = [
      aes128CbcEncrypt(plainSegments[0], key1, deriveAes128Iv(500)),
      aes128CbcEncrypt(plainSegments[1], key1, deriveAes128Iv(501)),
      aes128CbcEncrypt(plainSegments[2], key2, explicitIvBuf),
      plainSegments[3]
    ]

    let k1Hits = 0
    let k2Hits = 0

    await withMockServer((req, res) => {
      if (req.url === '/enc.m3u8') {
        res.writeHead(200)
        res.end(
          [
            '#EXTM3U',
            '#EXT-X-MEDIA-SEQUENCE:500',
            '#EXT-X-KEY:METHOD=AES-128,URI="/k1.key"',
            '#EXTINF:3.0,',
            '/seg0.ts',
            '#EXTINF:3.0,',
            '/seg1.ts',
            `#EXT-X-KEY:METHOD=AES-128,URI="/k2.key",IV=${explicitIvHex}`,
            '#EXTINF:3.0,',
            '/seg2.ts',
            '#EXT-X-KEY:METHOD=NONE',
            '#EXTINF:3.0,',
            '/seg3.ts',
            '#EXT-X-ENDLIST'
          ].join('\n')
        )
        return
      }
      if (req.url === '/k1.key') {
        k1Hits++
        res.writeHead(200)
        res.end(key1)
        return
      }
      if (req.url === '/k2.key') {
        k2Hits++
        res.writeHead(200)
        res.end(key2)
        return
      }
      const m = req.url?.match(/^\/seg(\d)\.ts$/)
      if (m) {
        const body = encSegments[Number(m[1])]
        res.writeHead(200, { 'Content-Length': String(body.length) })
        res.end(body)
        return
      }
      res.writeHead(404)
      res.end()
    }, async (baseUrl) => {
      const result = await downloadHlsConcurrent(
        {
          id: 'task-aes',
          m3u8Url: `${baseUrl}/enc.m3u8`,
          referer: `${baseUrl}/page`,
          savePath,
          title: 'AES Video',
          concurrency: 4
        },
        {},
        {
          ffmpegPath: 'ffmpeg',
          mergeRunner: createConcatMergeRunner()
        }
      )

      assert.equal(result.status, 'completed')
      assert.equal(k1Hits, 1, 'Shared Promise key cache must fetch k1.key only once')
      assert.equal(k2Hits, 1, 'Shared Promise key cache must fetch k2.key only once')
      const merged = await fs.readFile(result.outPath)
      assert.deepEqual(merged, Buffer.concat(plainSegments))
    })
  })
})

test('downloadHlsConcurrent resumes after mid-download abort and rotated URL signature without re-fetching cached segments', async () => {
  await withTempDir(async (savePath) => {
    const segCount = 6
    const segments = Array.from({ length: segCount }, (_, i) =>
      Buffer.from(`RESUME-SEG-${i}-${'Z'.repeat(128)}`)
    )

    let phase = 1
    const fetchedPhase1 = []
    const fetchedPhase2 = []
    const ac1 = new AbortController()

    await withMockServer(async (req, res) => {
      const urlObj = new URL(req.url, 'http://127.0.0.1')
      if (urlObj.pathname === '/vod/index.m3u8') {
        const sig = urlObj.searchParams.get('auth_key') || 'v1'
        res.writeHead(200)
        const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:3']
        for (let i = 0; i < segCount; i++) {
          lines.push('#EXTINF:2.0,', `/vod/seg_${i}.ts?sig=${sig}`)
        }
        lines.push('#EXT-X-ENDLIST')
        res.end(lines.join('\n'))
        return
      }
      const m = urlObj.pathname.match(/^\/vod\/seg_(\d+)\.ts$/)
      if (m) {
        const idx = Number(m[1])
        if (phase === 1) {
          fetchedPhase1.push(idx)
          if (idx >= 2) {
            await new Promise((r) => setTimeout(r, 80))
          }
          if (!res.destroyed) {
            const payload = segments[idx]
            res.writeHead(200, { 'Content-Length': String(payload.length) })
            res.end(payload)
          }
          if (idx === 1) {
            setTimeout(() => ac1.abort(), 15)
          }
          return
        }

        fetchedPhase2.push(idx)
        const payload = segments[idx]
        res.writeHead(200, { 'Content-Length': String(payload.length) })
        res.end(payload)
        return
      }
      res.writeHead(404)
      res.end()
    }, async (baseUrl) => {
      const canceledEvents = []
      const firstRun = await downloadHlsConcurrent(
        {
          id: 'task-resume',
          m3u8Url: `${baseUrl}/vod/index.m3u8?auth_key=expired_v1`,
          referer: `${baseUrl}/watch`,
          savePath,
          title: 'Resume Movie',
          concurrency: 2
        },
        {
          onCanceled: (ev) => canceledEvents.push(ev)
        },
        {
          ffmpegPath: 'ffmpeg',
          signal: ac1.signal,
          mergeRunner: createConcatMergeRunner()
        }
      )

      assert.equal(firstRun.status, 'canceled')
      assert.equal(canceledEvents.length, 1)
      assert.ok(firstRun.cacheDir && existsSync(firstRun.cacheDir))

      const cacheEntries = await fs.readdir(firstRun.cacheDir)
      assert.equal(cacheEntries.some((f) => f.endsWith('.tmp')), false, 'Cancel must clean *.tmp files')
      assert.ok(cacheEntries.includes('meta.json'))

      const cachedSegIndices = cacheEntries
        .map((f) => f.match(/^seg_(\d+)\.ts$/)?.[1])
        .filter((v) => v !== undefined)
        .map((v) => Number(v))
      assert.ok(cachedSegIndices.length >= 1 && cachedSegIndices.length < segCount)

      phase = 2
      const progressPhase2 = []
      const secondRun = await downloadHlsConcurrent(
        {
          id: 'task-resume',
          m3u8Url: `${baseUrl}/vod/index.m3u8?auth_key=fresh_v2`,
          referer: `${baseUrl}/watch`,
          savePath,
          title: 'Resume Movie',
          concurrency: 3
        },
        {
          onProgress: (p) => progressPhase2.push(p)
        },
        {
          ffmpegPath: 'ffmpeg',
          mergeRunner: createConcatMergeRunner()
        }
      )

      assert.equal(secondRun.status, 'completed')
      assert.equal(secondRun.resumedSegments, cachedSegIndices.length)
      assert.equal(secondRun.downloadedSegments, segCount - cachedSegIndices.length)
      for (const cachedIdx of cachedSegIndices) {
        assert.equal(
          fetchedPhase2.includes(cachedIdx),
          false,
          `Cached segment ${cachedIdx} must not be requested again`
        )
      }
      assert.ok(progressPhase2.length > 0)
      assert.equal(progressPhase2[0].speedMb, 0, 'Initial resumed scan must report 0 speedMb')

      const merged = await fs.readFile(secondRun.outPath)
      assert.deepEqual(merged, Buffer.concat(segments))
    })
  })
})

test('downloadHlsConcurrent preserves .hls-cache and reports explicit guidance on HTTP 403', async () => {
  await withTempDir(async (savePath) => {
    const seg0 = Buffer.from('valid-segment-0')

    await withMockServer((req, res) => {
      if (req.url === '/expiring.m3u8') {
        res.writeHead(200)
        res.end('#EXTM3U\n#EXTINF:2.0,\n/s0.ts\n#EXTINF:2.0,\n/s1.ts\n#EXT-X-ENDLIST\n')
        return
      }
      if (req.url === '/s0.ts') {
        res.writeHead(200, { 'Content-Length': String(seg0.length) })
        res.end(seg0)
        return
      }
      if (req.url === '/s1.ts') {
        res.writeHead(403)
        res.end('Forbidden')
        return
      }
      res.writeHead(404)
      res.end()
    }, async (baseUrl) => {
      const errors = []
      const completes = []

      const res = await downloadHlsConcurrent(
        {
          id: 'task-403',
          m3u8Url: `${baseUrl}/expiring.m3u8`,
          referer: `${baseUrl}/watch`,
          savePath,
          title: 'Expired Stream',
          concurrency: 1,
          retryDelaysMs: [5, 5]
        },
        {
          onError: (e) => errors.push(e),
          onComplete: (c) => completes.push(c)
        },
        {
          ffmpegPath: 'ffmpeg',
          localize: (zh) => zh,
          mergeRunner: createConcatMergeRunner()
        }
      )

      assert.equal(res.status, 'error')
      assert.equal(res.httpStatus, 403)
      assert.equal(res.cachePreserved, true)
      assert.ok(res.cacheDir && existsSync(res.cacheDir))
      assert.equal(existsSync(join(res.cacheDir, formatSegmentFilename(0, 'ts'))), true)
      assert.match(res.error, /401\/403/)
      assert.match(res.error, /保留/)
      assert.equal(errors.length, 1)
      assert.equal(completes[0]?.code, 1)
    })
  })
})

test('downloadHlsConcurrent returns fallback:true for live streams and recovers from HTTP 429/503', async () => {
  await withTempDir(async (savePath) => {
    const seg0 = Buffer.from('throttled-seg-0')
    const seg1 = Buffer.from('throttled-seg-1')
    let seg0Attempts = 0
    let seg1Attempts = 0

    await withMockServer((req, res) => {
      if (req.url === '/live.m3u8') {
        res.writeHead(200)
        res.end('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:10\n#EXTINF:4.0,\n/s0.ts\n')
        return
      }
      if (req.url === '/throttle.m3u8') {
        res.writeHead(200)
        res.end('#EXTM3U\n#EXTINF:2.0,\n/t0.ts\n#EXTINF:2.0,\n/t1.ts\n#EXT-X-ENDLIST\n')
        return
      }
      if (req.url === '/t0.ts') {
        seg0Attempts++
        if (seg0Attempts === 1) {
          res.writeHead(429)
          res.end('Too Many Requests')
          return
        }
        res.writeHead(200, { 'Content-Length': String(seg0.length) })
        res.end(seg0)
        return
      }
      if (req.url === '/t1.ts') {
        seg1Attempts++
        if (seg1Attempts === 1) {
          res.writeHead(503)
          res.end('Service Unavailable')
          return
        }
        res.writeHead(200, { 'Content-Length': String(seg1.length) })
        res.end(seg1)
        return
      }
      res.writeHead(404)
      res.end()
    }, async (baseUrl) => {
      const liveEvents = []
      const liveRes = await downloadHlsConcurrent(
        {
          id: 'task-live',
          m3u8Url: `${baseUrl}/live.m3u8`,
          referer: `${baseUrl}/live`,
          savePath,
          title: 'Live Broadcast'
        },
        {
          onError: (e) => liveEvents.push(e),
          onComplete: (c) => liveEvents.push(c)
        },
        {
          ffmpegPath: 'ffmpeg'
        }
      )

      assert.equal(liveRes.status, 'fallback')
      assert.equal(liveRes.fallback, true)
      assert.equal(liveRes.reason, 'live_stream')
      assert.equal(liveEvents.length, 0, 'Fallback must not emit error/complete before ffmpeg runs')

      const okRes = await downloadHlsConcurrent(
        {
          id: 'task-429',
          m3u8Url: `${baseUrl}/throttle.m3u8`,
          referer: `${baseUrl}/watch`,
          savePath,
          title: 'Throttled Stream',
          retryDelaysMs: [5, 5]
        },
        {},
        {
          ffmpegPath: 'ffmpeg',
          mergeRunner: createConcatMergeRunner()
        }
      )
      assert.equal(okRes.status, 'completed')
      assert.equal(seg0Attempts, 2)
      assert.equal(seg1Attempts, 2)
      assert.deepEqual(await fs.readFile(okRes.outPath), Buffer.concat([seg0, seg1]))
    })
  })
})

test('cleanupHlsCacheEntries removes only matching task caches and ignores unrelated ones', async () => {
  await withTempDir(async (savePath) => {
    const cacheRoot = join(savePath, HLS_CACHE_DIR_NAME)
    const dirA = join(cacheRoot, 'aaaa1111bbbb2222')
    const dirB = join(cacheRoot, 'cccc3333dddd4444')
    await fs.mkdir(dirA, { recursive: true })
    await fs.mkdir(dirB, { recursive: true })

    await fs.writeFile(
      join(dirA, 'meta.json'),
      JSON.stringify({
        version: 1,
        cacheKey: 'aaaa1111bbbb2222',
        title: 'Target Video',
        safeTitle: 'Target Video',
        outExt: 'mp4',
        outPath: join(savePath, 'Target Video.mp4'),
        stablePlaylistPath: 'https://example.com/a.m3u8',
        segmentCount: 5,
        segmentExt: 'ts',
        hasInitMap: false,
        updatedAt: new Date().toISOString()
      })
    )
    await fs.writeFile(join(dirA, 'seg_000000.ts'), Buffer.from('abc'))

    await fs.writeFile(
      join(dirB, 'meta.json'),
      JSON.stringify({
        version: 1,
        cacheKey: 'cccc3333dddd4444',
        title: 'Keep Me Video',
        safeTitle: 'Keep Me Video',
        outExt: 'mp4',
        outPath: join(savePath, 'Keep Me Video.mp4'),
        stablePlaylistPath: 'https://example.com/b.m3u8',
        segmentCount: 5,
        segmentExt: 'ts',
        hasInitMap: false,
        updatedAt: new Date().toISOString()
      })
    )

    const removed = await cleanupHlsCacheEntries({
      searchDirs: [savePath],
      targetPaths: [join(savePath, 'Target Video.mp4')],
      titles: ['Target Video']
    })

    assert.equal(removed, 1)
    assert.equal(existsSync(dirA), false)
    assert.equal(existsSync(dirB), true)
  })
})

test('real local ffmpeg merges local.m3u8 into valid MP4 when ffmpeg binary is present', async (t) => {
  const candidates = [
    join(process.cwd(), 'resources', 'bin', process.platform === 'win32' ? 'win-x64' : 'darwin-arm64', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
    join(process.cwd(), 'resources', 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  ]
  const ffmpegPath = candidates.find((p) => existsSync(p))
  if (!ffmpegPath) {
    t.skip('No local ffmpeg binary bundled in resources/bin')
    return
  }

  await withTempDir(async (savePath) => {
    const genDir = join(savePath, '_gen')
    await fs.mkdir(genDir, { recursive: true })
    execFileSync(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=160x90:rate=15:duration=2',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-g',
        '15',
        '-force_key_frames',
        'expr:gte(t,n_forced*1)',
        '-pix_fmt',
        'yuv420p',
        '-f',
        'hls',
        '-hls_time',
        '1',
        '-hls_list_size',
        '0',
        '-hls_segment_filename',
        join(genDir, 'part_%03d.ts'),
        join(genDir, 'gen.m3u8')
      ],
      { windowsHide: true }
    )

    const part0 = await fs.readFile(join(genDir, 'part_000.ts'))
    const part1 = await fs.readFile(join(genDir, 'part_001.ts'))
    const key = randomBytes(16)
    const enc0 = aes128CbcEncrypt(part0, key, deriveAes128Iv(0))
    const enc1 = aes128CbcEncrypt(part1, key, deriveAes128Iv(1))

    await withMockServer((req, res) => {
      if (req.url === '/real.m3u8') {
        res.writeHead(200)
        res.end(
          [
            '#EXTM3U',
            '#EXT-X-VERSION:3',
            '#EXT-X-TARGETDURATION:2',
            '#EXT-X-KEY:METHOD=AES-128,URI="/key.bin"',
            '#EXTINF:1.0,',
            '/p0.ts',
            '#EXTINF:1.0,',
            '/p1.ts',
            '#EXT-X-ENDLIST'
          ].join('\n')
        )
        return
      }
      if (req.url === '/key.bin') {
        res.writeHead(200)
        res.end(key)
        return
      }
      if (req.url === '/p0.ts') {
        res.writeHead(200, { 'Content-Length': String(enc0.length) })
        res.end(enc0)
        return
      }
      if (req.url === '/p1.ts') {
        res.writeHead(200, { 'Content-Length': String(enc1.length) })
        res.end(enc1)
        return
      }
      res.writeHead(404)
      res.end()
    }, async (baseUrl) => {
      const result = await downloadHlsConcurrent(
        {
          id: 'task-real-ffmpeg',
          m3u8Url: `${baseUrl}/real.m3u8`,
          referer: `${baseUrl}/watch`,
          savePath,
          title: 'Real Merge Smoke'
        },
        {},
        {
          ffmpegPath
        }
      )

      assert.equal(result.status, 'completed')
      const outStat = await fs.stat(result.outPath)
      assert.ok(outStat.size > 500, `Expected valid MP4 output, got ${outStat.size} bytes`)
      assert.equal(existsSync(result.cacheDir), false)
    })
  })
})

test('downloadHlsConcurrent returns cache-preserving error (not fallback) when playlist URL returns 403', async () => {
  await withTempDir(async (savePath) => {
    await withMockServer((_req, res) => {
      res.writeHead(403)
      res.end('Forbidden')
    }, async (baseUrl) => {
      const m3u8Url = `${baseUrl}/expired/index.m3u8?auth_key=stale`
      const cacheKey = computeHlsCacheKey('Expired Playlist', 'mp4', m3u8Url)
      const cacheDir = join(savePath, HLS_CACHE_DIR_NAME, cacheKey)
      await fs.mkdir(cacheDir, { recursive: true })
      const cachedSeg = join(cacheDir, formatSegmentFilename(0, 'ts'))
      await fs.writeFile(cachedSeg, Buffer.from('cached-seg-0'))

      const errors = []
      const completes = []
      const res = await downloadHlsConcurrent(
        {
          id: 'task-playlist-403',
          m3u8Url,
          referer: `${baseUrl}/watch`,
          savePath,
          title: 'Expired Playlist'
        },
        {
          onError: (e) => errors.push(e),
          onComplete: (c) => completes.push(c)
        },
        {
          ffmpegPath: 'ffmpeg',
          localize: (zh) => zh
        }
      )

      assert.equal(res.status, 'error')
      assert.equal(res.httpStatus, 403)
      assert.equal(res.cachePreserved, true)
      assert.match(res.error, /401\/403/)
      assert.equal(existsSync(cachedSeg), true)
      assert.equal(errors.length, 1)
      assert.equal(completes[0]?.code, 1)
    })
  })
})
