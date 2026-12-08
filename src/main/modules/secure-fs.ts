import { randomBytes } from 'crypto'
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { dirname } from 'path'

/**
 * Atomically writes sensitive files with restrictive POSIX permissions (0o600).
 */
export function atomicWriteFileSecureSync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    if (process.platform !== 'win32') {
      chmodSync(tmpPath, 0o600)
    }
    renameSync(tmpPath, filePath)
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      /* ignore temp cleanup error */
    }
    throw error
  }
}
