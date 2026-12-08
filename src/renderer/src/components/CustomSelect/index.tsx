import { useState, useRef, useEffect } from 'react'
import { ChevronDown, Check } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import './index.css'

export interface SelectOption {
  value: string
  label: string
}

interface CustomSelectProps {
  value: string
  onChange: (val: any) => void
  options: SelectOption[]
  disabled?: boolean
  size?: 'sm' | 'md'
  placeholder?: string
}

export function CustomSelect({
  value,
  onChange,
  options,
  disabled = false,
  size = 'md',
  placeholder
}: CustomSelectProps) {
  const { t } = useTranslation()
  const [isOpen, setIsOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  const selectedLabel =
    options.find((o) => o.value === value)?.label || (value || placeholder || t('common.selectPlaceholder'))

  return (
    <div
      className={`custom-select-container size-${size} ${disabled ? 'disabled' : ''} ${isOpen ? 'open' : ''}`}
      ref={containerRef}
    >
      <button
        type="button"
        className="select-trigger"
        onClick={() => !disabled && setIsOpen(!isOpen)}
        disabled={disabled}
      >
        <span className="select-trigger-label">{selectedLabel}</span>
        <ChevronDown
          size={14}
          className="select-chevron"
          style={{
            transform: isOpen ? 'rotate(180deg)' : 'rotate(0deg)'
          }}
        />
      </button>

      {isOpen && !disabled && (
        <div className="select-dropdown">
          {options.map((option) => {
            const isSelected = option.value === value
            return (
              <div
                key={option.value}
                className={`select-option ${isSelected ? 'selected' : ''}`}
                onClick={() => {
                  onChange(option.value)
                  setIsOpen(false)
                }}
              >
                <span className="select-option-label">{option.label}</span>
                {isSelected && <Check size={13} className="select-option-check" />}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
