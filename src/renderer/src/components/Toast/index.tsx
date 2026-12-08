import { useEffect, useRef, useState, JSX } from 'react'
import { X } from 'lucide-react'
import './index.css'

export interface ToastItem {
  id: number
  message: string
  type: 'success' | 'error'
}

const DURATION_MS = 3200
const EXIT_MS = 220

function ToastCard({
  item,
  onDismiss
}: {
  item: ToastItem
  onDismiss: (id: number) => void
}): JSX.Element {
  const [closing, setClosing] = useState(false)
  const dismissedRef = useRef(false)
  const onDismissRef = useRef(onDismiss)

  useEffect(() => {
    onDismissRef.current = onDismiss
  }, [onDismiss])

  const triggerClose = () => {
    if (dismissedRef.current) return
    dismissedRef.current = true
    setClosing(true)
    setTimeout(() => onDismissRef.current(item.id), EXIT_MS)
  }

  useEffect(() => {
    const timer = setTimeout(() => {
      triggerClose()
    }, DURATION_MS)
    return () => clearTimeout(timer)
  }, [item.id])

  const isError = item.type === 'error'

  return (
    <div
      className={`m-toast-shell ${isError ? 'error' : 'success'} ${closing ? 'toast-exit' : 'toast-enter'}`}
      role="status"
      aria-live="polite"
    >
      <div className="m-toast-inner">
        <div className="m-toast-top">
          <div className="m-toast-tag">
            <span className="m-toast-led" />
            <span>{isError ? 'SYS.ALERT // ERR' : 'SYS.NOTIFY // OK'}</span>
          </div>
          <div className="m-toast-top-right">
            <span className="m-toast-hatch" aria-hidden="true" />
            <button
              type="button"
              className="m-toast-close"
              onClick={triggerClose}
              aria-label="Dismiss"
            >
              <X size={11} />
            </button>
          </div>
        </div>

        <div className="m-toast-msg">{item.message}</div>

        <div className="m-toast-timer-track" aria-hidden="true">
          <span className="m-toast-timer-bar" />
        </div>
      </div>
    </div>
  )
}

export const Toast = ({
  toasts,
  onDismiss
}: {
  toasts: ToastItem[]
  onDismiss: (id: number) => void
}): JSX.Element | null => {
  if (!toasts.length) return null

  return (
    <div className="m-toast-stack" aria-live="polite">
      {toasts.map((item) => (
        <ToastCard key={item.id} item={item} onDismiss={onDismiss} />
      ))}
    </div>
  )
}
