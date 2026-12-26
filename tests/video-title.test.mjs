import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, resolve } from 'node:path'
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
  buildFallbackTitleFromUrl,
  decodeHtmlEntities,
  escapeYtdlpOutputTemplate,
  extractHtmlTitleSignals,
  isUnusableTitle,
  resolveBestVideoTitle,
  sanitizeDownloadFileStem,
  stripSiteNameSuffix
} = await import('../src/main/modules/video-title-utils.ts')

test('decodeHtmlEntities decodes named, decimal, hex, and safely ignores invalid code points', () => {
  assert.equal(
    decodeHtmlEntities('Tom &amp; Jerry &mdash; Ep &#39;1&#39; &#x4E2D;&#x6587; &quot;HD&quot;'),
    'Tom & Jerry — Ep \'1\' 中文 "HD"'
  )
  assert.equal(decodeHtmlEntities('bad &#99999999; &#x110000; ok'), 'bad &#99999999; &#x110000; ok')
})

test('isUnusableTitle rejects URLs, placeholders, challenge titles, and bare site names', () => {
  const pageUrl = 'https://www.example-video.com/watch/12345'
  assert.equal(isUnusableTitle('', pageUrl, 'Example Video'), true)
  assert.equal(isUnusableTitle('   ---   ', pageUrl, 'Example Video'), true)
  assert.equal(isUnusableTitle('https://www.example-video.com/watch/12345', pageUrl), true)
  assert.equal(isUnusableTitle('www.example-video.com/watch/12345', pageUrl), true)
  assert.equal(isUnusableTitle('example-video.com', pageUrl), true)
  assert.equal(isUnusableTitle('Example Video', pageUrl, 'Example Video'), true)
  assert.equal(isUnusableTitle('Just a moment...', pageUrl), true)
  assert.equal(isUnusableTitle('请稍候，正在检查浏览器', pageUrl), true)
  assert.equal(isUnusableTitle('Loading...', pageUrl), true)
  assert.equal(isUnusableTitle('index', pageUrl), true)
  assert.equal(isUnusableTitle('master', pageUrl), true)
  assert.equal(isUnusableTitle('playlist', pageUrl), true)
  assert.equal(isUnusableTitle('Amazing Documentary', pageUrl, 'Example Video'), false)
})

test('stripSiteNameSuffix removes explicit site tokens without breaking legitimate hyphens', () => {
  assert.equal(
    stripSiteNameSuffix(
      'Episode 01 - Part 2 - ExampleTV',
      'ExampleTV',
      'https://exampletv.com/watch/ep1'
    ),
    'Episode 01 - Part 2'
  )
  assert.equal(
    stripSiteNameSuffix(
      'ExampleTV | Deep Dive Into Rust',
      'ExampleTV',
      'https://exampletv.com/watch/rust'
    ),
    'Deep Dive Into Rust'
  )
  assert.equal(
    stripSiteNameSuffix(
      'My Awesome Video - Director Cut',
      'ExampleTV',
      'https://exampletv.com/watch/cut'
    ),
    'My Awesome Video - Director Cut'
  )
  assert.equal(
    stripSiteNameSuffix(
      'Great Talk | example.com',
      undefined,
      'https://www.example.com/videos/talk'
    ),
    'Great Talk'
  )
})

test('extractHtmlTitleSignals prioritizes JSON-LD VideoObject, ignores header/nav h1, and reads player attributes', () => {
  const html = `
    <html>
      <head>
        <title>Page Wrapper Title - MySite</title>
        <meta property="og:site_name" content="MySite" />
        <meta content="OG Video Title - MySite" property="og:title" />
        <meta name="twitter:title" content="Twitter Video Title" />
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@graph": [
              { "@type": "Article", "headline": "Article Headline" },
              { "@type": "VideoObject", "name": "JSON-LD Video &amp; Audio Title" }
            ]
          }
        </script>
      </head>
      <body>
        <header><h1>Site Logo Header</h1></header>
        <nav><h1>Nav Heading</h1></nav>
        <main>
          <h1 class="entry-title">Main <span>Article</span> Heading</h1>
          <div class="dplayer" data-config='{"video":{"title":"DPlayer Embedded Title"}}'></div>
          <video title="HTML Video Attr Title"></video>
        </main>
      </body>
    </html>
  `

  const signals = extractHtmlTitleSignals(html)
  assert.equal(signals.jsonLdVideoTitle, 'JSON-LD Video & Audio Title')
  assert.equal(signals.jsonLdArticleTitle, 'Article Headline')
  assert.equal(signals.ogTitle, 'OG Video Title - MySite')
  assert.equal(signals.twitterTitle, 'Twitter Video Title')
  assert.equal(signals.siteName, 'MySite')
  assert.equal(signals.playerTitle, 'DPlayer Embedded Title')
  assert.equal(signals.headingTitle, 'Main Article Heading')
  assert.equal(signals.documentTitle, 'Page Wrapper Title - MySite')

  assert.equal(
    resolveBestVideoTitle({ ...signals, pageUrl: 'https://mysite.com/watch/1' }),
    'JSON-LD Video & Audio Title'
  )

  // When JSON-LD VideoObject and playerTitle are absent, og:title wins over <title> and site suffix is stripped
  assert.equal(
    resolveBestVideoTitle({
      ogTitle: signals.ogTitle,
      twitterTitle: signals.twitterTitle,
      documentTitle: signals.documentTitle,
      siteName: signals.siteName,
      pageUrl: 'https://mysite.com/watch/1'
    }),
    'OG Video Title'
  )

  // Header/nav <h1> was stripped, so headingTitle resolves to main content <h1>
  assert.equal(
    resolveBestVideoTitle({
      headingTitle: signals.headingTitle,
      documentTitle: 'Loading...',
      siteName: signals.siteName,
      pageUrl: 'https://mysite.com/watch/1'
    }),
    'Main Article Heading'
  )
})

test('extractHtmlTitleSignals falls back to <video title> when data-config has no title', () => {
  const html = `
    <div class="dplayer" data-config='{"video":{"url":"https://cdn.example.com/a.m3u8"}}'></div>
    <video title="Native Video Element Title"></video>
  `
  const signals = extractHtmlTitleSignals(html)
  assert.equal(signals.playerTitle, 'Native Video Element Title')
})

test('buildFallbackTitleFromUrl decodes readable slugs and never returns a full URL', () => {
  const fixedNow = new Date(2026, 11, 20, 15, 45, 9)

  assert.equal(
    buildFallbackTitleFromUrl('https://example.com/videos/awesome-demo_2026.html', undefined, fixedNow),
    'awesome demo 2026'
  )
  assert.equal(
    buildFallbackTitleFromUrl('https://example.com/embed/123456', 'https://cdn.example.com/hls/master.m3u8', fixedNow),
    'example.com_20261220_154509'
  )
  assert.equal(
    buildFallbackTitleFromUrl('https://example.com/watch/550e8400-e29b-41d4-a716-446655440000', 'https://cdn.example.com/my_clip.mp4', fixedNow),
    'my clip'
  )

  const fallback = resolveBestVideoTitle(
    {
      documentTitle: 'https://example.com/watch/987654',
      pageUrl: 'https://example.com/watch/987654',
      mediaUrl: 'https://cdn.example.com/index.m3u8'
    },
    fixedNow
  )
  assert.equal(fallback.startsWith('http'), false)
  assert.equal(fallback, 'example.com_20261220_154509')
})

test('sanitizeDownloadFileStem and escapeYtdlpOutputTemplate handle illegal chars and percent signs', () => {
  assert.equal(sanitizeDownloadFileStem('  A:B/C?D* "E"  ... '), 'A_B_C_D_ _E_')
  assert.equal(sanitizeDownloadFileStem(''), 'video')
  assert.equal(escapeYtdlpOutputTemplate('100% Pure %(test)s'), '100%% Pure %%(test)s')
})
