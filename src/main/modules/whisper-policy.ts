/**
 * Pure policy helpers for Whisper GPU/CPU execution & fallback.
 * Kept Electron-free for direct unit testing.
 */
export function shouldFallbackToCpu(
  exitCode: number | null,
  _stderr: string,
  wasCanceled: boolean
): boolean {
  if (wasCanceled) return false
  return exitCode !== 0
}
