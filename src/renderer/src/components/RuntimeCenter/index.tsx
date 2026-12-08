import { useCallback, useEffect, useRef, useState, JSX } from 'react'
import {
  Boxes,
  Check,
  Copy,
  Cpu,
  Download,
  Eye,
  FolderOpen,
  HardDrive,
  RefreshCw,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  X
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { NetworkProxyMode } from '../../../../shared/app-meta'
import type {
  DownloadSourceMode,
  RuntimeCenterSnapshot,
  RuntimeDownloadProgress,
  RuntimeSection,
  WhisperEnginePreference,
  WhisperModelId
} from '../../../../shared/runtime-types'
import './index.css'

interface Props {
  focusSection?: RuntimeSection | null
  onFocusHandled?: () => void
  networkMode?: NetworkProxyMode
  showToastMsg?: (msg: string, isError?: boolean) => void
  onModelsUpdated?: () => void
}

function formatBytesHuman(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 MB'
  const gb = bytes / (1024 * 1024 * 1024)
  if (gb >= 1) return `${gb.toFixed(2)} GB`
  const mb = bytes / (1024 * 1024)
  return `${mb.toFixed(1)} MB`
}

function formatSpeedHuman(bps: number): string {
  if (!bps || bps <= 0) return '--'
  const mb = bps / (1024 * 1024)
  if (mb >= 1) return `${mb.toFixed(2)} MB/s`
  return `${(bps / 1024).toFixed(0)} KB/s`
}

function formatEta(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec <= 0) return '--'
  const m = Math.floor(sec / 60)
  const s = sec % 60
  if (m > 0) return `${m}m${String(s).padStart(2, '0')}s`
  return `${s}s`
}

export function RuntimeCenter({
  focusSection,
  onFocusHandled,
  networkMode = 'direct',
  showToastMsg,
  onModelsUpdated
}: Props): JSX.Element {
  const { t, i18n } = useTranslation()
  const [snapshot, setSnapshot] = useState<RuntimeCenterSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [downloads, setDownloads] = useState<Record<string, RuntimeDownloadProgress>>({})
  const [manualPythonInput, setManualPythonInput] = useState('')
  const [ocrInstalling, setOcrInstalling] = useState(false)
  const [ocrUseMirror, setOcrUseMirror] = useState(true)
  const [ocrInstallLogs, setOcrInstallLogs] = useState<string[]>([])
  const [ocrLogsOpen, setOcrLogsOpen] = useState(false)
  const [localLlmModels, setLocalLlmModels] = useState<
    Array<{ id: string; label: string; source: string; baseUrl: string }>
  >([])
  const [localLlmSources, setLocalLlmSources] = useState<string[]>([])
  const [scanningLlm, setScanningLlm] = useState(false)
  const [flashedSection, setFlashedSection] = useState<RuntimeSection | null>(null)
  const [importTargetModel, setImportTargetModel] = useState<WhisperModelId>('large-v3-turbo')

  const sectionRefs = useRef<Record<RuntimeSection, HTMLElement | null>>({
    whisper: null,
    engine: null,
    js: null,
    ocr: null,
    llm: null
  })

  const notify = useCallback(
    (msg: string, isError = false) => {
      if (showToastMsg) showToastMsg(msg, isError)
    },
    [showToastMsg]
  )

  const refreshSnapshot = useCallback(async () => {
    try {
      const next = await window.electron.runtimeGetSnapshot()
      setSnapshot(next)
      setManualPythonInput(next.config.ocrPythonPath || '')
      setDownloads((prev) => ({
        ...prev,
        ...next.activeDownloads
      }))
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    } finally {
      setLoading(false)
    }
  }, [notify])

  const refreshLocalLlm = useCallback(async () => {
    setScanningLlm(true)
    try {
      const res = await window.electron.scanLocalLlmModels?.()
      setLocalLlmModels(res?.models || [])
      setLocalLlmSources(res?.scannedSources || [])
    } catch {
      setLocalLlmModels([])
    } finally {
      setScanningLlm(false)
    }
  }, [])

  useEffect(() => {
    void refreshSnapshot()
    void refreshLocalLlm()
  }, [refreshSnapshot, refreshLocalLlm, i18n.language])

  useEffect(() => {
    const offDl = window.electron.onRuntimeDownloadProgress?.((prog) => {
      setDownloads((prev) => ({ ...prev, [prog.taskId]: prog }))
      if (prog.phase === 'done' || prog.phase === 'error' || prog.phase === 'canceled') {
        void refreshSnapshot()
        onModelsUpdated?.()
        if (prog.phase === 'done') {
          notify(`${prog.targetId} ${prog.message}`)
        } else if (prog.phase === 'error') {
          notify(prog.error || prog.message, true)
        }
      }
    })

    const offOcr = window.electron.onRuntimeOcrInstallLog?.((ev) => {
      if (ev.line) {
        setOcrInstallLogs((prev) => [...prev, ev.line!].slice(-120))
      }
      if (ev.status === 'done' || ev.status === 'error' || ev.status === 'canceled') {
        setOcrInstalling(false)
        void refreshSnapshot()
        if (ev.message) {
          notify(ev.message, ev.status === 'error')
        }
      }
    })

    return () => {
      offDl?.()
      offOcr?.()
    }
  }, [notify, onModelsUpdated, refreshSnapshot])

  useEffect(() => {
    if (!focusSection) return
    const target = sectionRefs.current[focusSection]
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
      setFlashedSection(focusSection)
      const timer = setTimeout(() => setFlashedSection(null), 1800)
      onFocusHandled?.()
      return () => clearTimeout(timer)
    }
    return undefined
  }, [focusSection, onFocusHandled, loading])

  const handleSourceChange = async (source: DownloadSourceMode) => {
    try {
      await window.electron.runtimeUpdateConfig({ downloadSource: source })
      await refreshSnapshot()
      notify(source === 'mirror' ? t('runtime.switchedMirror') : t('runtime.switchedOfficial'))
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleSelectModelDir = async () => {
    try {
      const updated = await window.electron.runtimeSelectModelDir()
      if (updated) {
        await refreshSnapshot()
        onModelsUpdated?.()
        notify(t('runtime.modelDirUpdated', { dir: updated.whisperModelDir }))
      }
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleResetModelDir = async () => {
    try {
      await window.electron.runtimeUpdateConfig({ whisperModelDir: '' })
      await refreshSnapshot()
      onModelsUpdated?.()
      notify(t('runtime.modelDirRestored'))
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleDownloadModel = async (modelId: WhisperModelId) => {
    try {
      await window.electron.runtimeDownloadModel(modelId)
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleCancelDownload = async (taskId: string) => {
    await window.electron.runtimeCancelDownload(taskId)
  }

  const handleImportModel = async (targetModelId?: WhisperModelId) => {
    try {
      const res = await window.electron.runtimeImportModel(
        targetModelId ? { targetModelId } : undefined
      )
      if (res) {
        await refreshSnapshot()
        onModelsUpdated?.()
        notify(t('runtime.importedModel', { id: res.modelId, size: formatBytesHuman(res.bytes) }))
      }
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleDeleteModel = async (modelId: WhisperModelId) => {
    try {
      await window.electron.runtimeDeleteModel(modelId)
      await refreshSnapshot()
      onModelsUpdated?.()
      notify(t('runtime.deletedModel', { id: modelId }))
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleSetDefaultModel = async (modelId: WhisperModelId) => {
    try {
      await window.electron.runtimeUpdateConfig({ defaultWhisperModel: modelId })
      await refreshSnapshot()
      onModelsUpdated?.()
      notify(t('runtime.defaultModelSet', { id: modelId }))
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleEnginePreference = async (pref: WhisperEnginePreference) => {
    try {
      await window.electron.runtimeUpdateConfig({ whisperEnginePreference: pref })
      await refreshSnapshot()
      notify(pref === 'auto' ? t('runtime.enginePrefAuto') : t('runtime.enginePrefCpu'))
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleDownloadVulkan = async () => {
    try {
      await window.electron.runtimeDownloadVulkanEngine()
      await refreshSnapshot()
      notify(t('runtime.vulkanInstalled'))
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleImportVulkan = async (mode: 'zip' | 'dir') => {
    try {
      const res = await window.electron.runtimeImportVulkanEngine(mode)
      if (res) {
        await refreshSnapshot()
        notify(t('runtime.vulkanImported'))
      }
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleRemoveVulkan = async () => {
    try {
      await window.electron.runtimeRemoveVulkanEngine()
      await refreshSnapshot()
      notify(t('runtime.vulkanRemoved'))
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleInstallJsRuntime = async () => {
    try {
      await window.electron.runtimeInstallJsRuntime()
      await refreshSnapshot()
      notify(t('runtime.denoInstalled'))
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleRemoveJsRuntime = async () => {
    try {
      await window.electron.runtimeRemoveJsRuntime()
      await refreshSnapshot()
      notify(t('runtime.denoRemoved'))
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleSelectOcrPython = async (manualPath?: string) => {
    try {
      const status = await window.electron.runtimeSelectOcrPython(manualPath)
      if (status) {
        await refreshSnapshot()
        notify(
          status.available
            ? t('runtime.ocrReady', { provider: status.activeProvider || 'CPU' })
            : status.error || t('runtime.ocrUpdatedNotReady')
        )
      }
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleInstallOcrVenv = async () => {
    setOcrInstalling(true)
    setOcrLogsOpen(true)
    setOcrInstallLogs([t('runtime.ocrInitLog')])
    try {
      await window.electron.runtimeInstallOcrVenv({
        basePython: manualPythonInput.trim() || undefined,
        useMirror: ocrUseMirror
      })
    } catch (err: unknown) {
      setOcrInstalling(false)
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const copyText = async (txt: string, label: string) => {
    try {
      await navigator.clipboard.writeText(txt)
      notify(t('runtime.copySuccess', { label }))
    } catch {
      notify(t('runtime.copyFail'), true)
    }
  }

  if (loading || !snapshot) {
    return (
      <section className="runtime-center-wrap" data-testid="runtime-center">
        <div className="runtime-center-banner">
          <span className="runtime-center-sub">{t('runtime.loading')}</span>
        </div>
      </section>
    )
  }

  const { config, catalog, models, engine, jsRuntime, ocr } = snapshot
  const engineDownload = downloads['engine:vulkan-win-x64']
  const denoDownload = downloads['js:deno']

  return (
    <div className="runtime-center-wrap" data-testid="runtime-center">
      {/* Banner + Source Selector */}
      <section className="runtime-center-banner">
        <div className="runtime-center-heading">
          <div className="runtime-center-title">
            <Boxes size={16} />
            <span>{t('runtime.title')}</span>
          </div>
          <span className="runtime-center-sub">
            {t('runtime.subtitle', { mode: networkMode.toUpperCase() })}
          </span>
        </div>

        <div className="runtime-banner-controls">
          <div className="tactical-mode-group">
            <button
              type="button"
              className={`mode-toggle-btn ${config.downloadSource === 'official' ? 'active' : ''}`}
              onClick={() => void handleSourceChange('official')}
            >
              {t('runtime.sourceOfficial')}
            </button>
            <button
              type="button"
              className={`mode-toggle-btn ${config.downloadSource === 'mirror' ? 'active' : ''}`}
              onClick={() => void handleSourceChange('mirror')}
            >
              {t('runtime.sourceMirror')}
            </button>
          </div>

          <button type="button" className="runtime-btn" onClick={() => void refreshSnapshot()}>
            <RefreshCw size={12} /> {t('runtime.refreshBtn')}
          </button>
        </div>
      </section>

      {/* Section 1: Whisper Models */}
      <section
        ref={(el) => {
          sectionRefs.current.whisper = el
        }}
        data-section="whisper"
        className={`settings-card ${flashedSection === 'whisper' ? 'runtime-section-flash' : ''}`}
      >
        <div className="settings-card-header">
          <div className="settings-card-title">
            <HardDrive size={15} />
            <span>{t('runtime.whisperMatrixTitle')}</span>
          </div>
          <span className="hud-pill accent">
            {t('runtime.defaultTag', { model: config.defaultWhisperModel })}
          </span>
        </div>

        <div className="setting-field">
          <span className="hud-label">{t('runtime.modelDirLabel')}</span>
          <div className="path-display-row">
            <div className="path-display" title={config.whisperModelDir}>
              {config.whisperModelDir}
            </div>
            <button type="button" className="icon-btn" onClick={() => void handleSelectModelDir()}>
              <FolderOpen size={13} /> {t('runtime.changeDir')}
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => void window.electron.showItemInFolder(config.whisperModelDir)}
            >
              {t('common.open')}
            </button>
            {config.isCustomModelDir && (
              <button type="button" className="icon-btn" onClick={() => void handleResetModelDir()}>
                {t('runtime.resetDefault')}
              </button>
            )}
          </div>
          <div className="runtime-banner-controls" style={{ marginTop: 4 }}>
            <span className="setting-desc">{t('runtime.importHint')}</span>
            <select
              className="styled-input"
              style={{ width: 170, padding: '4px 8px', fontSize: 11 }}
              value={importTargetModel}
              onChange={(e) => setImportTargetModel(e.target.value as WhisperModelId)}
            >
              {catalog.map((c) => (
                <option key={c.id} value={c.id}>
                  {t('runtime.importAs', { id: c.id })}
                </option>
              ))}
            </select>
            <button type="button" className="runtime-btn" onClick={() => void handleImportModel()}>
              <Upload size={12} /> {t('runtime.autoImportBtn')}
            </button>
            <button
              type="button"
              className="runtime-btn"
              onClick={() => void handleImportModel(importTargetModel)}
            >
              <Upload size={12} /> {t('runtime.importToBtn', { id: importTargetModel })}
            </button>
          </div>
        </div>

        <div className="runtime-model-grid">
          {catalog.map((item) => {
            const st = models.find((m) => m.id === item.id)
            const taskId = `whisper:${item.id}`
            const dl = downloads[taskId]
            const isActive =
              dl &&
              (dl.phase === 'downloading' || dl.phase === 'verifying' || dl.phase === 'extracting')

            return (
              <article
                key={item.id}
                data-model-id={item.id}
                className={`runtime-model-card ${st?.installed ? 'installed' : ''} ${
                  st?.isDefault ? 'is-default' : ''
                }`}
              >
                <div className="runtime-model-top">
                  <div className="runtime-model-name">
                    <span>{item.label}</span>
                    {item.recommended && (
                      <span className="hud-pill accent">{t('runtime.recommended')}</span>
                    )}
                  </div>
                  <div className="runtime-model-badges">
                    {st?.isDefault && (
                      <span className="hud-pill accent">{t('runtime.defaultBadge')}</span>
                    )}
                    <span className={`hud-pill ${st?.installed ? 'accent' : ''}`}>
                      {st?.installed
                        ? st.source === 'dev-fallback'
                          ? t('runtime.devReady')
                          : t('runtime.installed')
                        : st?.hasPartFile
                          ? t('runtime.hasPart')
                          : t('runtime.notDownloaded')}
                    </span>
                  </div>
                </div>

                <div className="runtime-meta-row">
                  <span>{t('runtime.sizeMeta', { size: item.sizeLabel })}</span>
                  <span>{t('runtime.ramMeta', { ram: item.ramRequirement })}</span>
                  <span>{t('runtime.vramMeta', { vram: item.vramRequirement })}</span>
                </div>

                <div className="runtime-model-desc">
                  {t(`runtime.models.${item.id}.desc`, { defaultValue: item.description })}
                </div>

                {isActive && dl && (
                  <div className="runtime-progress-box">
                    <div className="runtime-progress-bar">
                      <div className="runtime-progress-fill" style={{ width: `${dl.percent}%` }} />
                    </div>
                    <div className="runtime-progress-stats">
                      <span>{dl.message}</span>
                      <span>
                        {dl.phase === 'downloading'
                          ? `${formatBytesHuman(dl.downloadedBytes)} / ${formatBytesHuman(
                              dl.totalBytes || item.sizeBytes
                            )} · ${formatSpeedHuman(dl.speedBytesPerSec)} · ETA ${formatEta(dl.etaSec)}`
                          : 'SHA256'}
                      </span>
                    </div>
                  </div>
                )}

                {!isActive && dl?.phase === 'error' && (
                  <div className="status-feedback error">{dl.error || dl.message}</div>
                )}

                <div className="runtime-actions-row">
                  {isActive ? (
                    <button
                      type="button"
                      className="runtime-btn danger"
                      onClick={() => void handleCancelDownload(taskId)}
                    >
                      <X size={12} /> {t('common.cancel')}
                    </button>
                  ) : !st?.installed ? (
                    <button
                      type="button"
                      className="runtime-btn primary"
                      onClick={() => void handleDownloadModel(item.id)}
                    >
                      <Download size={12} />
                      {st?.hasPartFile
                        ? t('runtime.resumeDownload', { size: formatBytesHuman(st.partBytes) })
                        : t('runtime.downloadModel')}
                    </button>
                  ) : (
                    <>
                      {!st.isDefault && (
                        <button
                          type="button"
                          className="runtime-btn primary"
                          onClick={() => void handleSetDefaultModel(item.id)}
                        >
                          <Check size={12} /> {t('runtime.setDefault')}
                        </button>
                      )}
                      {st.source === 'configured' && (
                        <button
                          type="button"
                          className="runtime-btn danger"
                          onClick={() => void handleDeleteModel(item.id)}
                        >
                          <Trash2 size={12} /> {t('common.delete')}
                        </button>
                      )}
                    </>
                  )}
                </div>
              </article>
            )
          })}
        </div>
      </section>

      {/* Sections 2-5: Engine + JS Runtime + OCR + Local LLM */}
      <div className="runtime-subgrid">
        {/* Whisper Engine */}
        <section
          ref={(el) => {
            sectionRefs.current.engine = el
          }}
          data-section="engine"
          className={`settings-card ${flashedSection === 'engine' ? 'runtime-section-flash' : ''}`}
        >
          <div className="settings-card-header">
            <div className="settings-card-title">
              <Cpu size={15} />
              <span>{t('runtime.engineTitle')}</span>
            </div>
            <span className={`hud-pill ${engine.effectiveBackend !== 'missing' ? 'accent' : ''}`}>
              ACTIVE: {engine.effectiveBackend.toUpperCase()}
            </span>
          </div>

          {engine.platform === 'darwin' ? (
            <div className="runtime-kv-list">
              <div className="runtime-kv-row">
                <span>{t('runtime.archLabel')}</span>
                <span>macOS Apple Silicon ({engine.arch})</span>
              </div>
              <div className="runtime-kv-row">
                <span>{t('runtime.gpuAccelLabel')}</span>
                <span>
                  {engine.gpuAvailable ? t('runtime.metalReady') : t('runtime.metalMissing')}
                </span>
              </div>
              <div className="runtime-kv-row">
                <span>{t('runtime.binaryPathLabel')}</span>
                <span>{engine.gpuPath || '--'}</span>
              </div>
            </div>
          ) : (
            <>
              <span className="setting-desc">{t('runtime.winEngineDesc')}</span>

              <div className="runtime-kv-list">
                <div className="runtime-kv-row">
                  <span>{t('runtime.cpuEngineLabel')}</span>
                  <span>{engine.cpuAvailable ? t('runtime.ready') : t('runtime.missing')}</span>
                </div>
                <div className="runtime-kv-row">
                  <span>{t('runtime.vulkanEngineLabel')}</span>
                  <span>
                    {engine.gpuAvailable
                      ? engine.gpuMode === 'vulkan-managed'
                        ? t('runtime.vulkanManaged')
                        : t('runtime.vulkanDev')
                      : t('runtime.vulkanNotInstalled')}
                  </span>
                </div>
              </div>

              <div className="tactical-mode-group">
                <button
                  type="button"
                  className={`mode-toggle-btn ${engine.preference === 'auto' ? 'active' : ''}`}
                  onClick={() => void handleEnginePreference('auto')}
                >
                  {t('runtime.preferVulkan')}
                </button>
                <button
                  type="button"
                  className={`mode-toggle-btn ${engine.preference === 'cpu' ? 'active' : ''}`}
                  onClick={() => void handleEnginePreference('cpu')}
                >
                  {t('runtime.cpuOnly')}
                </button>
              </div>

              {engineDownload &&
                (engineDownload.phase === 'downloading' ||
                  engineDownload.phase === 'verifying' ||
                  engineDownload.phase === 'extracting') && (
                  <div className="runtime-progress-box">
                    <div className="runtime-progress-bar">
                      <div
                        className="runtime-progress-fill"
                        style={{ width: `${engineDownload.percent}%` }}
                      />
                    </div>
                    <div className="runtime-progress-stats">
                      <span>{engineDownload.message}</span>
                      <span>{formatSpeedHuman(engineDownload.speedBytesPerSec)}</span>
                    </div>
                  </div>
                )}

              <div className="runtime-actions-row">
                {engine.gpuArchiveConfigured && (
                  <button
                    type="button"
                    className="runtime-btn primary"
                    onClick={() => void handleDownloadVulkan()}
                  >
                    <Download size={12} /> {t('runtime.downloadVulkan')}
                  </button>
                )}
                <button
                  type="button"
                  className="runtime-btn"
                  onClick={() => void handleImportVulkan('dir')}
                >
                  <FolderOpen size={12} /> {t('runtime.importVulkanDir')}
                </button>
                <button
                  type="button"
                  className="runtime-btn"
                  onClick={() => void handleImportVulkan('zip')}
                >
                  <Upload size={12} /> {t('runtime.importVulkanZip')}
                </button>
                {engine.gpuMode === 'vulkan-managed' && (
                  <button
                    type="button"
                    className="runtime-btn danger"
                    onClick={() => void handleRemoveVulkan()}
                  >
                    <Trash2 size={12} /> {t('runtime.removeVulkan')}
                  </button>
                )}
              </div>
            </>
          )}
        </section>

        {/* JS Runtime */}
        <section
          ref={(el) => {
            sectionRefs.current.js = el
          }}
          data-section="js"
          className={`settings-card ${flashedSection === 'js' ? 'runtime-section-flash' : ''}`}
        >
          <div className="settings-card-header">
            <div className="settings-card-title">
              <Terminal size={15} />
              <span>{t('runtime.jsTitle')}</span>
            </div>
            <span className={`hud-pill ${jsRuntime.available ? 'accent' : ''}`}>
              {jsRuntime.available
                ? `${jsRuntime.activeKind?.toUpperCase()} (${jsRuntime.activeSource?.toUpperCase()})`
                : 'MISSING'}
            </span>
          </div>

          <span className="setting-desc">{t('runtime.jsDesc')}</span>

          <div className="runtime-kv-list">
            <div className="runtime-kv-row">
              <span>{t('runtime.jsActiveLabel')}</span>
              <span>
                {jsRuntime.available
                  ? `${jsRuntime.activeKind} ${jsRuntime.activeVersion || ''} (${jsRuntime.activePath})`
                  : t('runtime.jsNone')}
              </span>
            </div>
            <div className="runtime-kv-row">
              <span>{t('runtime.jsManagedDenoLabel')}</span>
              <span>
                {jsRuntime.managedDenoInstalled
                  ? jsRuntime.managedDenoPath
                  : t('runtime.jsNotInstalled')}
              </span>
            </div>
            <div className="runtime-kv-row">
              <span>{t('runtime.jsArgsLabel')}</span>
              <span>
                {jsRuntime.ytDlpArgs.length ? jsRuntime.ytDlpArgs.join(' ') : t('runtime.jsNoArgs')}
              </span>
            </div>
          </div>

          {denoDownload &&
            (denoDownload.phase === 'downloading' ||
              denoDownload.phase === 'verifying' ||
              denoDownload.phase === 'extracting') && (
              <div className="runtime-progress-box">
                <div className="runtime-progress-bar">
                  <div
                    className="runtime-progress-fill"
                    style={{ width: `${denoDownload.percent}%` }}
                  />
                </div>
                <div className="runtime-progress-stats">
                  <span>{denoDownload.message}</span>
                  <span>
                    {formatSpeedHuman(denoDownload.speedBytesPerSec)} · ETA{' '}
                    {formatEta(denoDownload.etaSec)}
                  </span>
                </div>
              </div>
            )}

          <div className="runtime-actions-row">
            {denoDownload &&
            (denoDownload.phase === 'downloading' || denoDownload.phase === 'verifying') ? (
              <button
                type="button"
                className="runtime-btn danger"
                onClick={() => void handleCancelDownload('js:deno')}
              >
                <X size={12} /> {t('runtime.cancelDownload')}
              </button>
            ) : (
              <button
                type="button"
                className="runtime-btn primary"
                onClick={() => void handleInstallJsRuntime()}
              >
                <Download size={12} />
                {jsRuntime.managedDenoInstalled
                  ? t('runtime.reinstallDeno')
                  : t('runtime.installDeno')}
              </button>
            )}
            {jsRuntime.managedDenoInstalled && (
              <button
                type="button"
                className="runtime-btn danger"
                onClick={() => void handleRemoveJsRuntime()}
              >
                <Trash2 size={12} /> {t('runtime.removeDeno')}
              </button>
            )}
          </div>
        </section>

        {/* OCR Environment Detection */}
        <section
          ref={(el) => {
            sectionRefs.current.ocr = el
          }}
          data-section="ocr"
          className={`settings-card ${flashedSection === 'ocr' ? 'runtime-section-flash' : ''}`}
        >
          <div className="settings-card-header">
            <div className="settings-card-title">
              <Eye size={15} />
              <span>{t('runtime.ocrTitle')}</span>
            </div>
            <span className={`hud-pill ${ocr.available ? 'accent' : ''}`}>
              {ocr.available ? ocr.activeProvider || 'READY' : 'NOT READY'}
            </span>
          </div>

          <span className="setting-desc">{t('runtime.ocrDesc')}</span>

          <div className="runtime-kv-list">
            <div className="runtime-kv-row">
              <span>{t('runtime.ocrPythonLabel')}</span>
              <span>
                {ocr.activePythonPath
                  ? `${ocr.activePythonPath} (${ocr.pythonVersion || '?'})`
                  : t('runtime.ocrNoPython')}
              </span>
            </div>
            <div className="runtime-kv-row">
              <span>RapidOCR</span>
              <span>
                {ocr.rapidOcrInstalled
                  ? t('runtime.ocrInstalled', { module: ocr.rapidOcrModule })
                  : t('runtime.jsNotInstalled')}
              </span>
            </div>
            <div className="runtime-kv-row">
              <span>{t('runtime.ocrBackendLabel')}</span>
              <span>{ocr.activeProvider || '--'}</span>
            </div>
          </div>

          <div className="path-display-row">
            <input
              type="text"
              className="styled-input"
              value={manualPythonInput}
              onChange={(e) => setManualPythonInput(e.target.value)}
              placeholder={t('runtime.ocrPythonPlaceholder')}
            />
            <button
              type="button"
              className="icon-btn"
              onClick={() => void handleSelectOcrPython(manualPythonInput)}
            >
              {t('common.apply')}
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => void handleSelectOcrPython(undefined)}
            >
              {t('common.browse')}
            </button>
          </div>

          <div className="runtime-cmd-box">
            <code>{ocr.installCommand}</code>
            <button
              type="button"
              className="runtime-btn"
              onClick={() => void copyText(ocr.installCommand, t('runtime.ocrCmdLabel'))}
            >
              <Copy size={11} /> {t('common.copy')}
            </button>
          </div>

          <label className="runtime-checkbox-inline">
            <input
              type="checkbox"
              checked={ocrUseMirror}
              onChange={(e) => setOcrUseMirror(e.target.checked)}
            />
            <span>{t('runtime.ocrMirrorCheckbox')}</span>
          </label>

          {ocrInstallLogs.length > 0 && (
            <div>
              <button
                type="button"
                className="tactical-text-btn"
                onClick={() => setOcrLogsOpen((v) => !v)}
              >
                {ocrLogsOpen
                  ? t('runtime.ocrHideLogs')
                  : t('runtime.ocrShowLogs', { count: ocrInstallLogs.length })}
              </button>
              {ocrLogsOpen && (
                <div className="runtime-log-box">
                  {ocrInstallLogs.map((l, idx) => (
                    <div key={idx}>{l}</div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="runtime-actions-row">
            {ocrInstalling ? (
              <button
                type="button"
                className="runtime-btn danger"
                onClick={() => void window.electron.runtimeCancelOcrInstall()}
              >
                <X size={12} /> {t('runtime.ocrCancelInstall')}
              </button>
            ) : (
              <button
                type="button"
                className="runtime-btn primary"
                onClick={() => void handleInstallOcrVenv()}
              >
                <Download size={12} /> {t('runtime.ocrOneClickInstall')}
              </button>
            )}
            <button type="button" className="runtime-btn" onClick={() => void refreshSnapshot()}>
              <RefreshCw size={12} /> {t('runtime.ocrRedetect')}
            </button>
          </div>
        </section>

        {/* Local LLM Guidance */}
        <section
          ref={(el) => {
            sectionRefs.current.llm = el
          }}
          data-section="llm"
          className={`settings-card ${flashedSection === 'llm' ? 'runtime-section-flash' : ''}`}
        >
          <div className="settings-card-header">
            <div className="settings-card-title">
              <Sparkles size={15} />
              <span>{t('runtime.llmTitle')}</span>
            </div>
            <span className={`hud-pill ${localLlmModels.length > 0 ? 'accent' : ''}`}>
              {localLlmModels.length > 0 ? `${localLlmModels.length} MODELS` : 'OFFLINE'}
            </span>
          </div>

          {localLlmModels.length > 0 ? (
            <>
              <span className="setting-desc">
                {t('runtime.llmDetectedDesc', { count: localLlmModels.length })}
              </span>
              <div className="runtime-kv-list">
                {localLlmModels.slice(0, 8).map((m) => (
                  <div key={`${m.baseUrl}-${m.id}`} className="runtime-kv-row">
                    <span>{m.source}</span>
                    <span>{m.id}</span>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <>
              <span className="setting-desc">{t('runtime.llmEmptyDesc')}</span>
              <div className="runtime-cmd-box">
                <code>ollama pull qwen2.5:14b</code>
                <button
                  type="button"
                  className="runtime-btn"
                  onClick={() => void copyText('ollama pull qwen2.5:14b', t('runtime.ollamaCmdLabel'))}
                >
                  <Copy size={11} /> {t('common.copy')}
                </button>
              </div>
              <div className="runtime-cmd-box">
                <code>ollama pull qwen2.5:7b</code>
                <button
                  type="button"
                  className="runtime-btn"
                  onClick={() => void copyText('ollama pull qwen2.5:7b', t('runtime.ollamaCmdLabel'))}
                >
                  <Copy size={11} /> {t('common.copy')}
                </button>
              </div>
              <div className="runtime-meta-row">
                <span>Ollama: https://ollama.com/download</span>
                <span>LM Studio: https://lmstudio.ai</span>
              </div>
            </>
          )}

          {localLlmSources.length > 0 && (
            <span className="setting-desc">
              {t('runtime.scannedEndpoints', { sources: localLlmSources.join(' / ') })}
            </span>
          )}

          <div className="runtime-actions-row">
            <button
              type="button"
              className="runtime-btn"
              onClick={() => void refreshLocalLlm()}
              disabled={scanningLlm}
            >
              <RefreshCw size={12} className={scanningLlm ? 'spin-icon' : ''} />
              {scanningLlm ? t('runtime.scanningLlm') : t('runtime.scanLlmBtn')}
            </button>
          </div>
        </section>
      </div>
    </div>
  )
}
