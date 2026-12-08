import { spawn } from 'child_process'
import { constants as fsConstants } from 'fs'
import { access, mkdir, writeFile } from 'fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'

/**
 * macOS self-update: replace the running Downloader Pro.app with the verified, freshly
 * extracted bundle and relaunch, so the user never has to mount a DMG or drag
 * the app into /Applications again.
 */

export interface MacSelfInstallPlan {
  scriptPath: string
  logPath: string
  targetAppPath: string
  newAppPath: string
}

/** '/Applications/Downloader Pro.app/Contents/MacOS/Downloader Pro' -> '/Applications/Downloader Pro.app' */
export function resolveMacBundlePath(execPath: string): string | null {
  if (!execPath) return null
  const macosDir = dirname(execPath)
  const contentsDir = dirname(macosDir)
  const bundleDir = dirname(contentsDir)
  if (basename(macosDir) !== 'MacOS') return null
  if (basename(contentsDir) !== 'Contents') return null
  if (!bundleDir.endsWith('.app')) return null
  return bundleDir
}

/** The helper may only touch a bundle other than the downloaded update itself. */
export async function canReplaceAppBundle(
  bundlePath: string | null,
  newAppPath: string | null
): Promise<boolean> {
  if (!bundlePath || !newAppPath) return false
  const target = resolve(bundlePath)
  const incoming = resolve(newAppPath)
  const rel = relative(target, incoming)
  const isInsideOrSame =
    rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  if (isInsideOrSame) return false
  try {
    await access(dirname(target), fsConstants.W_OK)
    return true
  } catch {
    return false
  }
}

export function buildMacSelfInstallScript(): string {
  return `#!/bin/sh
# Downloader Pro self-update helper. Waits for the running app to exit, swaps the app
# bundle, strips quarantine attribute, then reopens it. Every step is logged; failures roll back.
set -u
NEW="$1"
TARGET="$2"
PID="$3"
LOG="$4"
SELF="$5"

tick=0
while kill -0 "$PID" 2>/dev/null; do
  tick=$((tick + 1))
  if [ "$tick" -ge 240 ]; then
    echo "timeout waiting for Downloader Pro (pid $PID) to quit" >>"$LOG"
    exit 1
  fi
  sleep 0.5
done

OLD="$TARGET.dlpro-old-$(date +%s)"
if [ -e "$TARGET" ]; then
  if ! /bin/mv "$TARGET" "$OLD" >>"$LOG" 2>&1; then
    echo "cannot move the current Downloader Pro.app aside (macOS App Management denied?)" >>"$LOG"
    /usr/bin/open "$TARGET" >>"$LOG" 2>&1
    exit 1
  fi
fi

if /usr/bin/ditto "$NEW" "$TARGET" >>"$LOG" 2>&1; then
  /usr/bin/xattr -dr com.apple.quarantine "$TARGET" >>"$LOG" 2>&1 || true
  /bin/rm -rf "$OLD" >>"$LOG" 2>&1 || true
  /bin/rm -rf "$(dirname "$NEW")" >>"$LOG" 2>&1 || true
  /usr/bin/open "$TARGET" >>"$LOG" 2>&1
else
  echo "ditto failed; rolling back" >>"$LOG"
  /bin/rm -rf "$TARGET" >>"$LOG" 2>&1 || true
  if [ -e "$OLD" ]; then
    /bin/mv "$OLD" "$TARGET" >>"$LOG" 2>&1 || true
  fi
  /usr/bin/open "$TARGET" >>"$LOG" 2>&1
  exit 1
fi

/bin/rm -f "$SELF" >>"$LOG" 2>&1 || true
exit 0
`
}

export async function scheduleMacSelfInstall(params: {
  newAppPath: string
  targetAppPath: string
  pid: number
  workDir: string
}): Promise<MacSelfInstallPlan> {
  const dir = join(params.workDir, 'self-install')
  await mkdir(dir, { recursive: true })
  const stamp = Date.now()
  const scriptPath = join(dir, `install-${stamp}.sh`)
  const logPath = join(dir, 'install.log')
  await writeFile(scriptPath, buildMacSelfInstallScript(), { mode: 0o700 })

  const child = spawn(
    '/bin/sh',
    [
      scriptPath,
      params.newAppPath,
      params.targetAppPath,
      String(params.pid),
      logPath,
      scriptPath
    ],
    { detached: true, stdio: 'ignore' }
  )
  child.unref()

  return {
    scriptPath,
    logPath,
    targetAppPath: params.targetAppPath,
    newAppPath: params.newAppPath
  }
}
