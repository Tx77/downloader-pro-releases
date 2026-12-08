import { app } from 'electron'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import type { UiLocale } from '../../shared/i18n-types'
import { atomicWriteFileSecureSync } from './secure-fs'

let cachedLocale: UiLocale | null = null

function getLocalePath(): string {
  return join(app.getPath('userData'), 'ui-locale.json')
}

export function normalizeUiLocale(raw: unknown, fallback: UiLocale = 'en'): UiLocale {
  if (typeof raw !== 'string') return fallback
  const lower = raw.trim().toLowerCase()
  if (lower.startsWith('zh')) return 'zh'
  if (lower.startsWith('en')) return 'en'
  return fallback
}

export function getSystemUiLocale(): UiLocale {
  try {
    return normalizeUiLocale(app.getLocale(), 'en')
  } catch {
    return 'en'
  }
}

export function getUiLocale(): UiLocale {
  if (cachedLocale) return cachedLocale

  const filePath = getLocalePath()
  if (existsSync(filePath)) {
    try {
      const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(raw) as { locale?: unknown }
      cachedLocale = normalizeUiLocale(parsed.locale, getSystemUiLocale())
      return cachedLocale
    } catch {
      /* fallback to system locale */
    }
  }

  cachedLocale = getSystemUiLocale()
  return cachedLocale
}

export function setUiLocale(locale: unknown): UiLocale {
  const normalized = normalizeUiLocale(locale, getSystemUiLocale())
  cachedLocale = normalized
  try {
    atomicWriteFileSecureSync(getLocalePath(), JSON.stringify({ locale: normalized }, null, 2))
  } catch {
    /* keep in-memory cache */
  }
  return normalized
}
