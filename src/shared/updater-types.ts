export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error'

export type UpdateStage = 'planning' | 'downloading' | 'verifying' | 'extracting' | null

export type UpdateMode = 'auto' | 'manual-zip'

export type UpdateDownloadKind = 'delta' | 'full' | null

export type WindowsCacheDetail = 'none' | 'installer+blockmap' | 'installer-only'

export interface UpdateStatus {
  phase: UpdatePhase
  stage?: UpdateStage
  currentVersion: string
  latestVersion: string | null
  releaseNotes?: string | null
  percent: number
  bytesPerSecond: number
  transferred: number
  total: number
  etaSeconds?: number | null
  downloadedPath?: string | null
  error?: string | null
  mode: UpdateMode
  downloadKind?: UpdateDownloadKind
  deltaBytes?: number | null
  fullBytes?: number | null
  savedPercent?: number | null
  cachedBaseVersion?: string | null
  cacheStatus?: 'hit' | 'miss' | 'corrupted' | null
  cacheDetail?: WindowsCacheDetail | null
  fallbackReason?: string | null
  fallbackReasonCode?: string | null
  releaseUrl?: string | null
  canRetryExtract?: boolean
  canSelfInstall?: boolean
  incompatibleArch?: boolean
  arch?: string
  lastCheckedAt?: string | null
  feedUrl?: string | null
}

export interface UpdateDownloadOptions {
  forceFull?: boolean
}

export interface UpdateInstallOptions {
  retryExtract?: boolean
  autoReplace?: boolean
  quitAndReveal?: boolean
}

export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split(/[+-]/)[0].split('.').map((n) => parseInt(n, 10) || 0)
  const pb = b.replace(/^v/i, '').split(/[+-]/)[0].split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function isVersionNewer(latest: string | null | undefined, current: string): boolean {
  if (!latest) return false
  return compareSemver(latest, current) > 0
}
