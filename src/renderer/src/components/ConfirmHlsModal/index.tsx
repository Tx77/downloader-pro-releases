import { useEffect, useState, useCallback, JSX } from 'react'
import { X, Link2, Film, Clock } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import './index.css'

export interface HlsVideo {
  id: string
  title: string
  url: string
  durationSec: number
  durationText: string
  resolution: string | null
  codec: string
  isH265: boolean
  sizeText: string
  variantCount: number
  fromConfig: boolean
  incomplete: boolean
}

export interface HlsSniffData {
  pageTitle: string
  pageUrl: string
  referer: string
  thumbnail: string
  videos: HlsVideo[]
  candidates: number
  userAgent?: string
  cookie?: string
}

interface ConfirmHlsModalProps {
  isOpen: boolean
  data: HlsSniffData | null
  onClose: () => void
  onConfirm: (videos: HlsVideo[]) => void
}

export function ConfirmHlsModal({
  isOpen,
  data,
  onClose,
  onConfirm
}: ConfirmHlsModalProps): JSX.Element | null {
  const { t } = useTranslation()
  const [selected, setSelected] = useState<string[]>([])
  const [prevOpenData, setPrevOpenData] = useState<{ isOpen: boolean; data: HlsSniffData | null }>({
    isOpen: false,
    data: null
  })
  if (prevOpenData.isOpen !== isOpen || prevOpenData.data !== data) {
    setPrevOpenData({ isOpen, data })
    if (!isOpen || !data) {
      setSelected([])
    } else {
      const fromConfig = data.videos.filter((v) => v.fromConfig).map((v) => v.id)
      setSelected(fromConfig.length ? fromConfig : data.videos.map((v) => v.id))
    }
  }

  const handleConfirm = useCallback(() => {
    if (!data || selected.length === 0) return
    onConfirm(data.videos.filter((v) => selected.includes(v.id)))
  }, [data, selected, onConfirm])

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      } else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        handleConfirm()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen, onClose, handleConfirm])

  if (!isOpen || !data) return null

  const videos = data.videos
  const allSelected = videos.length > 0 && selected.length === videos.length

  const toggle = (id: string) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))

  const toggleAll = () => setSelected(allSelected ? [] : videos.map((v) => v.id))

  let host = ''
  try {
    host = new URL(data.pageUrl).host
  } catch {
    host = data.pageUrl
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content hls-modal" onClick={(e) => e.stopPropagation()}>
        <span className="m-reticle tl" aria-hidden="true" />
        <span className="m-reticle tr" aria-hidden="true" />
        <span className="m-reticle bl" aria-hidden="true" />
        <span className="m-reticle br" aria-hidden="true" />

        <div className="hls-header">
          <div className="hls-header-left">
            <span className="modal-code">SYS.HLS // STREAM_INGEST_CONFIRMATION</span>
            <h3 className="hls-title">{t('modals.confirmHls.title')}</h3>
          </div>
          <button
            type="button"
            className="close-btn"
            onClick={onClose}
            title={t('common.closeEsc')}
            aria-label="Close"
          >
            <X size={15} />
          </button>
        </div>

        <div className="hls-source">
          {data.thumbnail ? (
            <img
              src={data.thumbnail}
              alt={data.pageTitle}
              className="hls-thumb"
              referrerPolicy="no-referrer"
            />
          ) : (
            <div className="hls-thumb hls-thumb-empty">
              <Film size={22} />
            </div>
          )}
          <div className="hls-source-text">
            <div className="hls-page-title" title={data.pageTitle}>
              {data.pageTitle}
            </div>
            <div className="hls-page-meta">
              <span className="hls-meta-inline">
                <Link2 size={12} />
                {host}
              </span>
              <span className="hls-meta-inline">
                <Film size={12} />
                {t('modals.confirmHls.detectedStreams', { count: videos.length })}
              </span>
            </div>
          </div>
        </div>

        {videos.length > 1 && (
          <div className="hls-toolbar">
            <button type="button" className="hls-select-all" onClick={toggleAll}>
              [{allSelected ? t('modals.confirmHls.unselectAll') : t('modals.confirmHls.selectAll')}]
            </button>
            <span className="hls-count">
              SELECTED // {selected.length} / {videos.length}
            </span>
          </div>
        )}

        <div className="hls-list">
          {videos.map((v) => {
            const isSel = selected.includes(v.id)
            return (
              <label key={v.id} className={`hls-item ${isSel ? 'selected' : ''}`}>
                <input type="checkbox" checked={isSel} onChange={() => toggle(v.id)} />
                <span className="hls-check-box" aria-hidden="true">
                  {isSel ? '■' : ''}
                </span>
                <div className="hls-item-body">
                  <div className="hls-item-title" title={v.title}>
                    {v.title}
                  </div>
                  <div className="hls-item-meta">
                    <span className="hls-meta-inline">
                      <Clock size={11} />
                      {v.durationText}
                    </span>
                    {v.resolution && <span>{v.resolution}</span>}
                    <span className={`hls-badge ${v.isH265 ? 'warn' : ''}`}>{v.codec}</span>
                    <span>{v.sizeText}</span>
                    {v.variantCount > 1 && (
                      <span className="hls-badge muted">
                        {t('modals.confirmHls.variantsCount', { count: v.variantCount })}
                      </span>
                    )}
                    {v.incomplete && (
                      <span
                        className="hls-badge warn"
                        title={t('modals.confirmHls.incompleteTitle')}
                      >
                        {t('modals.confirmHls.incompleteBadge')}
                      </span>
                    )}
                  </div>
                </div>
              </label>
            )
          })}
        </div>

        <div className="modal-actions">
          <button
            type="button"
            className="modal-btn confirm"
            onClick={handleConfirm}
            disabled={selected.length === 0}
          >
            {selected.length > 1
              ? t('modals.confirmHls.startMultiBtn', { count: selected.length })
              : t('modals.confirmHls.startSingleBtn')}
          </button>
          <button type="button" className="modal-btn cancel" onClick={onClose}>
            {t('modals.confirmHls.cancelBtn')}
          </button>
        </div>
      </div>
    </div>
  )
}
