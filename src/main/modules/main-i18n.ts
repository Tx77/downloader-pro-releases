import type { UiLocale } from '../../shared/i18n-types'
import { getUiLocale } from './locale-store'

export function L(zh: string, en: string, locale?: UiLocale): string {
  const effective = locale || getUiLocale()
  return effective === 'zh' ? zh : en
}
