import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { createServer } from 'node:http'
import * as os from 'node:os'
import { join } from 'node:path'

import {
  downloadFileWithResume,
  isPathStrictlyInside,
  prepareSingleSourcePart,
  validateArchiveEntries
} from '../src/main/modules/download-core.ts'
import { shouldFallbackToCpu } from '../src/main/modules/whisper-policy.ts'

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex').toLowerCase()
}

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(join(os.tmpdir(), 'dlpro-phaseb-test-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function withByteServer(payload, options, fn) {
  const server = createServer((req, res) => {
    const range = req.headers.range
    if (options.supportRange && range && range.startsWith('bytes=')) {
      const start = Number(range.replace('bytes=', '').split('-')[0]) || 0
      const slice = payload.subarray(start)
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(slice.length),
        'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
        ETag: '"v1"'
      })
      res.end(slice)
      return
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(payload.length),
      ETag: '"v1"'
    })
    res.end(payload)
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const url = `http://127.0.0.1:${addr.port}/artifact.bin`
  try {
    return await fn(url)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('single-source .part resume (206 Partial Content) appends cleanly and passes SHA256', async () => {
  await withTempDir(async (dir) => {
    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ')
    const expectedSha = sha256Hex(payload)
    const destPath = join(dir, 'model.bin')
    const partPath = `${destPath}.part`
    const metaPath = `${destPath}.part.meta.json`

    await withByteServer(payload, { supportRange: true }, async (url) => {
      // Seed partial first 10 bytes from same source & url
      await fs.writeFile(partPath, payload.subarray(0, 10))
      await fs.writeFile(
        metaPath,
        JSON.stringify({ source: 'official', url, updatedAt: new Date().toISOString() })
      )

      const res = await downloadFileWithResume({
        url,
        destPath,
        source: 'official',
        expectedSha256: expectedSha,
        expectedTotalBytes: payload.length
      })

      assert.equal(res.resumedFrom, 10)
      assert.equal(res.clearedStalePart, false)
      assert.equal(res.sha256, expectedSha)
      const finalBytes = await fs.readFile(destPath)
      assert.deepEqual(finalBytes, payload)
      await assert.rejects(() => fs.stat(partPath))
      await assert.rejects(() => fs.stat(metaPath))
    })
  })
})

test('server ignoring Range (200 OK) truncates .part and rewrites cleanly', async () => {
  await withTempDir(async (dir) => {
    const payload = Buffer.from('full-payload-without-range-support-1234567890')
    const expectedSha = sha256Hex(payload)
    const destPath = join(dir, 'deno.zip')
    const partPath = `${destPath}.part`
    const metaPath = `${destPath}.part.meta.json`

    await withByteServer(payload, { supportRange: false }, async (url) => {
      await fs.writeFile(partPath, payload.subarray(0, 8))
      await fs.writeFile(
        metaPath,
        JSON.stringify({ source: 'official', url, updatedAt: new Date().toISOString() })
      )

      const res = await downloadFileWithResume({
        url,
        destPath,
        source: 'official',
        expectedSha256: expectedSha
      })

      assert.equal(res.resumedFrom, 0)
      const finalBytes = await fs.readFile(destPath)
      assert.deepEqual(finalBytes, payload)
    })
  })
})

test('switching download source clears stale .part and .part.meta.json automatically', async () => {
  await withTempDir(async (dir) => {
    const partPath = join(dir, 'ggml-tiny.bin.part')
    const metaPath = join(dir, 'ggml-tiny.bin.part.meta.json')

    await fs.writeFile(partPath, Buffer.from('corrupt-official-bytes'))
    await fs.writeFile(
      metaPath,
      JSON.stringify({
        source: 'official',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin',
        updatedAt: new Date().toISOString()
      })
    )

    const prep = await prepareSingleSourcePart(
      partPath,
      metaPath,
      'mirror',
      'https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin'
    )

    assert.equal(prep.resumeFrom, 0)
    assert.equal(prep.clearedStale, true)
    await assert.rejects(() => fs.stat(partPath))
    await assert.rejects(() => fs.stat(metaPath))
  })
})

test('SHA256 mismatch deletes .part and rejects without writing destPath', async () => {
  await withTempDir(async (dir) => {
    const payload = Buffer.from('tampered-binary-content')
    const wrongSha = '0'.repeat(64)
    const destPath = join(dir, 'bad.bin')

    await withByteServer(payload, { supportRange: true }, async (url) => {
      await assert.rejects(
        () =>
          downloadFileWithResume({
            url,
            destPath,
            source: 'official',
            expectedSha256: wrongSha
          }),
        /SHA256 校验失败/
      )

      await assert.rejects(() => fs.stat(destPath))
      await assert.rejects(() => fs.stat(`${destPath}.part`))
      await assert.rejects(() => fs.stat(`${destPath}.part.meta.json`))
    })
  })
})

test('validateArchiveEntries blocks Zip-Slip traversal and absolute paths', () => {
  const dest = join(os.tmpdir(), 'extract-target')
  assert.deepEqual(validateArchiveEntries(['deno.exe', 'sub/lib.dll'], dest), { ok: true })
  assert.equal(validateArchiveEntries(['../evil.txt'], dest).ok, false)
  assert.equal(validateArchiveEntries(['sub/../../evil.txt'], dest).ok, false)
  assert.equal(validateArchiveEntries(['/abs/path.txt'], dest).ok, false)
  assert.equal(validateArchiveEntries(['C:\\Windows\\System32\\evil.dll'], dest).ok, false)
})

test('isPathStrictlyInside prevents sibling prefix bypass', () => {
  const root = join(os.tmpdir(), 'whisper-models')
  assert.equal(isPathStrictlyInside(join(root, 'ggml-tiny.bin'), root), true)
  assert.equal(isPathStrictlyInside(root, root), false)
  assert.equal(isPathStrictlyInside(join(os.tmpdir(), 'whisper-models-evil', 'ggml-tiny.bin'), root), false)
})

test('shouldFallbackToCpu returns true on GPU failure and false on user cancel', () => {
  assert.equal(shouldFallbackToCpu(1, 'ggml_vulkan: error', false), true)
  assert.equal(shouldFallbackToCpu(-1, 'spawn ENOENT', false), true)
  assert.equal(shouldFallbackToCpu(1, 'aborted', true), false)
  assert.equal(shouldFallbackToCpu(0, '', false), false)
})
