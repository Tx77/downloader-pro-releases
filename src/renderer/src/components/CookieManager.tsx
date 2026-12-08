import { useState } from 'react'
import { Key, ChevronRight, QrCode, Copy, LogOut, Eye, EyeOff, ShieldCheck } from 'lucide-react'
import { useTranslation } from 'react-i18next'

interface CookieManagerProps {
  sessData: string
  setSessData: (v: string) => void
  handleLogin: () => void
  showToastMsg: (msg: string, type?: 'success' | 'error') => void
  defaultExpanded?: boolean
}

export const CookieManager = ({
  sessData,
  setSessData,
  handleLogin,
  showToastMsg,
  defaultExpanded = false
}: CookieManagerProps) => {
  const { t } = useTranslation()
  const [showCookie, setShowCookie] = useState(defaultExpanded)
  const [showPassword, setShowPassword] = useState(false)

  const handleLogout = () => {
    setSessData('')
    window.electron.setCookie('')
    showToastMsg(t('cookie.cleared'))
  }

  const copyCookie = () => {
    if (!sessData) return
    navigator.clipboard.writeText(sessData)
    showToastMsg(t('cookie.copied'))
  }

  return (
    <div className={`cookie-card ${sessData ? 'active' : ''}`}>
      <div className="cookie-header" onClick={() => setShowCookie(!showCookie)}>
        <div className="cookie-status">
          {sessData ? (
            <ShieldCheck size={15} className="cookie-icon active" />
          ) : (
            <Key size={15} className="cookie-icon" />
          )}
          <span className="cookie-title">
            {sessData ? t('cookie.authorized') : t('cookie.title')}
          </span>
          <span className={`hud-pill ${sessData ? 'accent' : ''}`}>
            {sessData ? 'ACTIVE' : 'OPTIONAL'}
          </span>
        </div>
        <ChevronRight
          size={14}
          className="cookie-chevron"
          style={{ transform: showCookie ? 'rotate(90deg)' : 'none' }}
        />
      </div>

      {showCookie && (
        <div className="cookie-body">
          {!sessData ? (
            <button type="button" onClick={handleLogin} className="cookie-qr-btn">
              <QrCode size={15} />
              <span>{t('cookie.qrLogin')}</span>
            </button>
          ) : (
            <div className="cookie-active-row">
              <div className="cookie-token-preview mono">
                {sessData.substring(0, 44)}...
              </div>
              <button type="button" onClick={copyCookie} className="hud-icon-btn" title={t('cookie.copyTitle')}>
                <Copy size={14} />
              </button>
              <button type="button" onClick={handleLogout} className="hud-icon-btn danger" title={t('cookie.clearTitle')}>
                <LogOut size={14} />
              </button>
            </div>
          )}

          <div className="cookie-manual-row">
            <span className="hud-label">MANUAL</span>
            <div className="cookie-input-wrap">
              <input
                type={showPassword ? 'text' : 'password'}
                className="styled-input cookie-input"
                placeholder="SESSDATA=..."
                value={sessData}
                onChange={(e) => {
                  const val = e.target.value
                  setSessData(val)
                  void window.electron.setCookie(val).then((res) => {
                    if (res && typeof res === 'object' && res.sessionOnly && res.warning) {
                      showToastMsg(res.warning, 'error')
                    }
                  })
                }}
              />
              <button
                type="button"
                className="cookie-eye-btn"
                onClick={() => setShowPassword(!showPassword)}
                title={showPassword ? t('cookie.hide') : t('cookie.show')}
              >
                {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
