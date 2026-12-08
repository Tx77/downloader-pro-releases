import { useState, useEffect, useCallback, type JSX } from 'react'
import { X, AlertTriangle, FileMinus, FileX, ListX } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import './index.css'

export type DeleteMode = 'record-only' | 'record-and-file' | 'file-only'

interface ConfirmDeleteModalProps {
  isOpen: boolean
  onClose: () => void
  onConfirm: (mode: DeleteMode) => void

  taskTitle?: string
  count?: number
  isBatch?: boolean
  activeCount?: number
  allowFileOnly?: boolean
}

export function ConfirmDeleteModal({
  isOpen,
  onClose,
  onConfirm,
  taskTitle,
  count = 0,
  isBatch = false,
  activeCount = 0,
  allowFileOnly = true
}: ConfirmDeleteModalProps): JSX.Element | null {
  const { t } = useTranslation()
  const [mode, setMode] = useState<DeleteMode>('record-only')
  const [prevResetKey, setPrevResetKey] = useState('')
  const resetKey = `${isOpen}:${taskTitle ?? ''}:${count}:${isBatch}`
  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey)
    if (isOpen) setMode('record-only')
  }

  const handleConfirm = useCallback(() => onConfirm(mode), [onConfirm, mode])
  const handleClose = useCallback(() => onClose(), [onClose])

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        handleClose()
      } else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        handleConfirm()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen, handleClose, handleConfirm])

  if (!isOpen) return null

  const titleText = isBatch
    ? t('modals.confirmDelete.purgeTitle')
    : t('modals.confirmDelete.deleteTitle')
  const targetLine = isBatch
    ? t('modals.confirmDelete.batchTarget', { count })
    : t('modals.confirmDelete.singleTarget', { title: taskTitle || t('common.unknownTask') })

  const options: Array<{
    value: DeleteMode
    label: string
    hint: string
    icon: JSX.Element
    danger?: boolean
  }> = [
    {
      value: 'record-only',
      label: t('modals.confirmDelete.recordOnlyLabel'),
      hint: t('modals.confirmDelete.recordOnlyHint'),
      icon: <ListX size={15} />
    },
    {
      value: 'record-and-file',
      label: t('modals.confirmDelete.recordAndFileLabel'),
      hint: t('modals.confirmDelete.recordAndFileHint'),
      icon: <FileX size={15} />,
      danger: true
    }
  ]

  if (allowFileOnly && !isBatch) {
    options.push({
      value: 'file-only',
      label: t('modals.confirmDelete.fileOnlyLabel'),
      hint: t('modals.confirmDelete.fileOnlyHint'),
      icon: <FileMinus size={15} />
    })
  }

  const isDestructive = mode === 'record-and-file'

  return (
    <div className="modal-overlay" onClick={handleClose}>
      <div
        className={`modal-content delete-modal ${isDestructive ? 'is-danger' : ''}`}
        onClick={(e) => e.stopPropagation()}
      >
        <span className="m-reticle tl" aria-hidden="true" />
        <span className="m-reticle tr" aria-hidden="true" />
        <span className="m-reticle bl" aria-hidden="true" />
        <span className="m-reticle br" aria-hidden="true" />

        <div className="delete-header">
          <div className="delete-header-left">
            <span className="modal-code">
              <AlertTriangle size={11} style={{ verticalAlign: '-1px', marginRight: 5 }} />
              SYS.DL // {isBatch ? 'BATCH_PURGE' : 'TASK_TERMINATION'}
            </span>
            <h3 className={`delete-title ${isDestructive ? 'danger' : ''}`}>{titleText}</h3>
            <div className="delete-target" title={targetLine}>
              {targetLine}
            </div>
          </div>
          <button
            type="button"
            className="close-btn"
            onClick={handleClose}
            title={t('common.closeEsc')}
            aria-label="Close"
          >
            <X size={15} />
          </button>
        </div>

        {isBatch && activeCount > 0 && (
          <div className="delete-info-strip">
            {t('modals.confirmDelete.activeGuard', { count: activeCount })}
          </div>
        )}

        <div className="delete-mode-list">
          {options.map((opt) => {
            const isSelected = mode === opt.value
            return (
              <label
                key={opt.value}
                className={`delete-mode-item ${isSelected ? 'selected' : ''} ${
                  opt.danger ? 'danger' : ''
                }`}
              >
                <input
                  type="radio"
                  name="delete-mode"
                  checked={isSelected}
                  onChange={() => setMode(opt.value)}
                />
                <span className={`delete-radio-box ${opt.danger ? 'danger' : ''}`} aria-hidden="true">
                  {isSelected ? '■' : ''}
                </span>
                <span
                  className="delete-mode-icon"
                  style={{ color: opt.danger ? 'var(--error)' : 'var(--bone-dim)' }}
                >
                  {opt.icon}
                </span>
                <span className="delete-mode-text">
                  <span className="delete-mode-label">{opt.label}</span>
                  <span className="delete-mode-hint">{opt.hint}</span>
                </span>
              </label>
            )
          })}
        </div>

        <div className={`delete-warning-bar ${isDestructive ? 'danger' : ''}`}>
          {isDestructive
            ? t('modals.confirmDelete.warnDestructive')
            : t('modals.confirmDelete.safeNote')}
        </div>

        <div className="modal-actions">
          <button
            type="button"
            className={`modal-btn confirm ${isDestructive ? 'danger-btn' : ''}`}
            onClick={handleConfirm}
          >
            {isBatch
              ? t('modals.confirmDelete.confirmPurge')
              : t('modals.confirmDelete.confirmDelete')}
          </button>
          <button type="button" className="modal-btn cancel" onClick={handleClose}>
            {t('modals.confirmDelete.cancelBtn')}
          </button>
        </div>
      </div>
    </div>
  )
}
