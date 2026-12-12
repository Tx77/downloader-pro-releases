import { type JSX, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  FolderOpen,
  Info,
  Loader2,
  RefreshCw,
  RotateCcw,
  X
} from 'lucide-react'
import {
  isVersionNewer,
  type UpdateDownloadOptions,
  type UpdateInstallOptions,
  type UpdateStatus
} from '../../../../shared/updater-types'
import { APP_META } from '../../../../shared/app-meta'
import './index.css'

function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '0.0 MB'
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatEta(seconds: number | null | undefined): string | null {
  if (!seconds || seconds <= 0) return null
  if (seconds < 60) return `${seconds}s`
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
}

interface UpdateModalProps {
  isOpen: boolean
  onClose: () => void
  status: UpdateStatus
  hasActiveJobs: boolean
  onCheck: () => void
  onDownload: (options?: UpdateDownloadOptions) => void
  onCancel: () => void
  onInstall: (options?: UpdateInstallOptions) => void
  onOpenReleases: (url?: string) => void
}

export function UpdateModal({
  isOpen,
  onClose,
  status,
  hasActiveJobs,
  onCheck,
  onDownload,
  onCancel,
  onInstall,
  onOpenReleases
}: UpdateModalProps): JSX.Element | null {
  const { t } = useTranslation()
  const [notesExpanded, setNotesExpanded] = useState(false)

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen, onClose])

  if (!isOpen) return null

  const isChecking = status.phase === 'checking'
  const isAvailable = status.phase === 'available'
  const isDownloading = status.phase === 'downloading'
  const isDownloaded = status.phase === 'downloaded'
  const isLatest = status.phase === 'not-available'
  const isError = status.phase === 'error'
  const isIdle = status.phase === 'idle'
  const canSelfInstall = Boolean(status.canSelfInstall)

  const hasDeltaSavings =
    status.downloadKind === 'delta' &&
    status.deltaBytes != null &&
    status.fullBytes != null &&
    status.fullBytes > 0 &&
    status.savedPercent != null &&
    status.deltaBytes < status.fullBytes * 0.92

  const stageLabel =
    status.stage === 'planning'
      ? t('updateModal.stagePlanning')
      : status.stage === 'verifying'
        ? t('updateModal.stageVerifying')
        : status.stage === 'extracting'
          ? t('updateModal.stageExtracting')
          : status.downloadKind === 'delta'
            ? t('updateModal.stageDownloadingDelta')
            : t('updateModal.stageDownloadingFull')

  const heroTitle =
    isAvailable || isDownloading || isDownloaded
      ? t('updateModal.foundVersion', { version: status.latestVersion || '' })
      : isLatest
        ? t('updateModal.latest')
        : isChecking
          ? t('updateModal.checking')
          : t('updateModal.header')

  let statusBadgeClass = 'update-badge'
  let statusBadgeText = t('updateModal.badgeFull')
  if (isChecking) {
    statusBadgeClass = 'update-badge info'
    statusBadgeText = t('updateModal.badgeChecking')
  } else if (isLatest) {
    statusBadgeClass = 'update-badge success'
    statusBadgeText = t('updateModal.badgeUpToDate')
  } else if (isDownloaded) {
    statusBadgeClass = 'update-badge success'
    statusBadgeText = t('updateModal.badgeReady')
  } else if (isError) {
    statusBadgeClass = 'update-badge danger'
    statusBadgeText = t('updateModal.badgeError')
  } else if (hasDeltaSavings) {
    statusBadgeClass = 'update-badge accent'
    statusBadgeText = t('updateModal.badgeDelta', { percent: status.savedPercent })
  } else if (status.mode === 'auto' && isAvailable && status.cacheStatus !== 'miss') {
    statusBadgeClass = 'update-badge accent'
    statusBadgeText = t('updateModal.badgeDeltaSupported')
  }

  const releaseHref = status.releaseUrl || APP_META.releasesUrl
  const showSizeCard =
    (isAvailable || isDownloading || isDownloaded) &&
    !status.incompatibleArch &&
    (status.fullBytes != null || status.deltaBytes != null)

  const etaFormatted = formatEta(status.etaSeconds)
  const localizedFallbackReason = status.fallbackReasonCode
    ? t(`updateModal.fallbackReasonCode.${status.fallbackReasonCode}`, {
        defaultValue: status.fallbackReason || ''
      })
    : status.fallbackReason

  const reusedBytes =
    hasDeltaSavings && status.deltaBytes != null && status.fullBytes != null
      ? Math.max(0, status.fullBytes - status.deltaBytes)
      : 0

  const deltaBarPercent =
    hasDeltaSavings && status.deltaBytes != null && status.fullBytes
      ? Math.max(4, Math.min(96, Math.round((status.deltaBytes / status.fullBytes) * 100)))
      : 100

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content update-modal-box"
        data-testid="update-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <span className="m-reticle tl" />
        <span className="m-reticle tr" />
        <span className="m-reticle bl" />
        <span className="m-reticle br" />

        <div className="ingest-header">
          <div className="ingest-header-left">
            <span className="modal-code">{t('updateModal.code')}</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <ArrowUpCircle size={16} color="var(--primary)" />
              <h3 className="modal-title-sm" style={{ margin: 0 }}>
                {t('updateModal.title')}
              </h3>
            </div>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            onClick={onClose}
            title={t('common.closeEsc')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="update-hero">
          <div className="update-hero-bar" />
          <div className="update-hero-body">
            <div>
              <div className="update-hero-title">{heroTitle}</div>
              <div className="update-version-row">
                <span className="update-ver-pill">v{status.currentVersion}</span>
                {isVersionNewer(status.latestVersion, status.currentVersion) && (
                  <>
                    <ArrowRight size={12} />
                    <span className="update-ver-pill target" data-testid="update-version-badge">
                      v{status.latestVersion}
                    </span>
                  </>
                )}
              </div>
              {isIdle && (
                <div className="update-size-meta" style={{ marginTop: 6 }}>
                  {t('updateModal.idleHint')}
                </div>
              )}
            </div>
            <span className={statusBadgeClass}>{statusBadgeText}</span>
          </div>
        </div>

        {status.incompatibleArch && (
          <div className="update-banner warn">
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{t('updateModal.incompatibleArch', { arch: status.arch || 'unknown' })}</span>
          </div>
        )}

        {showSizeCard && (
          <div className="update-size-card">
            {hasDeltaSavings ? (
              <>
                <div className="update-size-head">
                  <span>
                    {t(
                      isDownloaded
                        ? 'updateModal.deltaDownloadedSummary'
                        : 'updateModal.deltaPlanSummary',
                      {
                        delta: formatBytes(status.deltaBytes),
                        full: formatBytes(status.fullBytes),
                        percent: status.savedPercent
                      }
                    )}
                  </span>
                </div>
                <div className="update-ratio-track" aria-hidden="true">
                  <div className="update-ratio-delta" style={{ width: `${deltaBarPercent}%` }} />
                  <div className="update-ratio-reused" />
                </div>
                <div className="update-ratio-legend mono">
                  <span className="update-ratio-legend-item">
                    <span className="update-ratio-swatch delta" aria-hidden="true" />
                    {t(
                      isDownloaded
                        ? 'updateModal.deltaLegendDownloaded'
                        : 'updateModal.deltaLegendDownload',
                      {
                        size: formatBytes(status.deltaBytes)
                      }
                    )}
                  </span>
                  <span className="update-ratio-legend-item">
                    <span className="update-ratio-swatch reused" aria-hidden="true" />
                    {t('updateModal.deltaLegendReused', {
                      size: formatBytes(reusedBytes),
                      percent: status.savedPercent
                    })}
                  </span>
                </div>
                {status.cachedBaseVersion && (
                  <div className="update-size-meta">
                    {t('updateModal.deltaBaseHint', { version: status.cachedBaseVersion })}
                  </div>
                )}
              </>
            ) : status.mode === 'auto' && isAvailable && status.cacheStatus !== 'miss' ? (
              <>
                <div className="update-size-head">
                  <span>
                    {t('updateModal.winAvailableSummary', {
                      full: formatBytes(status.fullBytes)
                    })}
                  </span>
                </div>
                <div className="update-size-meta">{t('updateModal.winAvailableHint')}</div>
              </>
            ) : status.cacheStatus === 'miss' && !status.fallbackReason ? (
              <>
                <div className="update-size-head">
                  <span>
                    {t('updateModal.coldStartSummary', {
                      full: formatBytes(status.fullBytes)
                    })}
                  </span>
                </div>
                <div className="update-size-meta">{t('updateModal.coldStartHint')}</div>
              </>
            ) : (
              <div className="update-size-head">
                <span>
                  {t('updateModal.fullPlanSummary', {
                    full: formatBytes(status.fullBytes ?? status.total)
                  })}
                </span>
              </div>
            )}
          </div>
        )}

        {status.fallbackReason && (
          <div className="update-banner warn">
            <Info size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div>
                <strong>{t('updateModal.fallbackNotice')}</strong>
                {localizedFallbackReason ? ` · ${localizedFallbackReason}` : ''}
              </div>
              {status.fallbackReason !== localizedFallbackReason && (
                <details className="update-details">
                  <summary>{t('updateModal.fallbackDetailLabel')}</summary>
                  <pre>{status.fallbackReason}</pre>
                </details>
              )}
            </div>
          </div>
        )}

        {isDownloading && (
          <div className="update-progress-card">
            <div className="update-progress-head">
              <span>{stageLabel}</span>
              <span className="mono">{status.percent}%</span>
            </div>
            <div
              className="update-bar-track"
              role="progressbar"
              aria-label={stageLabel}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={status.percent}
            >
              <div
                className="update-bar-fill"
                style={{
                  width: `${
                    status.stage === 'verifying' || status.stage === 'extracting'
                      ? 100
                      : Math.max(4, status.percent)
                  }%`
                }}
              />
            </div>
            <div className="update-progress-telemetry mono">
              <span>
                {formatBytes(status.transferred)}
                {status.total > 0 ? ` / ${formatBytes(status.total)}` : ''}
              </span>
              <span>
                {status.bytesPerSecond > 0 ? `${formatBytes(status.bytesPerSecond)}/s` : ''}
                {status.bytesPerSecond > 0 && etaFormatted ? ' · ' : ''}
                {etaFormatted ? t('updateModal.etaRemaining', { eta: etaFormatted }) : ''}
              </span>
            </div>
          </div>
        )}

        {isDownloaded && (
          <div className={`update-banner ${canSelfInstall || status.mode === 'auto' ? 'ok' : 'warn'}`}>
            <CheckCircle2 size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>
              {status.mode === 'manual-zip'
                ? canSelfInstall
                  ? t('updateModal.selfInstallReady', { version: status.latestVersion || '' })
                  : t('updateModal.selfInstallBlocked')
                : t('updateModal.downloadedAuto')}
            </span>
          </div>
        )}

        {isDownloaded && status.error && (
          <div className="update-banner fail">
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{status.error}</span>
          </div>
        )}

        {isDownloaded && hasActiveJobs && (
          <div className="update-banner warn" data-testid="update-busy-warning">
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{t('updateModal.activeJobsWarn')}</span>
          </div>
        )}

        {isError && status.error && (
          <div className="update-banner fail">
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <div style={{ flex: 1, minWidth: 0 }}>{status.error}</div>
          </div>
        )}

        {status.releaseNotes && (
          <div className="update-notes-wrap">
            <div className="update-notes-head">
              <span className="hud-label" style={{ margin: 0 }}>
                {t('updateModal.releaseNotes')}
              </span>
              <button
                type="button"
                className="icon-btn"
                aria-expanded={notesExpanded}
                onClick={() => setNotesExpanded((v) => !v)}
              >
                <span>
                  {notesExpanded ? t('updateModal.collapseNotes') : t('updateModal.expandNotes')}
                </span>
                {notesExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              </button>
            </div>
            <div className={`update-notes-body ${notesExpanded ? 'expanded' : 'collapsed'}`}>
              {status.releaseNotes}
            </div>
          </div>
        )}

        <div className="update-footer">
          <div className="update-footer-group">
            <button
              type="button"
              className="icon-btn"
              data-testid="update-check-btn"
              onClick={onCheck}
              disabled={isChecking || isDownloading}
              title={
                isChecking || isDownloading ? t('updateModal.recheckDisabledTitle') : undefined
              }
            >
              {isChecking ? <Loader2 size={12} className="update-spin" /> : <RefreshCw size={12} />}
              <span>{isChecking ? t('updateModal.checkingBtn') : t('updateModal.recheck')}</span>
            </button>

            <button
              type="button"
              className="icon-btn"
              onClick={() => onOpenReleases(releaseHref)}
            >
              <span>{t('updateModal.viewRelease')}</span>
              <ExternalLink size={12} />
            </button>
          </div>

          <div className="update-footer-group">
            {isDownloading ? (
              <>
                <button type="button" className="icon-btn" onClick={onCancel}>
                  <X size={12} />
                  <span>{t('updateModal.cancelDownload')}</span>
                </button>
                <button type="button" className="icon-btn" onClick={onClose}>
                  {t('updateModal.background')}
                </button>
              </>
            ) : (
              <button type="button" className="icon-btn" onClick={onClose}>
                {t('updateModal.later')}
              </button>
            )}

            {isAvailable && !status.incompatibleArch && (
              <button
                type="button"
                className="icon-btn primary"
                data-testid="update-download-btn"
                onClick={() => onDownload()}
              >
                <Download size={12} />
                <span>{t('updateModal.downloadNow')}</span>
              </button>
            )}

            {isAvailable && status.incompatibleArch && (
              <button
                type="button"
                className="icon-btn primary"
                onClick={() => onOpenReleases(releaseHref)}
              >
                <ExternalLink size={12} />
                <span>{t('updateModal.openReleasePage')}</span>
              </button>
            )}

            {isDownloaded && status.mode === 'manual-zip' && (
              <>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => onInstall({ quitAndReveal: false })}
                >
                  <FolderOpen size={12} />
                  <span>{t('updateModal.showInFinder')}</span>
                </button>
                {canSelfInstall ? (
                  <button
                    type="button"
                    className="icon-btn primary"
                    data-testid="update-install-btn"
                    disabled={hasActiveJobs}
                    title={hasActiveJobs ? t('updateModal.restartDisabledTitle') : undefined}
                    onClick={() => onInstall({ autoReplace: true })}
                  >
                    <RotateCcw size={12} />
                    <span>{t('updateModal.restartAndUpdate')}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="icon-btn primary"
                    data-testid="update-install-btn"
                    disabled={hasActiveJobs}
                    title={hasActiveJobs ? t('updateModal.restartDisabledTitle') : undefined}
                    onClick={() => onInstall({ quitAndReveal: true })}
                  >
                    <RotateCcw size={12} />
                    <span>{t('updateModal.quitAndReveal')}</span>
                  </button>
                )}
              </>
            )}

            {isDownloaded && status.mode === 'auto' && (
              <button
                type="button"
                className="icon-btn primary"
                data-testid="update-install-btn"
                disabled={hasActiveJobs}
                title={hasActiveJobs ? t('updateModal.restartDisabledTitle') : undefined}
                onClick={() => onInstall()}
              >
                <RotateCcw size={12} />
                <span>{t('updateModal.restartInstall')}</span>
              </button>
            )}

            {isError && (
              <>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => onDownload({ forceFull: true })}
                >
                  <Download size={12} />
                  <span>{t('updateModal.forceFull')}</span>
                </button>
                <button
                  type="button"
                  className="icon-btn primary"
                  onClick={() =>
                    status.canRetryExtract ? onInstall({ retryExtract: true }) : onDownload()
                  }
                >
                  <RefreshCw size={12} />
                  <span>
                    {status.canRetryExtract
                      ? t('updateModal.retryExtract')
                      : t('updateModal.retry')}
                  </span>
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
