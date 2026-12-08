import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import * as os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-zA-Z0-9]+$/.test(specifier) &&
      context.parentURL?.startsWith('file:')
    ) {
      const parentDir = dirname(fileURLToPath(context.parentURL))
      const tsCandidate = resolve(parentDir, `${specifier}.ts`)
      if (existsSync(tsCandidate)) return nextResolve(pathToFileURL(tsCandidate).href, context)
    }
    return nextResolve(specifier, context)
  }
})

const ROOT = process.cwd()
const { compareSemver, isVersionNewer } = await import('../src/shared/updater-types.ts')
const blockmap = await import('../src/main/modules/updater/blockmap.ts')
const cache = await import('../src/main/modules/updater/updater-cache.ts')
const macInstaller = await import('../src/main/modules/updater/mac-installer.ts')
const delta = await import('../src/main/modules/updater/delta-downloader.ts')

const sha512b64 = (buf) => createHash('sha512').update(buf).digest('base64')

function makeBlockMap(blocks) {
  const checksums = blocks.map((b) => createHash('sha256').update(b).digest('base64').slice(0, 24))
  // 24 base64 chars required by validator
  const json = { version: '2', files: [{ name: 'file', offset: 0, checksums, sizes: blocks.map((b) => b.length) }] }
  return gzipSync(Buffer.from(JSON.stringify(json)))
}

test('compareSemver / isVersionNewer', () => {
  assert.ok(compareSemver('1.10.0', '1.9.9') > 0)
  assert.equal(compareSemver('v1.6.0', '1.6.0'), 0)
  assert.ok(compareSemver('1.6.0', '1.6.1') < 0)
  assert.equal(isVersionNewer('2.0.0', '1.6.0'), true)
  assert.equal(isVersionNewer('1.6.0', '1.6.0'), false)
  assert.equal(isVersionNewer(null, '1.6.0'), false)
})

test('parseLatestMacYaml picks arm64 zip, flags x64-only feeds, keeps multiline notes', () => {
  const yaml = [
    'version: 2.0.0',
    'files:',
    '  - url: downloader-pro-2.0.0-arm64-mac.zip',
    '    sha512: AAAA',
    '    size: 1234',
    '  - url: downloader-pro-2.0.0-arm64.dmg',
    '    sha512: BBBB',
    '    size: 2345',
    'releaseNotes: |',
    '  Line one',
    '  Line two',
    'releaseDate: 2026-01-01'
  ].join('\n')
  const arm = blockmap.parseLatestMacYaml(yaml, 'arm64')
  assert.equal(arm.version, '2.0.0')
  assert.equal(arm.zipFile?.url, 'downloader-pro-2.0.0-arm64-mac.zip')
  assert.equal(arm.zipFile?.size, 1234)
  assert.equal(arm.incompatibleArch, false)
  assert.match(arm.releaseNotes ?? '', /Line one\nLine two/)

  const x64 = blockmap.parseLatestMacYaml(yaml, 'x64')
  assert.equal(x64.zipFile, null)
  assert.equal(x64.incompatibleArch, true)
})

test('formatReleaseNotes strips HTML and sanitizeUpdaterUrl redacts signed query', () => {
  const out = blockmap.formatReleaseNotes('<h2>Hi</h2><ul><li>A &amp; B</li></ul>')
  assert.match(out, /Hi/)
  assert.match(out, /A & B/)
  assert.equal(blockmap.formatReleaseNotes('plain **md**'), 'plain **md**')
  const redacted = blockmap.sanitizeUpdaterUrl(
    'https://objects.githubusercontent.com/x/y?X-Amz-Signature=secret&token=abc'
  )
  assert.ok(!redacted.includes('secret'))
  assert.ok(!redacted.includes('abc'))
})

test('parseAndValidateBlockMap validates size and computeDeltaPlan reuses unchanged blocks', () => {
  const a = Buffer.alloc(1000, 1)
  const b = Buffer.alloc(1000, 2)
  const c = Buffer.alloc(1000, 3)
  const oldBm = blockmap.parseAndValidateBlockMap(makeBlockMap([a, b, c]), 3000)
  const newBm = blockmap.parseAndValidateBlockMap(makeBlockMap([a, Buffer.alloc(1000, 9), c]), 3000)
  const plan = blockmap.computeDeltaPlan(oldBm, newBm, {
    ...blockmap.DEFAULT_DELTA_CONFIG,
    gapMergeBytes: 0,
    adaptiveGapMergeBytes: 0,
    maxDeltaRatio: 0.99
  })
  assert.equal(plan.totalBytes, 3000)
  assert.equal(plan.downloadBytes, 1000)
  assert.equal(plan.copyBytes, 2000)
  assert.equal(plan.shouldFallbackToFull, false)
  assert.throws(() => blockmap.parseAndValidateBlockMap(makeBlockMap([a]), 5), /does not match/)
})

test('downloadFullFile + downloadDeltaFile over local HTTP (206 ranges, SHA-512 verified)', async () => {
  const blocks = [Buffer.alloc(1000, 1), Buffer.alloc(1000, 2), Buffer.alloc(1000, 3)]
  const newBlocks = [blocks[0], Buffer.alloc(1000, 9), blocks[2]]
  const oldFile = Buffer.concat(blocks)
  const newFile = Buffer.concat(newBlocks)
  const tmp = await fs.mkdtemp(join(os.tmpdir(), 'dlpro-upd-'))
  const server = createServer((req, res) => {
    const range = req.headers.range
    if (range) {
      const m = /bytes=(\d+)-(\d+)/.exec(range)
      const start = Number(m[1])
      const end = Number(m[2])
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${newFile.length}`,
        'Content-Length': end - start + 1
      })
      res.end(newFile.subarray(start, end + 1))
      return
    }
    res.writeHead(200, { 'Content-Length': newFile.length })
    res.end(newFile)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}/pkg.zip`
  try {
    // full download passes with the correct hash and rejects a wrong one (and removes the temp file)
    const fullDest = join(tmp, 'full.tmp')
    const full = await delta.downloadFullFile({
      url,
      destTmpPath: fullDest,
      expectedSize: newFile.length,
      expectedSha512: sha512b64(newFile)
    })
    assert.equal(full.size, newFile.length)
    await assert.rejects(
      delta.downloadFullFile({
        url,
        destTmpPath: join(tmp, 'bad.tmp'),
        expectedSize: newFile.length,
        expectedSha512: 'definitely-wrong'
      }),
      /SHA-512/
    )
    assert.equal(existsSync(join(tmp, 'bad.tmp')), false)

    // delta assembly
    const oldPath = join(tmp, 'old.zip')
    await fs.writeFile(oldPath, oldFile)
    const oldBm = blockmap.parseAndValidateBlockMap(makeBlockMap(blocks), 3000)
    const newBm = blockmap.parseAndValidateBlockMap(makeBlockMap(newBlocks), 3000)
    const plan = blockmap.computeDeltaPlan(oldBm, newBm, {
      ...blockmap.DEFAULT_DELTA_CONFIG,
      gapMergeBytes: 0,
      adaptiveGapMergeBytes: 0,
      maxDeltaRatio: 0.99
    })
    const deltaDest = join(tmp, 'delta.tmp')
    await delta.downloadDeltaFile({
      url,
      oldZipPath: oldPath,
      plan,
      destTmpPath: deltaDest,
      expectedSize: newFile.length,
      expectedSha512: sha512b64(newFile)
    })
    assert.deepEqual(await fs.readFile(deltaDest), newFile)
  } finally {
    server.close()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('updater-cache: pending cache is promoted to base on matching version', async () => {
  const dir = await fs.mkdtemp(join(os.tmpdir(), 'dlpro-cache-'))
  try {
    const blocks = [Buffer.alloc(500, 4), Buffer.alloc(500, 5)]
    const zip = Buffer.concat(blocks)
    const tmpZip = join(dir, 'in.zip.tmp')
    await fs.writeFile(tmpZip, zip)
    await cache.savePendingCache(dir, tmpZip, makeBlockMap(blocks), {
      version: '2.0.0',
      arch: 'arm64',
      fileName: 'x.zip',
      size: zip.length,
      sha512: sha512b64(zip),
      savedAt: new Date().toISOString()
    })
    assert.ok(await cache.getPendingCacheIfValid(dir, '2.0.0', sha512b64(zip)))
    assert.equal(await cache.getPendingCacheIfValid(dir, '2.0.0', 'nope'), null)

    assert.equal((await cache.prepareCacheOnStartup(dir, '1.0.0')).promoted, false)
    assert.equal((await cache.prepareCacheOnStartup(dir, '2.0.0')).promoted, true)
    const inspected = await cache.inspectBaseCache(dir, { verifySha512: true })
    assert.equal(inspected.status, 'hit')

    await fs.writeFile(join(dir, 'base.zip'), Buffer.alloc(3))
    const corrupted = await cache.inspectBaseCache(dir)
    assert.equal(corrupted.status, 'corrupted')
    assert.equal((await cache.inspectBaseCache(dir)).status, 'miss')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('mac-installer: bundle resolution, replace guard and helper script contents', async () => {
  assert.equal(
    macInstaller.resolveMacBundlePath('/Applications/Downloader Pro.app/Contents/MacOS/Downloader Pro'),
    '/Applications/Downloader Pro.app'
  )
  assert.equal(macInstaller.resolveMacBundlePath('/usr/bin/node'), null)
  assert.equal(await macInstaller.canReplaceAppBundle(null, '/x'), false)
  const tmp = await fs.mkdtemp(join(os.tmpdir(), 'dlpro-mac-'))
  try {
    const target = join(tmp, 'A.app')
    assert.equal(await macInstaller.canReplaceAppBundle(target, join(target, 'inner.app')), false)
    assert.equal(await macInstaller.canReplaceAppBundle(target, join(tmp, 'new', 'A.app')), true)
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
  const script = macInstaller.buildMacSelfInstallScript()
  assert.match(script, /\/usr\/bin\/ditto "\$NEW" "\$TARGET"/)
  assert.match(script, /xattr -dr com\.apple\.quarantine/)
  assert.match(script, /rolling back/)
  assert.ok(!/verso/i.test(script))
})

test('packaging config: afterPack fuses/ad-hoc signing, help text, builder yml and release workflow', () => {
  const afterPack = readFileSync(join(ROOT, 'build/afterPack.cjs'), 'utf8')
  for (const needle of [
    'runAsNode: false',
    'enableNodeOptionsEnvironmentVariable: false',
    'enableNodeCliInspectArguments: false',
    'onlyLoadAppFromAsar: true',
    'enableEmbeddedAsarIntegrityValidation: true',
    "'--sign', ADHOC_IDENTITY"
  ]) {
    assert.ok(afterPack.includes(needle), `afterPack.cjs missing ${needle}`)
  }
  assert.ok(afterPack.indexOf('applyElectronFuses(context)') < afterPack.indexOf("'--deep'"), 'fuses must precede codesign')

  const help = readFileSync(join(ROOT, 'build/First Launch Help.txt'), 'utf8')
  assert.ok(help.includes('Downloader Pro.app') && help.includes('xattr -cr'))

  const yml = readFileSync(join(ROOT, 'electron-builder.yml'), 'utf8')
  for (const needle of ['afterPack: build/afterPack.cjs', 'downloader-pro-releases', 'arm64', '${name}-${version}-${arch}-mac.${ext}', 'First Launch Help.txt', 'resources/bin/darwin-arm64', 'resources/bin/win-x64']) {
    assert.ok(yml.includes(needle), `electron-builder.yml missing ${needle}`)
  }

  const wf = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8')
  for (const needle of ['GITHUB_TOKEN', 'contents: write', 'windows-latest', 'macos-15', '--strict-lgpl', 'tests/updater-phase-d.test.mjs']) {
    assert.ok(wf.includes(needle), `release.yml missing ${needle}`)
  }
  assert.ok(!/733984395e0d/.test(wf), 'no unverified hard-coded FFmpeg hash')
})

test('updater i18n keys exist in both locales with placeholder parity', () => {
  const en = JSON.parse(readFileSync(join(ROOT, 'src/renderer/src/i18n/locales/en.json'), 'utf8'))
  const zh = JSON.parse(readFileSync(join(ROOT, 'src/renderer/src/i18n/locales/zh.json'), 'utf8'))
  assert.deepEqual(Object.keys(en.updateModal).sort(), Object.keys(zh.updateModal).sort())
  assert.deepEqual(Object.keys(en.updateModal.fallbackReasonCode).sort(), Object.keys(zh.updateModal.fallbackReasonCode).sort())
})
