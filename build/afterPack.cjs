'use strict'

/* eslint-disable @typescript-eslint/no-require-imports -- electron-builder loads this hook as CommonJS */

/**
 * electron-builder `afterPack` hook:
 *   1. Flips Electron Fuses on all platforms:
 *      - Disables ELECTRON_RUN_AS_NODE, NODE_OPTIONS, and --inspect debugging flags
 *      - Enables OnlyLoadAppFromAsar and EnableEmbeddedAsarIntegrityValidation
 *      NOTE: Must run BEFORE macOS ad-hoc `codesign`, otherwise Fuses invalidates the signature.
 *   2. Verifies no `.env*` secrets leaked into the packed application bundle.
 *   3. On macOS without Developer ID credentials (`CSC_LINK` / `CSC_NAME`), signs
 *      all bundled binaries/libraries in `Contents/Resources/bin` and applies an ad-hoc
 *      deep signature so Gatekeeper shows "unverified developer" rather than "damaged".
 */

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const ADHOC_IDENTITY = '-'

function run(command, args) {
  execFileSync(command, args, { stdio: ['ignore', 'inherit', 'inherit'] })
}

async function applyElectronFuses(context) {
  const { packager, electronPlatformName } = context
  if (!packager || typeof packager.generateFuseConfig !== 'function') return
  const fuseConfig = packager.generateFuseConfig({
    runAsNode: false,
    enableCookieEncryption: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    resetAdHocDarwinSignature: false
  })
  console.log(`  • flipping Electron Fuses (${electronPlatformName})`)
  await packager.addElectronFuses(context, fuseConfig)
}

function walkFiles(dirPath, out = []) {
  if (!fs.existsSync(dirPath)) return out
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      walkFiles(full, out)
    } else if (entry.isFile()) {
      out.push(full)
    }
  }
  return out
}

function assertNoLeakedEnvFiles(appOutDir) {
  const suspicious = walkFiles(appOutDir).filter((filePath) => {
    const base = path.basename(filePath).toLowerCase()
    return base === '.env' || (base.startsWith('.env.') && base !== '.env.example')
  })
  if (suspicious.length > 0) {
    throw new Error(`Security block: found .env file inside packaged output: ${suspicious.join(', ')}`)
  }
}

function isExecutableBinaryName(name) {
  return ['yt-dlp', 'ffmpeg', 'ffprobe', 'whisper-cli'].includes(name)
}

module.exports = async function afterPack(context) {
  assertNoLeakedEnvFiles(context.appOutDir)
  await applyElectronFuses(context)

  if (context.electronPlatformName !== 'darwin') return

  const hasRealIdentity = Boolean(
    process.env.CSC_LINK || process.env.CSC_NAME || process.env.CSC_KEY_PASSWORD
  )
  if (hasRealIdentity) return

  const appPath = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`
  )
  if (!fs.existsSync(appPath)) return

  // Sign standalone binaries and shared libraries under Contents/Resources/bin before deep signing .app
  const resourcesBinDir = path.join(appPath, 'Contents', 'Resources', 'bin')
  for (const filePath of walkFiles(resourcesBinDir)) {
    const base = path.basename(filePath)
    const isDylib = base.endsWith('.dylib') || base.endsWith('.so')
    const isExe = isExecutableBinaryName(base) || (fs.statSync(filePath).mode & 0o111) !== 0
    if (isExe) {
      try {
        fs.chmodSync(filePath, 0o755)
      } catch {
        /* ignore chmod error */
      }
    }
    if (isDylib || isExe) {
      run('codesign', ['--force', '--sign', ADHOC_IDENTITY, '--timestamp=none', filePath])
    }
  }

  console.log(`  • ad-hoc signing ${path.basename(appPath)} (no Developer ID certificate)`)
  run('codesign', ['--force', '--deep', '--sign', ADHOC_IDENTITY, '--timestamp=none', appPath])
  run('codesign', ['--verify', '--deep', '--strict', appPath])
}
