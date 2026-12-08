import { spawn, type ChildProcess, type SpawnOptions } from 'child_process'

/**
 * Spawns a child process with cross-platform defaults:
 * - Hides console windows on Windows
 * - Creates a detached process group on POSIX so the full process tree can be terminated
 */
export function spawnManaged(
  command: string,
  args: string[],
  options: SpawnOptions = {}
): ChildProcess {
  const merged: SpawnOptions = {
    windowsHide: true,
    detached: process.platform !== 'win32',
    ...options
  }
  return spawn(command, args, merged)
}

/**
 * Terminates a child process and its entire process tree on Windows and POSIX.
 */
export function killProcessTree(
  child: ChildProcess | null | undefined,
  graceMs = 1500
): void {
  const pid = child?.pid
  if (!pid) return

  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    return
  }

  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      child.kill('SIGTERM')
    } catch {
      /* already exited */
    }
  }

  const timer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        /* already exited */
      }
    }
  }, graceMs)
  timer.unref()
}
