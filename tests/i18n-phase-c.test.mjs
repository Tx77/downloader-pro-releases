import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Allow Node 24 native ESM loader to resolve TypeScript extensionless relative imports in src/main/**
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-zA-Z0-9]+$/.test(specifier) &&
      context.parentURL?.startsWith('file:')
    ) {
      const parentDir = dirname(fileURLToPath(context.parentURL))
      const tsCandidate = resolve(parentDir, `${specifier}.ts`)
      if (existsSync(tsCandidate)) {
        return nextResolve(pathToFileURL(tsCandidate).href, context)
      }
      const indexTsCandidate = resolve(parentDir, specifier, 'index.ts')
      if (existsSync(indexTsCandidate)) {
        return nextResolve(pathToFileURL(indexTsCandidate).href, context)
      }
    }
    return nextResolve(specifier, context)
  }
})

const {
  detectTranscriptPrimaryLanguage,
  resolveAnalysisOutputLanguage,
  resolveTranslationTargetLanguage,
  shouldSkipTranslation
} = await import('../src/main/modules/language-policy.ts')

const {
  COMMON_NOTE_TASK,
  COMMON_SYSTEM_RULES,
  buildArticlePrompt,
  buildChunkNotesPrompt,
  buildClassificationPrompt,
  formatWordCountGuidance,
  getCommonNoteTask,
  getCommonSystemRules,
  getPreset
} = await import('../src/main/prompts/index.ts')

const ROOT = process.cwd()
const CJK_RE = /[\u4e00-\u9fff]/

function flattenLocale(obj, prefix = '') {
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, flattenLocale(v, key))
    } else {
      out[key] = v
    }
  }
  return out
}

function extractPlaceholders(str) {
  return [...String(str).matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)]
    .map((m) => m[1])
    .sort()
}

test('en.json and zh.json have 100% key parity, placeholder parity, and zero CJK in en.json', () => {
  const en = JSON.parse(readFileSync(join(ROOT, 'src/renderer/src/i18n/locales/en.json'), 'utf8'))
  const zh = JSON.parse(readFileSync(join(ROOT, 'src/renderer/src/i18n/locales/zh.json'), 'utf8'))

  const flatEn = flattenLocale(en)
  const flatZh = flattenLocale(zh)

  const enKeys = Object.keys(flatEn).sort()
  const zhKeys = Object.keys(flatZh).sort()

  assert.deepEqual(enKeys, zhKeys, 'en.json and zh.json keys must match 1:1')
  assert.ok(enKeys.length > 200, `Expected rich dictionary, got ${enKeys.length} keys`)

  for (const key of enKeys) {
    assert.equal(typeof flatEn[key], 'string', `en.${key} must be string`)
    assert.equal(typeof flatZh[key], 'string', `zh.${key} must be string`)
    assert.ok(flatEn[key].trim().length > 0, `en.${key} must be non-empty`)
    assert.ok(flatZh[key].trim().length > 0, `zh.${key} must be non-empty`)
    assert.equal(CJK_RE.test(flatEn[key]), false, `en.${key} must not contain CJK characters: ${flatEn[key]}`)
    assert.deepEqual(
      extractPlaceholders(flatEn[key]),
      extractPlaceholders(flatZh[key]),
      `Placeholder mismatch at ${key}`
    )
  }
})

test('language-policy resolves outputLanguage, translationTarget, and skips same-language translation', () => {
  assert.equal(resolveAnalysisOutputLanguage('auto', 'en'), 'en')
  assert.equal(resolveAnalysisOutputLanguage('auto', 'zh'), 'zh')
  assert.equal(resolveAnalysisOutputLanguage('zh', 'en'), 'zh')
  assert.equal(resolveAnalysisOutputLanguage('en', 'zh'), 'en')

  assert.equal(resolveTranslationTargetLanguage('auto', 'en'), 'en')
  assert.equal(resolveTranslationTargetLanguage('auto', 'zh'), 'zh')
  assert.equal(resolveTranslationTargetLanguage('off', 'en'), null)
  assert.equal(resolveTranslationTargetLanguage('zh', 'en'), 'zh')
  assert.equal(resolveTranslationTargetLanguage('en', 'zh'), 'en')

  const enSample = 'In this tutorial we walk through building a cross platform desktop app with Electron and TypeScript.'
  const zhSample = '今天我们一起从零开始构建一个支持跨平台运行的桌面客户端应用程序并验证完整工作流程。'

  assert.equal(detectTranscriptPrimaryLanguage(enSample), 'en')
  assert.equal(detectTranscriptPrimaryLanguage(zhSample), 'zh')

  // Skip when source language equals target language
  assert.equal(shouldSkipTranslation(enSample, 'en'), true)
  assert.equal(shouldSkipTranslation(zhSample, 'zh'), true)
  assert.equal(shouldSkipTranslation(enSample, null), true)
  assert.equal(shouldSkipTranslation(zhSample, null), true)

  // Translate when source language differs from target language
  assert.equal(shouldSkipTranslation(enSample, 'zh'), false)
  assert.equal(shouldSkipTranslation(zhSample, 'en'), false)
})

test('English prompts contain zero CJK across all 6 presets and remove Bilibili slang', () => {
  const presetIds = ['generic', 'news', 'knowledge', 'opinion', 'interview', 'tutorial']
  const guidanceEn = formatWordCountGuidance(8000, 12, 'en')
  assert.equal(CJK_RE.test(guidanceEn), false, 'English word count guidance must not contain CJK')

  const clsEn = buildClassificationPrompt('Electron Packaging Walkthrough', 'https://example.com/v', 'Step by step guide', 'en')
  assert.equal(CJK_RE.test(clsEn.system), false)
  assert.equal(CJK_RE.test(clsEn.user), false)

  for (const id of presetIds) {
    const preset = getPreset(id)
    const notesPrompt = buildChunkNotesPrompt(preset, 'en')
    const articlePrompt = buildArticlePrompt(
      preset,
      'Sample Tech Talk',
      'Core thesis and benchmark figures from the talk.',
      guidanceEn,
      { type: id, confidence: 0.9, reason: 'Matched test fixture' },
      'en'
    )

    assert.equal(CJK_RE.test(notesPrompt.system), false, `${id} chunk system (en) contains CJK`)
    assert.equal(CJK_RE.test(notesPrompt.user), false, `${id} chunk user (en) contains CJK`)
    assert.equal(CJK_RE.test(articlePrompt.system), false, `${id} article system (en) contains CJK`)
    assert.equal(CJK_RE.test(articlePrompt.user), false, `${id} article user (en) contains CJK`)
  }

  for (const text of [
    COMMON_SYSTEM_RULES,
    getCommonSystemRules('en'),
    COMMON_NOTE_TASK,
    getCommonNoteTask('en')
  ]) {
    assert.equal(typeof text, 'string')
    assert.equal(text.includes('恰饭'), false, 'Bilibili slang "恰饭" must be removed')
    assert.equal(text.includes('三连'), false, 'Bilibili slang "三连" must be removed')
    assert.equal(text.includes('UP主'), false, 'Bilibili slang "UP主" must be removed')
  }
})
