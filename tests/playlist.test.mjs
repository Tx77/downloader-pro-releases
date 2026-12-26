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
  buildBatchTaskTitle,
  deduplicateBatchTitles,
  expandBatchSubtitleLangs,
  formatDurationClock,
  formatPlaylistQualitySelector,
  joinSaveSubfolder,
  parseIndexRangeExpression,
  sanitizeSubfolderName
} = await import('../src/shared/playlist-types.ts')

const {
  buildCollectionsFromBilibiliView,
  buildPlaylistFromBilibiliFavApi,
  buildPlaylistFromBilibiliSeasonApi,
  buildPlaylistFromBilibiliSeriesApi,
  buildPlaylistFromYtdlpJson,
  classifyPlaylistUrl,
  extractFirstUrl,
  normalizeBilibiliCoverUrl
} = await import('../src/main/modules/playlist-utils.ts')

test('extractFirstUrl handles clean URLs, Bilibili share text, and trailing punctuation', () => {
  assert.equal(
    extractFirstUrl('https://www.bilibili.com/video/BV1xx411c7mD/'),
    'https://www.bilibili.com/video/BV1xx411c7mD/'
  )
  assert.equal(
    extractFirstUrl('【合集标题】 https://b23.tv/AbCdEfG）】'),
    'https://b23.tv/AbCdEfG'
  )
  assert.equal(
    extractFirstUrl('分享给你：https://space.bilibili.com/12345/lists/67890?type=season，快看'),
    'https://space.bilibili.com/12345/lists/67890?type=season'
  )
  assert.equal(extractFirstUrl('  plain-text  '), 'plain-text')
})

test('classifyPlaylistUrl recognizes Bilibili collections, series, favlist, videos, and YouTube playlists', () => {
  const season = classifyPlaylistUrl('https://space.bilibili.com/123/lists/456?type=season')
  assert.equal(season.isExplicitPlaylist, true)
  assert.equal(season.kind, 'bilibili-season')
  assert.equal(season.mid, '123')
  assert.equal(season.sid, '456')

  const series = classifyPlaylistUrl('https://space.bilibili.com/123/lists/789?type=series')
  assert.equal(series.isExplicitPlaylist, true)
  assert.equal(series.kind, 'bilibili-series')
  assert.equal(series.mid, '123')
  assert.equal(series.sid, '789')

  const colDetail = classifyPlaylistUrl('https://space.bilibili.com/11/channel/collectiondetail?sid=22')
  assert.equal(colDetail.isExplicitPlaylist, true)
  assert.equal(colDetail.kind, 'bilibili-season')
  assert.equal(colDetail.mid, '11')
  assert.equal(colDetail.sid, '22')

  const serDetail = classifyPlaylistUrl('https://space.bilibili.com/11/channel/seriesdetail?sid=33')
  assert.equal(serDetail.isExplicitPlaylist, true)
  assert.equal(serDetail.kind, 'bilibili-series')
  assert.equal(serDetail.mid, '11')
  assert.equal(serDetail.sid, '33')

  const listUrl = classifyPlaylistUrl('https://www.bilibili.com/list/99?sid=88&bvid=BV1ab411c7mD')
  assert.equal(listUrl.isExplicitPlaylist, true)
  assert.equal(listUrl.kind, 'bilibili-list')
  assert.equal(listUrl.mid, '99')
  assert.equal(listUrl.sid, '88')
  assert.equal(listUrl.bvid, 'BV1ab411c7mD')

  const fav1 = classifyPlaylistUrl('https://space.bilibili.com/10/favlist?fid=200')
  assert.equal(fav1.isExplicitPlaylist, true)
  assert.equal(fav1.kind, 'bilibili-favlist')
  assert.equal(fav1.fid, '200')

  const fav2 = classifyPlaylistUrl('https://www.bilibili.com/medialist/detail/ml300')
  assert.equal(fav2.isExplicitPlaylist, true)
  assert.equal(fav2.kind, 'bilibili-favlist')
  assert.equal(fav2.fid, '300')

  const watchlater = classifyPlaylistUrl('https://www.bilibili.com/list/watchlater')
  assert.equal(watchlater.isExplicitPlaylist, true)
  assert.equal(watchlater.kind, 'bilibili-watchlater')

  const bangumi = classifyPlaylistUrl('https://www.bilibili.com/bangumi/play/ss12345')
  assert.equal(bangumi.isExplicitPlaylist, true)
  assert.equal(bangumi.kind, 'bilibili-bangumi')

  const cheese = classifyPlaylistUrl('https://www.bilibili.com/cheese/play/ss999')
  assert.equal(cheese.isExplicitPlaylist, true)
  assert.equal(cheese.kind, 'bilibili-bangumi')

  const video = classifyPlaylistUrl('https://www.bilibili.com/video/BV1xx411c7mD/?p=3')
  assert.equal(video.isExplicitPlaylist, false)
  assert.equal(video.kind, 'bilibili-video')
  assert.equal(video.bvid, 'BV1xx411c7mD')
  assert.equal(video.page, 3)

  const shortLink = classifyPlaylistUrl('https://b23.tv/xyz123')
  assert.equal(shortLink.isExplicitPlaylist, false)
  assert.equal(shortLink.kind, 'bilibili-video')

  const ytList = classifyPlaylistUrl('https://www.youtube.com/playlist?list=PL12345')
  assert.equal(ytList.isExplicitPlaylist, true)
  assert.equal(ytList.kind, 'youtube-playlist')

  const ytWatch = classifyPlaylistUrl('https://www.youtube.com/watch?v=abc&list=PL12345')
  assert.equal(ytWatch.isExplicitPlaylist, false)
  assert.equal(ytWatch.kind, 'youtube-watch-with-list')
  assert.equal(ytWatch.playlistHintUrl, 'https://www.youtube.com/watch?v=abc&list=PL12345')
})

test('buildCollectionsFromBilibiliView detects single, multi-P, ugc_season, and both together', () => {
  assert.deepEqual(
    buildCollectionsFromBilibiliView(
      { bvid: 'BV1single', title: 'Single', pages: [{ page: 1, part: 'P1', duration: 60 }] },
      'https://www.bilibili.com/video/BV1single/'
    ),
    []
  )

  const both = buildCollectionsFromBilibiliView(
    {
      bvid: 'BV1main',
      title: 'Main Multi-P',
      pic: '//i0.hdslb.com/bfs/archive/cover.jpg',
      owner: { name: 'Tester' },
      pages: [
        { page: 1, part: 'Intro', duration: 120 },
        { page: 2, part: 'Deep Dive', duration: 605 }
      ],
      ugc_season: {
        id: 777,
        mid: 888,
        title: 'Full Course',
        cover: 'http://i1.hdslb.com/bfs/archive/season.jpg',
        sections: [
          {
            title: 'Part A',
            episodes: [
              { bvid: 'BV1main', title: 'Ep 1', page: { page: 1, duration: 120 }, arc: { duration: 120 } },
              { bvid: 'BV1main', title: 'Ep 2', page: { page: 2, duration: 605 }, arc: { duration: 605 } }
            ]
          },
          {
            title: 'Part B',
            episodes: [
              { bvid: 'BV1other', title: 'Ep 3', page: { page: 1, duration: 300 }, arc: { duration: 300 } }
            ]
          }
        ]
      }
    },
    'https://www.bilibili.com/video/BV1main/?p=2',
    2
  )

  assert.equal(both.length, 2)
  assert.equal(both[0].sourceKind, 'bilibili-multip')
  assert.equal(both[0].items.length, 2)
  assert.equal(both[0].currentItemId, 'BV1main-p2')
  assert.equal(both[0].items[1].url, 'https://www.bilibili.com/video/BV1main/?p=2')
  assert.equal(both[0].thumbnail, 'https://i0.hdslb.com/bfs/archive/cover.jpg')

  assert.equal(both[1].sourceKind, 'bilibili-season')
  assert.equal(both[1].items.length, 3)
  assert.equal(both[1].thumbnail, 'https://i1.hdslb.com/bfs/archive/season.jpg')
  assert.equal(both[1].items[0].url, 'https://www.bilibili.com/video/BV1main/?p=1')
  assert.equal(both[1].items[1].url, 'https://www.bilibili.com/video/BV1main/?p=2')
  assert.equal(both[1].items[2].url, 'https://www.bilibili.com/video/BV1other/')
  assert.equal(both[1].items[0].sectionTitle, 'Part A')
  assert.equal(both[1].items[2].sectionTitle, 'Part B')
  assert.equal(both[1].currentItemId, both[1].items[1].id)
})

test('Bilibili API playlist builders normalize archives and filter deleted favlist items', () => {
  const season = buildPlaylistFromBilibiliSeasonApi(
    { season_id: 1, name: 'My Season', total: 10, cover: '//example.com/c.jpg' },
    [
      { bvid: 'BV1a', title: 'First', duration: 90, pic: 'http://example.com/1.jpg' },
      { bvid: 'BV1b', title: 'Second', duration: 3725 }
    ],
    'https://space.bilibili.com/1/lists/1?type=season',
    'BV1b'
  )
  assert.ok(season)
  assert.equal(season.truncated, true)
  assert.equal(season.currentItemId, 'BV1b')
  assert.equal(season.items[1].duration, '1:02:05')
  assert.equal(season.thumbnail, 'https://example.com/c.jpg')

  const series = buildPlaylistFromBilibiliSeriesApi(
    'My Series',
    [{ bvid: 'BV1s', title: 'Series Ep', duration: 45 }],
    'https://space.bilibili.com/1/lists/2?type=series',
    undefined,
    'Uploader',
    1
  )
  assert.ok(series)
  assert.equal(series.sourceKind, 'bilibili-series')
  assert.equal(series.truncated, false)

  const fav = buildPlaylistFromBilibiliFavApi(
    { id: 9, title: 'Favs', media_count: 2, upper: { name: 'Me' } },
    [
      { bvid: 'BV1ok', title: 'Valid Video', duration: 120, attr: 0 },
      { bvid: 'BV1del', title: '已失效视频', duration: 0, attr: 9 },
      { title: 'No Bvid', duration: 0, attr: 0 }
    ],
    'https://space.bilibili.com/1/favlist?fid=9'
  )
  assert.ok(fav)
  assert.equal(fav.items.length, 1)
  assert.equal(fav.items[0].bvid, 'BV1ok')
  assert.equal(normalizeBilibiliCoverUrl('//i0.hdslb.com/a.png'), 'https://i0.hdslb.com/a.png')
})

test('buildPlaylistFromYtdlpJson reconstructs URLs and flags truncated playlists', () => {
  const pl = buildPlaylistFromYtdlpJson(
    {
      id: 'PL1',
      title: 'Test Playlist',
      extractor_key: 'YoutubeTab',
      playlist_count: 100,
      entries: [
        { id: 'abc123', title: 'YT Video', duration: 185, ie_key: 'Youtube' },
        { id: 'BV1xyz', title: 'Bili Video', duration: 60, ie_key: 'BiliBili' },
        { id: 'direct', title: 'Direct', webpage_url: 'https://example.com/v/1', duration: 0 }
      ]
    },
    'https://www.youtube.com/playlist?list=PL1'
  )
  assert.ok(pl)
  assert.equal(pl.truncated, true)
  assert.equal(pl.items.length, 3)
  assert.equal(pl.items[0].url, 'https://www.youtube.com/watch?v=abc123')
  assert.equal(pl.items[1].url, 'https://www.bilibili.com/video/BV1xyz/')
  assert.equal(pl.items[2].url, 'https://example.com/v/1')
  assert.equal(pl.items[0].duration, '03:05')
  assert.equal(pl.items[2].duration, '--:--')
})

test('playlist-types helpers handle ranges, filenames, subfolders, and quality selectors', () => {
  assert.equal(formatDurationClock(0), '--:--')
  assert.equal(formatDurationClock(65), '01:05')
  assert.equal(formatDurationClock(3661), '1:01:01')

  assert.deepEqual(parseIndexRangeExpression('1-3, 5，8-10', 20), [1, 2, 3, 5, 8, 9, 10])
  assert.deepEqual(parseIndexRangeExpression('5-3, 2, 2, 99', 6), [2, 3, 4, 5])
  assert.deepEqual(parseIndexRangeExpression('abc', 10), [])

  assert.equal(buildBatchTaskTitle('Intro', 1, 9, true), '01 - Intro')
  assert.equal(buildBatchTaskTitle('Intro', 1, 120, true), '001 - Intro')
  assert.equal(buildBatchTaskTitle('Intro', 1, 120, false), 'Intro')

  assert.deepEqual(deduplicateBatchTitles(['Ep', 'ep', 'EP', 'Other']), [
    'Ep',
    'ep (2)',
    'EP (3)',
    'Other'
  ])

  assert.equal(sanitizeSubfolderName(' A:B/C*D?. '), 'A B C D')
  assert.equal(sanitizeSubfolderName('...'), 'collection')
  assert.equal(joinSaveSubfolder('D:\\Downloads\\', 'My:Series'), 'D:\\Downloads\\My Series')
  assert.equal(joinSaveSubfolder('/Users/me/Downloads/', 'My/Series'), '/Users/me/Downloads/My Series')

  assert.equal(formatPlaylistQualitySelector('best'), null)
  assert.equal(
    formatPlaylistQualitySelector('1080'),
    'bestvideo[height<=1080]+bestaudio/best[height<=1080]/bestvideo+bestaudio/best'
  )

  assert.deepEqual(expandBatchSubtitleLangs([]), ['all'])
  assert.deepEqual(expandBatchSubtitleLangs(['all']), ['all'])
  assert.deepEqual(expandBatchSubtitleLangs(['zh', 'all']), ['all'])
  assert.deepEqual(expandBatchSubtitleLangs(['zh', 'en']), ['zh-Hans', 'zh-CN', 'zh', 'en'])
  assert.deepEqual(expandBatchSubtitleLangs(['zh-hant', 'ja']), ['zh-Hant', 'zh-TW', 'zh-HK', 'ja'])
})
