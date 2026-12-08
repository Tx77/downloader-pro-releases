import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import type { UiLocale } from '../../../shared/i18n-types'
import en from './locales/en.json'
import zh from './locales/zh.json'

const LANG_STORAGE_KEY = 'downloader-pro-ui-lang'

export function detectBrowserLocale(): UiLocale {
  try {
    const nav = typeof navigator !== 'undefined' ? navigator.language || '' : ''
    if (nav.toLowerCase().startsWith('zh')) return 'zh'
  } catch {
    /* ignore */
  }
  return 'en'
}

export function getUiLanguage(): UiLocale {
  try {
    const saved = window.localStorage.getItem(LANG_STORAGE_KEY)
    if (saved === 'en' || saved === 'zh') return saved
  } catch {
    /* ignore */
  }
  return detectBrowserLocale()
}

export function hasSavedUiLanguage(): boolean {
  try {
    const saved = window.localStorage.getItem(LANG_STORAGE_KEY)
    return saved === 'en' || saved === 'zh'
  } catch {
    return false
  }
}

export function setUiLanguage(lang: UiLocale): void {
  const normalized: UiLocale = lang.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  try {
    window.localStorage.setItem(LANG_STORAGE_KEY, normalized)
  } catch {
    /* ignore */
  }
  void (async () => {
    try {
      await window.electron?.setUiLocale?.(normalized)
    } catch {
      /* ignore */
    }
    await i18n.changeLanguage(normalized)
  })()
}

void i18n.use(initReactI18next).init({
  resources: {
    en: { translation: en },
    zh: { translation: zh }
  },
  lng: getUiLanguage(),
  fallbackLng: 'en',
  interpolation: {
    escapeValue: false
  }
})

function syncBackendLocale(lang: string): void {
  try {
    const normalized: UiLocale = lang.toLowerCase().startsWith('zh') ? 'zh' : 'en'
    void window.electron?.setUiLocale?.(normalized)
  } catch {
    /* ignore */
  }
}

function installLocaleSync(): void {
  syncBackendLocale(i18n.language)
  i18n.on('languageChanged', (lang) => syncBackendLocale(lang))

  if (!hasSavedUiLanguage()) {
    void window.electron
      ?.getAppInfo?.()
      .then((info) => {
        if (info?.systemLocale && !hasSavedUiLanguage()) {
          if (info.systemLocale !== i18n.language) {
            void i18n.changeLanguage(info.systemLocale)
          }
        }
      })
      .catch(() => {})
  }
}

if (i18n.isInitialized) installLocaleSync()
else i18n.on('initialized', installLocaleSync)

export default i18n
