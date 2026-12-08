import type {
  AnalysisOutputLanguage,
  TranslationTargetLanguage,
  UiLocale
} from '../../shared/i18n-types'

export function resolveAnalysisOutputLanguage(
  requested: AnalysisOutputLanguage | undefined,
  uiLocale: UiLocale
): 'zh' | 'en' {
  if (requested === 'zh' || requested === 'en') return requested
  return uiLocale === 'zh' ? 'zh' : 'en'
}

export function resolveTranslationTargetLanguage(
  requested: TranslationTargetLanguage | undefined,
  uiLocale: UiLocale
): 'zh' | 'en' | null {
  if (requested === 'off') return null
  if (requested === 'zh' || requested === 'en') return requested
  return uiLocale === 'zh' ? 'zh' : 'en'
}

export function detectTranscriptPrimaryLanguage(text: string): 'zh' | 'en' | 'other' {
  if (!text) return 'other'
  const sample = text.slice(0, 3000).replace(/\s+/g, '')
  if (!sample) return 'other'

  const cjkCount = (sample.match(/[\p{Script=Han}]/gu) || []).length
  const latinCount = (sample.match(/[A-Za-z]/g) || []).length
  const totalLetters = (sample.match(/[\p{Letter}\p{Number}]/gu) || []).length || 1

  if (cjkCount / totalLetters > 0.45) return 'zh'
  if (latinCount / totalLetters > 0.65) return 'en'
  return 'other'
}

export function shouldSkipTranslation(
  sampleText: string,
  targetLang: 'zh' | 'en' | null
): boolean {
  if (!targetLang) return true
  const detected = detectTranscriptPrimaryLanguage(sampleText)
  if (targetLang === 'zh' && detected === 'zh') return true
  if (targetLang === 'en' && detected === 'en') return true
  return false
}
