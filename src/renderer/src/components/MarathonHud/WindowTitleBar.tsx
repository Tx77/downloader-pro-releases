import { useEffect, useState, JSX } from 'react'
import { Minus, Square, Copy, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { UpdatePhase } from '../../../../shared/updater-types'
import { setUiLanguage } from '../../i18n'
import appLogo from '../../assets/app-logo.png'
import './WindowTitleBar.css'

interface WindowTitleBarProps {
  version?: string
  statusText?: string
  isBusy?: boolean
  updatePhase?: UpdatePhase
  onOpenUpdateModal?: () => void
}

function formatClock(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export function WindowTitleBar({
  version = `v${__APP_VERSION__}-SYS`,
  statusText = 'OPERATIONAL',
  isBusy = false,
  updatePhase = 'idle',
  onOpenUpdateModal
}: WindowTitleBarProps): JSX.Element {
  const { t, i18n } = useTranslation()
  const isMac = window.electron?.platform === 'darwin'
  const [isMaximized, setIsMaximized] = useState(false)
  const [clock, setClock] = useState(() => formatClock(new Date()))
  const isZh = i18n.language?.toLowerCase().startsWith('zh')

  useEffect(() => {
    window.electron.windowIsMaximized?.().then(setIsMaximized).catch(() => {})
    const unsubscribe = window.electron.onWindowMaximizedChange?.((max) => {
      setIsMaximized(max)
    })
    const timer = setInterval(() => {
      setClock(formatClock(new Date()))
    }, 1000)
    return () => {
      unsubscribe?.()
      clearInterval(timer)
    }
  }, [])

  const handleMinimize = () => {
    window.electron.windowMinimize?.()
  }

  const handleToggleMaximize = () => {
    window.electron.windowToggleMaximize?.().then((max) => {
      if (typeof max === 'boolean') setIsMaximized(max)
    })
  }

  const handleClose = () => {
    window.electron.windowClose?.()
  }

  return (
    <div className={`m-titlebar ${isMac ? 'is-mac' : ''}`} onDoubleClick={handleToggleMaximize}>
      <div className="m-titlebar-left">
        <span className={`m-titlebar-led ${isBusy ? 'busy' : ''}`} />
        <img
          className="m-titlebar-logo"
          src={appLogo}
          alt="Downloader Pro"
          draggable={false}
        />
        <span className="m-titlebar-brand">DOWNLOADER PRO</span>
        <span className="m-titlebar-sep">//</span>
        <span className="m-titlebar-sub">VIDEO WORKBENCH</span>
        <span className="m-titlebar-sep">//</span>
        <button
          type="button"
          className={`m-titlebar-ver-btn ${
            updatePhase === 'available' || updatePhase === 'downloaded' ? 'has-update' : ''
          }`}
          data-testid="titlebar-version-btn"
          onClick={onOpenUpdateModal}
          title={t('settings.updateCheckBtn')}
        >
          <span>{version}</span>
          {(updatePhase === 'available' || updatePhase === 'downloaded') && (
            <span className="m-titlebar-update-dot" aria-hidden="true" />
          )}
        </button>
      </div>

      <div className="m-titlebar-right">
        <span className="m-titlebar-status">MODE: {statusText}</span>
        <span className="m-titlebar-hatch" aria-hidden="true" />
        <span className="m-titlebar-clock mono">{clock} LOC</span>
        <button
          type="button"
          className="m-lang-btn"
          data-testid="lang-toggle-btn"
          onClick={() => setUiLanguage(isZh ? 'en' : 'zh')}
          title={t('titlebar.switchLangTitle')}
        >
          {isZh ? '中文 / EN' : 'EN / 中文'}
        </button>

        {!isMac && (
          <div className="m-win-controls">
            <button
              type="button"
              className="m-win-btn"
              onClick={handleMinimize}
              title={t('titlebar.minimize')}
              aria-label="Minimize"
            >
              <Minus size={12} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className="m-win-btn"
              onClick={handleToggleMaximize}
              title={isMaximized ? t('titlebar.restore') : t('titlebar.maximize')}
              aria-label={isMaximized ? 'Restore' : 'Maximize'}
            >
              {isMaximized ? (
                <Copy size={11} strokeWidth={1.8} />
              ) : (
                <Square size={10} strokeWidth={1.8} />
              )}
            </button>
            <button
              type="button"
              className="m-win-btn close"
              onClick={handleClose}
              title={t('titlebar.close')}
              aria-label="Close"
            >
              <X size={13} strokeWidth={1.8} />
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
