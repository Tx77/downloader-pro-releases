import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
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
  FALLBACK_BROWSER_UA,
  buildBrowserUserAgent,
  buildFfmpegHeaders,
  detectChallengePage,
  extractConfigM3u8UrlsFromHtml,
  extractM3u8UrlsFromHtml,
  formatBytesPerSec,
  getRegistrableSiteKey,
  parseFfmpegSizeBytes,
  shouldShareCookieForStream,
  splitElectronFetchHeaders,
  stripElectronIpcErrorPrefix
} = await import('../src/main/modules/hls-sniffer-utils.ts')

test('buildBrowserUserAgent strips Electron and app tokens while keeping Chrome version', () => {
  const electronUa =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) downloader-pro/1.0.0 Chrome/142.0.7444.59 Electron/39.2.6 Safari/537.36'
  assert.equal(
    buildBrowserUserAgent(electronUa),
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.7444.59 Safari/537.36'
  )
  assert.equal(buildBrowserUserAgent(''), FALLBACK_BROWSER_UA)
  assert.equal(buildBrowserUserAgent('CustomAgent/1.0'), FALLBACK_BROWSER_UA)
})

test('extractM3u8UrlsFromHtml and extractConfigM3u8UrlsFromHtml parse DPlayer, JS vars, and media tags', () => {
  const html = `
    <div class="dplayer" data-config='{"video":{"url":"https:\\/\\/cdn.example.net\\/v1\\/main.m3u8?token=abc&amp;v=3","type":"hls"},"video_h265":{"url":"https:\\/\\/cdn.example.net\\/v1\\/main-h.m3u8?token=xyz"}}'></div>
    <script>var hlsUrl = 'https://media.example.org/stream/index.m3u8?auth=1';</script>
    <video><source src="https://edge.example.com/clip.m3u8"></video>
    <script>const decoy = "https://ads.example.net/pre.m3u8";</script>
  `

  const all = extractM3u8UrlsFromHtml(html)
  assert.deepEqual(all, [
    'https://cdn.example.net/v1/main.m3u8?token=abc&v=3',
    'https://cdn.example.net/v1/main-h.m3u8?token=xyz',
    'https://media.example.org/stream/index.m3u8?auth=1',
    'https://edge.example.com/clip.m3u8',
    'https://ads.example.net/pre.m3u8'
  ])

  const configOnly = extractConfigM3u8UrlsFromHtml(html)
  assert.deepEqual(configOnly, [
    'https://cdn.example.net/v1/main.m3u8?token=abc&v=3',
    'https://cdn.example.net/v1/main-h.m3u8?token=xyz',
    'https://media.example.org/stream/index.m3u8?auth=1',
    'https://edge.example.com/clip.m3u8'
  ])
})

test('detectChallengePage identifies Cloudflare challenge pages without false positives', () => {
  assert.equal(detectChallengePage({ title: 'Just a moment...', url: 'https://example.com/' }), true)
  assert.equal(
    detectChallengePage({
      title: 'Site',
      url: 'https://example.com/cdn-cgi/challenge-platform/h/b/orchestrate'
    }),
    true
  )
  assert.equal(
    detectChallengePage({
      title: 'Loading',
      url: 'https://example.com/video/1',
      htmlSnippet: '<script>window._cf_chl_opt = {};</script><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>'
    }),
    true
  )
  assert.equal(
    detectChallengePage({
      title: 'Sample Video Page',
      url: 'https://example.com/archives/123/',
      htmlSnippet: '<div class="dplayer"></div>'
    }),
    false
  )
})

test('shouldShareCookieForStream scopes cookies to registrable site only', () => {
  assert.equal(getRegistrableSiteKey('https://sub.example.com/watch/1'), 'example.com')
  assert.equal(getRegistrableSiteKey('https://cdn.example.co.uk/stream.m3u8'), 'example.co.uk')
  assert.equal(
    shouldShareCookieForStream('https://example.com/watch/1', 'https://cdn.example.com/hls/a.m3u8'),
    true
  )
  assert.equal(
    shouldShareCookieForStream('https://example.com/watch/1', 'https://thirdparty-cdn.net/hls/a.m3u8'),
    false
  )
})

test('buildFfmpegHeaders formats Referer, Origin, User-Agent, and optional Cookie with CRLF', () => {
  const headers = buildFfmpegHeaders({
    referer: 'https://example.com/videos/abc/',
    userAgent: 'TestBrowser/1.0',
    cookie: 'cf_clearance=token123'
  })
  assert.equal(
    headers,
    'Referer: https://example.com/videos/abc/\r\nOrigin: https://example.com\r\nUser-Agent: TestBrowser/1.0\r\nCookie: cf_clearance=token123\r\n'
  )

  const noCookie = buildFfmpegHeaders({ referer: 'https://example.com/p/1' })
  assert.equal(noCookie.includes('Cookie:'), false)
  assert.ok(noCookie.endsWith('\r\n'))
})

test('stripElectronIpcErrorPrefix cleans remote invocation wrapper', () => {
  assert.equal(
    stripElectronIpcErrorPrefix(
      "Error invoking remote method 'analyze-url-hls': Error: 页面加载失败：ERR_CONNECTION_TIMED_OUT (-118)"
    ),
    '页面加载失败：ERR_CONNECTION_TIMED_OUT (-118)'
  )
})

test('network-config defaults to system proxy mode', () => {
  const src = readFileSync(join(process.cwd(), 'src/main/modules/network-config.ts'), 'utf8')
  assert.match(src, /const DEFAULT_CONFIG:\s*NetworkConfig\s*=\s*\{\s*mode:\s*'system'/)
})

test('parseFfmpegSizeBytes and formatBytesPerSec compute unified HLS progress metrics', () => {
  assert.equal(
    parseFfmpegSizeBytes('frame= 8432 fps= 65 q=-1.0 size= 37888KiB time=00:04:41.30 bitrate=1103.4kbits/s'),
    37888 * 1024
  )
  assert.equal(parseFfmpegSizeBytes('size= 37888kB time=00:04:41.30'), 37888 * 1024)
  assert.equal(parseFfmpegSizeBytes('Lsize= 12.5MiB time=00:01:00.00'), 12.5 * 1024 * 1024)
  assert.equal(parseFfmpegSizeBytes('size= 1.5GiB time=01:00:00.00'), 1.5 * 1024 ** 3)
  assert.equal(parseFfmpegSizeBytes('frame= 0 fps=0.0 q=-1.0 size=N/A time=N/A'), null)

  assert.deepEqual(formatBytesPerSec(0), { text: '', mbPerSec: 0 })
  assert.deepEqual(formatBytesPerSec(512 * 1024), { text: '512.0 KB/s', mbPerSec: 0.5 })
  assert.deepEqual(formatBytesPerSec(2.5 * 1024 * 1024), { text: '2.5 MB/s', mbPerSec: 2.5 })
})

test('splitElectronFetchHeaders strips Referer and Origin case-insensitively while preserving safe headers', () => {
  const split = splitElectronFetchHeaders({
    'User-Agent': 'TestBrowser/1.0',
    referer: 'https://example.com/watch/1',
    Origin: 'https://example.com',
    Accept: '*/*',
    Cookie: 'sid=xyz'
  })

  assert.equal(split.referer, 'https://example.com/watch/1')
  assert.equal(split.origin, 'https://example.com')
  assert.deepEqual(split.safeHeaders, {
    'User-Agent': 'TestBrowser/1.0',
    Accept: '*/*',
    Cookie: 'sid=xyz'
  })
})
