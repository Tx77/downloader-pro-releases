#!/usr/bin/env node
/**
 * Developer & CI binary setup + compliance verification script.
 *
 * Usage:
 *   node scripts/setup-dev-bins.mjs                  # Setup binaries for current platform
 *   node scripts/setup-dev-bins.mjs --platform win-x64
 *   node scripts/setup-dev-bins.mjs --verify-only    # Audit local binaries & LGPL FFmpeg compliance
 *   node scripts/setup-dev-bins.mjs --dry-run        # Print planned downloads without writing
 */

import { spawnSync } from 'child_process'
import { createHash } from 'crypto'
import { createWriteStream, existsSync } from 'fs'
import * as fs from 'fs/promises'
import { join, resolve } from 'path'

const ROOT = resolve(import.meta.dirname, '..')
const BIN_ROOT = join(ROOT, 'resources', 'bin')

const PINS = {
  'win-x64': {
    ytDlp: {
      version: '2026.12.06',
      fileName: 'yt-dlp.exe',
      url: 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp.exe',
      sha256: 'ac8abef21e2c2a6a341cff7969b05497aad40390b22beb5ab1bd1cdcf8792df5'
    },
    whisperCpu: {
      version: 'b5907',
      fileName: 'whisper-bin-x64.zip',
      url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip',
      sha256: 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b'
    },
    ffmpegLgpl: {
      assetName: 'ffmpeg-master-latest-win64-lgpl-shared.zip',
      url: 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl-shared.zip',
      checksumsUrl: 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/checksums.sha256',
      fallbackSha256: '12f931f77c20177c9def4826c0652df1d651c03d1ab02d6480e3e2234509ba7d'
    }
  },
  'darwin-arm64': {
    ytDlp: {
      version: '2026.12.06',
      fileName: 'yt-dlp',
      url: 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp_macos',
      sha256: '4cc85940e10e5d7f8705d1461dba87fda6d9f703fc3ea3de978349c4492c1417'
    }
  }
}

function parseArgs(argv) {
  const defaultPlatform = process.platform === 'darwin' ? 'darwin-arm64' : 'win-x64'
  const out = {
    platform: defaultPlatform,
    verifyOnly: false,
    strictLgpl: false,
    dryRun: false,
    force: false
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--verify-only') out.verifyOnly = true
    else if (arg === '--strict-lgpl') out.strictLgpl = true
    else if (arg === '--dry-run') out.dryRun = true
    else if (arg === '--force') out.force = true
    else if (arg === '--platform' && argv[i + 1]) {
      out.platform = argv[++i]
    }
  }
  return out
}

async function sha256File(filePath) {
  const hash = createHash('sha256')
  const data = await fs.readFile(filePath)
  hash.update(data)
  return hash.digest('hex').toLowerCase()
}

async function downloadAndVerify(url, destPath, expectedSha256) {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status}`)
  }
  const tmpPath = `${destPath}.part`
  await fs.mkdir(resolve(destPath, '..'), { recursive: true })
  const ws = createWriteStream(tmpPath)
  const reader = res.body.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    ws.write(value)
  }
  await new Promise((resEnd, rejEnd) => {
    ws.end(resEnd)
    ws.on('error', rejEnd)
  })

  const actual = await sha256File(tmpPath)
  if (actual !== expectedSha256.toLowerCase()) {
    await fs.unlink(tmpPath).catch(() => {})
    throw new Error(`SHA256 mismatch for ${url}\n  expected: ${expectedSha256}\n  actual:   ${actual}`)
  }
  await fs.rename(tmpPath, destPath)
  console.log(`  [OK] Verified SHA256 (${actual.slice(0, 12)}...) -> ${destPath}`)
}

async function resolveBtbNSha256(pin) {
  if (process.env.FFMPEG_LGPL_SHA256) {
    return process.env.FFMPEG_LGPL_SHA256.trim().toLowerCase()
  }
  try {
    const res = await fetch(pin.checksumsUrl, { redirect: 'follow' })
    if (res.ok) {
      const txt = await res.text()
      for (const line of txt.split(/\r?\n/)) {
        if (line.includes(pin.assetName)) {
          const hash = line.trim().split(/\s+/)[0]
          if (/^[0-9a-f]{64}$/i.test(hash)) return hash.toLowerCase()
        }
      }
    }
  } catch {
    /* fallback below */
  }
  return pin.fallbackSha256
}

function checkFfmpegLgpl(ffmpegExePath) {
  if (!existsSync(ffmpegExePath)) {
    return { present: false, lgplOk: false, detail: 'missing' }
  }
  const res = spawnSync(ffmpegExePath, ['-version'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 5000
  })
  if (res.status !== 0) {
    return { present: true, lgplOk: false, detail: `exit code ${res.status}` }
  }
  const output = `${res.stdout || ''}\n${res.stderr || ''}`
  const hasGpl = output.includes('--enable-gpl')
  const hasShared = output.includes('--enable-shared')
  return {
    present: true,
    lgplOk: !hasGpl,
    hasShared,
    detail: hasGpl
      ? 'contains --enable-gpl (needs replacement with lgpl-shared build before release)'
      : hasShared
        ? 'LGPL shared build verified'
        : 'LGPL build (no --enable-gpl)'
  }
}

async function verifyPlatform(platform) {
  const platformDir = join(BIN_ROOT, platform)
  const isWin = platform === 'win-x64'
  const ext = isWin ? '.exe' : ''
  const required = ['yt-dlp', 'ffmpeg', 'ffprobe', 'whisper-cli'].map((b) => `${b}${ext}`)

  console.log(`\n=== Verifying resources/bin for ${platform} ===`)
  console.log(`Platform subdir: ${platformDir}`)
  console.log(`Flat dev dir:    ${BIN_ROOT}`)

  const findings = []
  let ok = true

  for (const file of required) {
    const inSubdir = existsSync(join(platformDir, file))
    const inFlat = existsSync(join(BIN_ROOT, file))
    if (!inSubdir && !inFlat) {
      findings.push(`[MISSING] ${file} (not in ${platform}/ or resources/bin/)`)
      ok = false
    } else {
      findings.push(`[OK] ${file} (${inSubdir ? `${platform}/` : 'flat dev'})`)
    }
  }

  // Check forbidden files inside platform subdir (used for clean packaging)
  const forbidden = isWin
    ? ['yt-dlp.exe.old', 'whisper-server.exe', 'ggml-vulkan.dll']
    : ['whisper-server']
  for (const bad of forbidden) {
    if (existsSync(join(platformDir, bad))) {
      findings.push(`[FORBIDDEN] ${platform}/${bad} must not ship in base package`)
      ok = false
    }
  }

  // Check FFmpeg LGPL compliance
  const ffmpegCandidate = existsSync(join(platformDir, `ffmpeg${ext}`))
    ? join(platformDir, `ffmpeg${ext}`)
    : join(BIN_ROOT, `ffmpeg${ext}`)
  const ffCheck = checkFfmpegLgpl(ffmpegCandidate)
  if (!ffCheck.present) {
    findings.push('[FFMPEG] missing')
    ok = false
  } else if (!ffCheck.lgplOk) {
    findings.push(`[FFMPEG WARN] ${ffmpegCandidate}: ${ffCheck.detail}`)
  } else {
    findings.push(`[FFMPEG OK] ${ffmpegCandidate}: ${ffCheck.detail}`)
  }

  for (const line of findings) console.log(`  ${line}`)
  return { ok, lgplOk: ffCheck.lgplOk }
}

async function setupWinX64(opts) {
  const targetDir = join(BIN_ROOT, 'win-x64')
  const pin = PINS['win-x64']
  const staging = join(BIN_ROOT, '.staging-win-x64')
  const ffmpegSha = await resolveBtbNSha256(pin.ffmpegLgpl)

  console.log(`\nPlanned Windows x64 binaries -> ${targetDir}`)
  console.log(`  1. yt-dlp (${pin.ytDlp.version}) SHA256=${pin.ytDlp.sha256}`)
  console.log(`  2. whisper-cli CPU (${pin.whisperCpu.version}) SHA256=${pin.whisperCpu.sha256}`)
  console.log(`  3. ffmpeg/ffprobe LGPL-shared SHA256=${ffmpegSha}`)

  if (opts.dryRun) return

  await fs.mkdir(targetDir, { recursive: true })
  await fs.mkdir(staging, { recursive: true })

  try {
    const ytdlpDest = join(targetDir, 'yt-dlp.exe')
    if (opts.force || !existsSync(ytdlpDest)) {
      await downloadAndVerify(pin.ytDlp.url, ytdlpDest, pin.ytDlp.sha256)
    }

    const whisperZip = join(staging, pin.whisperCpu.fileName)
    await downloadAndVerify(pin.whisperCpu.url, whisperZip, pin.whisperCpu.sha256)
    const whisperExtract = join(staging, 'whisper-extract')
    await fs.mkdir(whisperExtract, { recursive: true })
    spawnSync('tar', ['-xf', whisperZip, '-C', whisperExtract], { windowsHide: true })
    // Copy only CPU whisper-cli.exe and required runtime DLLs (exclude whisper-server.exe)
    const walkCopy = async (dir) => {
      const items = await fs.readdir(dir, { withFileTypes: true })
      for (const item of items) {
        const p = join(dir, item.name)
        if (item.isDirectory()) await walkCopy(p)
        else if (
          item.isFile() &&
          (item.name === 'whisper-cli.exe' || /^(whisper|ggml.*)\.dll$/i.test(item.name)) &&
          !/vulkan/i.test(item.name)
        ) {
          await fs.copyFile(p, join(targetDir, item.name))
        }
      }
    }
    await walkCopy(whisperExtract)

    const ffmpegUrl = (process.env.FFMPEG_LGPL_URL || pin.ffmpegLgpl.url).trim()
    const ffmpegZip = join(staging, pin.ffmpegLgpl.assetName)
    await downloadAndVerify(ffmpegUrl, ffmpegZip, ffmpegSha)
    const ffmpegExtract = join(staging, 'ffmpeg-extract')
    await fs.mkdir(ffmpegExtract, { recursive: true })
    spawnSync('tar', ['-xf', ffmpegZip, '-C', ffmpegExtract], { windowsHide: true })

    const findAndCopyFfmpegBin = async (dir) => {
      const items = await fs.readdir(dir, { withFileTypes: true })
      for (const item of items) {
        const p = join(dir, item.name)
        if (item.isDirectory()) {
          await findAndCopyFfmpegBin(p)
        } else if (
          item.isFile() &&
          (item.name === 'ffmpeg.exe' ||
            item.name === 'ffprobe.exe' ||
            item.name.toLowerCase().endsWith('.dll'))
        ) {
          await fs.copyFile(p, join(targetDir, item.name))
        }
      }
    }
    await findAndCopyFfmpegBin(ffmpegExtract)
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}

async function setupDarwinArm64(opts) {
  const targetDir = join(BIN_ROOT, 'darwin-arm64')
  const pin = PINS['darwin-arm64']
  console.log(`\nPlanned macOS arm64 binaries -> ${targetDir}`)
  console.log(`  1. yt-dlp (${pin.ytDlp.version}) SHA256=${pin.ytDlp.sha256}`)
  console.log('  2. ffmpeg/ffprobe LGPL arm64 + Metal whisper-cli: verify local/CI build')

  if (opts.dryRun) return
  await fs.mkdir(targetDir, { recursive: true })
  const ytdlpDest = join(targetDir, 'yt-dlp')
  if (opts.force || !existsSync(ytdlpDest)) {
    await downloadAndVerify(pin.ytDlp.url, ytdlpDest, pin.ytDlp.sha256)
    if (process.platform !== 'win32') {
      await fs.chmod(ytdlpDest, 0o755)
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.verifyOnly) {
    const report = await verifyPlatform(opts.platform)
    if (!report.ok || (opts.strictLgpl && !report.lgplOk)) {
      process.exitCode = 1
    }
    return
  }

  if (opts.platform === 'win-x64') {
    await setupWinX64(opts)
  } else if (opts.platform === 'darwin-arm64') {
    await setupDarwinArm64(opts)
  } else {
    throw new Error(`Unsupported platform: ${opts.platform}`)
  }

  await verifyPlatform(opts.platform)
}

main().catch((err) => {
  console.error('[setup-dev-bins] Error:', err.message || err)
  process.exit(1)
})
