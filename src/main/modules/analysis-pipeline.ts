/**
 * 视频分析流水线 — 编排 下载→提取→转录 流程
 *
 * 策略:
 *   subtitle-first: 优先外挂字幕, 没有则下载视频做 ASR
 *   asr-only:       下载视频 → 提取音频 → 转录
 */

import { BrowserWindow, ipcMain, safeStorage } from 'electron'
import { type ChildProcess } from 'child_process'
import { basename, join, resolve as resolvePath } from 'path'
import * as fs from 'fs/promises'
import Store from 'electron-store'
import { getBinaryPath, getJsRuntimeArgs, getProxyArgsAsync } from './utils'
import { createCookieFile, cleanupCookieFile } from './cookie'
import { spawnManaged, killProcessTree } from './process-utils'
import { extractAudio } from './audio-extractor'
import { transcribe, checkWhisperDeps, formatTranscript, formatTimestampMs, groupTranscriptParagraphs, type WhisperSegment, type TranscriberResult } from './transcriber'
import { translateParagraphs } from './translator'
import { extractSubtitles, type OcrSegment } from './ocr-extractor'
import { getRuntimeConfig } from './runtime-config'
import { resolveOcrPythonPath } from './runtime-manager'
import { getUiLocale } from './locale-store'
import { L } from './main-i18n'
import {
  resolveAnalysisOutputLanguage,
  resolveTranslationTargetLanguage,
  shouldSkipTranslation
} from './language-policy'
import type {
  AnalysisOutputLanguage,
  TranslationTargetLanguage
} from '../../shared/i18n-types'
import type { WhisperModelId } from '../../shared/runtime-types'
import {
  askQuestion,
  analyzeTranscript,
  generateAnalysisArticle,
  getDefaultModel,
  testLLMConnection,
  type AnalysisResults,
  type AnalysisType,
  type AnalysisPreset,
  type ContentClassification,
  type LLMProvider,
  type LLMUsageAccumulator,
  type TranscriptSegment as AnalyzerTranscriptSegment
} from './content-analyzer'
import {
  llmConfigStore,
  scanLocalLlmModels,
  estimateLlmCost,
  type ProviderUpdatePatch
} from './llm-config'
import iconv from 'iconv-lite'

const store = new Store()

// ===== 类型 =====

export interface AnalysisRequest {
  id: string
  url: string
  savePath: string
  sessData?: string
  strategy?: 'subtitle-first' | 'asr-only' | 'ocr'
  model?: WhisperModelId
  language?: string
  llmProvider?: LLMProvider
  llmModel?: string
  llmApiKey?: string
  llmApiBase?: string
  analysisTypes?: AnalysisType[]
  analysisPreset?: AnalysisPreset
  outputLanguage?: AnalysisOutputLanguage
  translationTarget?: TranslationTargetLanguage
}

export type AnalysisStage =
  | 'checking-deps'
  | 'fetching-info'
  | 'downloading'
  | 'extracting-audio'
  | 'transcribing'
  | 'translating'
  | 'cross-validating'
  | 'analyzing'
  | 'done'

export interface AnalysisProgress {
  id: string
  stage: AnalysisStage
  percent: number
  overallPercent: number
  message: string
  /** 已耗时 (秒) */
  elapsed: number
}

export interface StageTimingItem {
  code: 'FETCH' | 'AUDIO' | 'ASR' | 'TRANSLATE' | 'LLM'
  label: string
  durationMs: number
  skipped?: boolean
}

export interface AnalysisRunMetrics {
  totalDurationMs: number
  stages: StageTimingItem[]
  llmUsage: {
    calls: number
    inputTokens: number
    outputTokens: number
    cacheHitTokens: number
    totalTokens: number
    estimatedCost: number
    currency: 'CNY' | 'USD' | 'FREE'
  }
}

export interface AnalysisResult {
  id: string
  title: string
  url: string
  subtitleSource: 'external' | 'asr' | 'ocr' | 'none'
  transcript: TranscriberResult
  /** 输出文件路径 */
  outputFiles: {
    txt: string
    json: string
    readme?: string
    analysisMd?: string
    promptMd?: string
  }
  /** 文件保存目录 */
  savePath: string
  summary?: AnalysisResults['summary']
  keyPoints?: AnalysisResults['keyPoints']
  mindMap?: AnalysisResults['mindMap']
  llmProvider?: LLMProvider
  llmModel?: string
  analysisPreset?: AnalysisPreset
  classification?: ContentClassification
  metrics?: AnalysisRunMetrics
  error?: string
}

function createUsageAccumulator(): LLMUsageAccumulator {
  return { calls: 0, inputTokens: 0, outputTokens: 0, cacheHitTokens: 0 }
}

function buildRunMetrics(
  totalDurationMs: number,
  stages: StageTimingItem[],
  provider: LLMProvider,
  model: string,
  usage: LLMUsageAccumulator
): AnalysisRunMetrics {
  const { estimatedCost, currency } = estimateLlmCost(
    provider,
    model,
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheHitTokens
  )
  return {
    totalDurationMs,
    stages,
    llmUsage: {
      calls: usage.calls,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheHitTokens: usage.cacheHitTokens,
      totalTokens: usage.inputTokens + usage.outputTokens,
      estimatedCost,
      currency
    }
  }
}

export interface ExistingTranscriptCandidate {
  path: string
  name: string
  kind: 'transcript' | 'readme'
  recommended: boolean
}

export interface ExistingAnalysisRequest {
  id: string
  folderPath: string
  transcriptPath?: string
  llmProvider?: LLMProvider
  llmModel?: string
  llmApiKey?: string
  llmApiBase?: string
  analysisTypes?: AnalysisType[]
  language?: string
  analysisPreset?: AnalysisPreset
  outputLanguage?: AnalysisOutputLanguage
  translationTarget?: TranslationTargetLanguage
}

// ===== 进程追踪 (修复取消bug: 之前只追踪yt-dlp, 漏了ffmpeg和whisper) =====

const activeTasks = new Map<string, Set<ChildProcess>>()
const completedAnalyses = new Map<string, { result: AnalysisResult; request: AnalysisRequest }>()

function registerProcess(id: string, proc: ChildProcess) {
  let set = activeTasks.get(id)
  if (!set) {
    set = new Set()
    activeTasks.set(id, set)
  }
  set.add(proc)
  proc.on('close', () => set?.delete(proc))
}

function getProcessSet(id: string): Set<ChildProcess> {
  let set = activeTasks.get(id)
  if (!set) {
    set = new Set()
    activeTasks.set(id, set)
  }
  return set
}

function getStoredApiKey(provider: LLMProvider): string {
  return llmConfigStore.resolveRuntimeCredentials(provider).apiKey
}

function migrateLegacyLlmStore(): void {
  const legacyKeys = store.get('llm.apiKeys') as Record<string, unknown> | undefined
  if (!legacyKeys || typeof legacyKeys !== 'object') return

  if (safeStorage.isEncryptionAvailable()) {
    for (const [provider, rawVal] of Object.entries(legacyKeys)) {
      const val = typeof rawVal === 'string' ? rawVal.trim() : ''
      if (!val) continue
      const pid = provider as LLMProvider
      if (!llmConfigStore.hasEncryptedOrMemoryKey(pid)) {
        llmConfigStore.update({ providerId: pid, apiKey: val })
      }
    }
  }
  store.delete('llm.apiKeys')
}

function killAllProcesses(id: string) {
  const set = activeTasks.get(id)
  if (!set) return
  for (const child of set) {
    try {
      killProcessTree(child)
    } catch {}
  }
  set.clear()
  activeTasks.delete(id)
}

function decodeOutput(buf: Buffer): string {
  if (process.platform === 'win32') return iconv.decode(buf, 'cp936')
  return buf.toString('utf8')
}

function sendProgress(mainWindow: BrowserWindow, progress: AnalysisProgress) {
  mainWindow.webContents.send('analysis-progress', progress)
}

function safeFilename(title: string): string {
  return title.replace(/[<>:"/\\|?*]/g, '_').trim().slice(0, 80)
}

function nowUTC8(): string {
  const d = new Date()
  // UTC+8
  const offset = 8 * 60
  const local = new Date(d.getTime() + (offset - d.getTimezoneOffset()) * 60000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())} ${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}`
}

async function saveAnalysisFiles(
  savePath: string,
  safeTitle: string,
  videoInfo: { title: string; url: string },
  subtitleSource: string,
  model: string,
  language: string,
  transcript: TranscriberResult
): Promise<{ txt: string; json: string; readme: string; articleDir: string }> {
  const articleDir = join(savePath, 'article', safeTitle)
  await fs.mkdir(articleDir, { recursive: true })

  const txtPath = join(articleDir, 'transcript.txt')
  const jsonPath = join(articleDir, 'transcript.json')
  const readmePath = join(articleDir, 'README.md')

  // 纯文本
  await fs.writeFile(txtPath, transcript.fullText, 'utf8')

  // JSON
  const jsonData: Record<string, unknown> = {
    title: videoInfo.title,
    url: videoInfo.url,
    analyzedAt: nowUTC8(),
    subtitleSource,
    model: `ggml-${model}.bin`,
    language,
    processingTime: transcript.processingTime,
    segmentCount: transcript.segments.length,
    fullText: transcript.fullText,
    segments: transcript.segments.map(s => ({ start: s.start, end: s.end, text: s.text }))
  }
  if (transcript.translation) {
    jsonData.translation = transcript.translation
  }
  await fs.writeFile(jsonPath, JSON.stringify(jsonData, null, 2), 'utf8')

  // README.md
  const duration = transcript.segments.length > 0
    ? formatDuration(transcript.segments[transcript.segments.length - 1].end)
    : '0:00'

  const readmeContent = [
    `# ${videoInfo.title}`,
    '',
    `- **URL**: ${videoInfo.url}`,
    `- **${L('分析时间', 'Analyzed At')}**: ${nowUTC8()} (UTC+8)`,
    `- **${L('字幕来源', 'Subtitle Source')}**: ${subtitleSource === 'external' ? L('外挂字幕', 'External Subtitles') : L('语音识别 (ASR)', 'Speech Recognition (ASR)')}`,
    `- **${L('模型', 'Model')}**: ggml-${model}.bin`,
    `- **${L('语言', 'Language')}**: ${language}`,
    `- **${L('时长', 'Duration')}**: ${duration}`,
    `- **${L('分段数', 'Segments')}**: ${transcript.segments.length}`,
    `- **${L('处理耗时', 'Processing Time')}**: ${(transcript.processingTime / 1000).toFixed(0)}s`,
    '',
    L('## 转录文本', '## Transcript'),
    '',
    transcript.fullText,
    ''
  ].join('\n')

  await fs.writeFile(readmePath, readmeContent, 'utf8')

  // 原文 Markdown（所有语言都生成）
  if (transcript.paragraphs?.length) {
    const transcriptMdPath = join(articleDir, 'transcript.md')
    const mdLines: string[] = [
      `# ${videoInfo.title}`,
      '',
      `- **${L('语言', 'Language')}**: ${language}`,
      `- **${L('分段数', 'Segments')}**: ${transcript.paragraphs.length}`,
      ...(transcript.language && transcript.language !== language ? [`- **${L('检测语言', 'Detected Language')}**: ${transcript.language}`] : []),
      '',
      '---',
      ''
    ]
    for (const para of transcript.paragraphs) {
      mdLines.push(`### [${formatTimestampMs(para.startMs)}]`)
      mdLines.push('')
      mdLines.push(para.text)
      mdLines.push('')
      mdLines.push('---')
      mdLines.push('')
    }
    await fs.writeFile(transcriptMdPath, mdLines.join('\n'), 'utf8')
  }

  // 双语对照文件（非中文 → 中文翻译时生成）
  if (transcript.translation?.paragraphs?.length && transcript.paragraphs?.length) {
    const bilingualPath = join(articleDir, 'transcript.bilingual.md')
    const bilingualLines: string[] = [
      `# ${videoInfo.title} | ${L('双语对照', 'Bilingual')}`,
      '',
      `- **${L('原文语言', 'Source Language')}**: ${transcript.language}`,
      `- **${L('翻译语言', 'Target Language')}**: ${transcript.translation.targetLanguage}`,
      `- **${L('翻译耗时', 'Translation Time')}**: ${(transcript.translation.processingTimeMs / 1000).toFixed(1)}s`,
      ...(transcript.translation.error ? [`- **${L('翻译错误', 'Translation Error')}**: ${transcript.translation.error}`] : []),
      '',
      '---',
      ''
    ]
    for (let i = 0; i < transcript.paragraphs.length; i++) {
      const para = transcript.paragraphs[i]
      const translated = transcript.translation.paragraphs[i]
      if (!translated) continue
      bilingualLines.push(`### [${formatTimestampMs(para.startMs)}]`)
      bilingualLines.push('')
      bilingualLines.push(`> ${para.text}`)
      bilingualLines.push('')
      bilingualLines.push(translated)
      bilingualLines.push('')
      bilingualLines.push('---')
      bilingualLines.push('')
    }
    await fs.writeFile(bilingualPath, bilingualLines.join('\n'), 'utf8')
  }

  return { txt: txtPath, json: jsonPath, readme: readmePath, articleDir }
}

function formatDuration(ms: number): string {
  const total = Math.floor(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

// ===== 流水线核心 =====

function toAnalyzerSegments(transcript: TranscriberResult): AnalyzerTranscriptSegment[] {
  return transcript.segments.map((segment) => ({
    start: segment.start,
    end: segment.end,
    text: segment.text
  }))
}

function formatSeconds(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}

function appendMindMapLines(lines: string[], node: NonNullable<AnalysisResults['mindMap']>, depth: number) {
  const indent = '  '.repeat(depth)
  lines.push(`${indent}- ${node.topic}`)
  for (const child of node.children || []) appendMindMapLines(lines, child, depth + 1)
}

async function appendAnalysisToReadme(readmePath: string, results: AnalysisResults) {
  const lines: string[] = []

  if (results.summary) {
    lines.push('', L('## AI 摘要', '## AI Summary'), '', results.summary.text.trim(), '')
  }

  if (results.keyPoints?.length) {
    lines.push('', L('## 关键要点', '## Key Takeaways'), '')
    for (const point of results.keyPoints) {
      lines.push(`- **[${formatSeconds(point.timestamp)}] ${point.title}**: ${point.description}`)
    }
    lines.push('')
  }

  if (results.mindMap) {
    lines.push('', L('## 思维导图', '## Mind Map'), '')
    appendMindMapLines(lines, results.mindMap, 0)
    lines.push('')
  }

  if (lines.length) await fs.appendFile(readmePath, lines.join('\n'), 'utf8')
}

async function mergeAnalysisIntoJson(
  jsonPath: string,
  results: AnalysisResults,
  provider: LLMProvider,
  llmModel: string,
  extra?: {
    analysisPreset?: AnalysisPreset
    classification?: ContentClassification
    metrics?: AnalysisRunMetrics
  }
) {
  try {
    const raw = await fs.readFile(jsonPath, 'utf8')
    const json = JSON.parse(raw)
    json.llmProvider = provider
    json.llmModel = llmModel
    json.analysis = results
    if (extra?.analysisPreset) json.analysisPreset = extra.analysisPreset
    if (extra?.classification) json.classification = extra.classification
    if (extra?.metrics) json.metrics = extra.metrics
    await fs.writeFile(jsonPath, JSON.stringify(json, null, 2), 'utf8')
  } catch {}
}

async function writeReadableAnalysisFiles(
  articleDir: string,
  title: string,
  llm: { article: string; prompt: string; provider: LLMProvider; model: string }
): Promise<{ analysisMd: string; promptMd: string }> {
  const analysisMd = join(articleDir, 'analysis.md')
  const promptMd = join(articleDir, 'analysis.prompt.md')
  const header = [
    `# ${title} | ${L('视频内容分析', 'Video Analysis')}`,
    '',
    `- **LLM Provider**: ${llm.provider}`,
    `- **LLM Model**: ${llm.model}`,
    `- **${L('生成时间', 'Generated At')}**: ${nowUTC8()} (UTC+8)`,
    '',
    '---',
    ''
  ].join('\n')

  await fs.writeFile(analysisMd, `${header}${llm.article.trim()}\n`, 'utf8')
  await fs.writeFile(promptMd, llm.prompt, 'utf8')
  return { analysisMd, promptMd }
}

async function runLlmAnalysis(
  request: AnalysisRequest,
  transcript: TranscriberResult,
  processSet: Set<ChildProcess>,
  emitProgress: (stage: AnalysisStage, percent: number, overallPercent: number, message: string) => void,
  usage?: LLMUsageAccumulator
): Promise<{ results: AnalysisResults; provider: LLMProvider; model: string; article: string; prompt: string; preset: AnalysisPreset; classification?: ContentClassification }> {
  const analysisTypes = request.analysisTypes || ['summary', 'key-points', 'mind-map']
  const provider = request.llmProvider || 'deepseek'
  const llmModel = request.llmModel || getDefaultModel(provider)

  if (!analysisTypes.length) return { results: {}, provider, model: llmModel, article: '', prompt: '', preset: 'generic' as AnalysisPreset }

  const totalTypes = analysisTypes.length
  let completedTypes = 0
  const outputLang = resolveAnalysisOutputLanguage(request.outputLanguage, getUiLocale())
  emitProgress(
    'analyzing',
    5,
    88,
    L(
      `LLM 启动 (${provider} / ${llmModel})：准备生成摘要、要点与导图...`,
      `Starting LLM (${provider} / ${llmModel}): generating summary, key points & mind map...`
    )
  )

  const results = await analyzeTranscript(
    transcript.fullText,
    toAnalyzerSegments(transcript),
    analysisTypes,
    {
      provider,
      model: llmModel,
      apiKey: request.llmApiKey || getStoredApiKey(provider),
      apiBase: request.llmApiBase,
      language: request.language || 'auto',
      outputLanguage: outputLang,
      processSet,
      usage,
      onProgress: (message) => {
        if (message.includes('完成') || message.includes('complete')) completedTypes += 0.5
        const pct = Math.min(60, Math.max(10, Math.round((completedTypes / totalTypes) * 60)))
        emitProgress('analyzing', pct, 88 + Math.round(pct * 0.08), message)
      }
    }
  )

  emitProgress(
    'analyzing',
    65,
    93,
    L(
      '深度文章 [1/2]: 正在识别内容类型并提取结构化素材笔记...',
      'Deep Article [1/2]: classifying content and extracting structured notes...'
    )
  )
  let article: { markdown: string; prompt: string; preset: Exclude<AnalysisPreset, 'auto'>; classification?: ContentClassification } | null = null
  try {
    article = await generateAnalysisArticle(
      request.url || L('已有转录文本', 'Existing Transcript'),
      transcript.fullText,
      toAnalyzerSegments(transcript),
      {
        provider,
        model: llmModel,
        apiKey: request.llmApiKey || getStoredApiKey(provider),
        apiBase: request.llmApiBase,
        language: request.language || 'auto',
        outputLanguage: outputLang,
        processSet,
        usage,
        onProgress: (message) => emitProgress('analyzing', 82, 96, message)
      },
      request.analysisPreset ?? 'auto'
    )
    emitProgress(
      'analyzing',
      100,
      99,
      L('LLM 深度分析与文章合成完成', 'LLM deep analysis & article synthesis complete')
    )
  } catch (err) {
    emitProgress(
      'analyzing',
      100,
      99,
      L(
        `文章生成失败 (摘要/要点已保留): ${(err as Error).message.slice(0, 80)}`,
        `Article generation failed (summary/key points kept): ${(err as Error).message.slice(0, 80)}`
      )
    )
  }

  return {
    results, provider, model: llmModel,
    article: article?.markdown || '',
    prompt: article?.prompt || '',
    preset: article?.preset || 'generic',
    classification: article?.classification
  }
}

function plainTextToTranscript(text: string): TranscriberResult {
  const trimmed = text.trim()

  // 如果已有段落结构（双换行），按段落拆分
  let blocks = trimmed.split(/\n{2,}/).map(b => b.trim()).filter(Boolean)

  // 如果段落太少（比如旧的扁平文本），按句末标点拆分为句子级 segments
  if (blocks.length <= 2 && trimmed.length > 2000) {
    const sentences = trimmed.split(/(?<=[。！？.!?])\s+/)
    blocks = sentences.map(s => s.trim()).filter(b => b.length > 10)
  }

  const source = blocks.length > 1 ? blocks : [trimmed]
  const segments: WhisperSegment[] = source.map((line, index) => ({
    start: index * 1000,
    end: (index + 1) * 1000,
    text: line
  }))

  return {
    fullText: trimmed,
    segments,
    language: guessLanguage(trimmed),
    processingTime: 0,
    paragraphs: groupTranscriptParagraphs(segments, { paragraphGapSec: 2.0, sentencesPerParagraph: 2 })
  }
}

/** 简单语言检测 */
function guessLanguage(text: string): string {
  const sample = text.slice(0, 1000).replace(/\s+/g, '')
  const cjk = (sample.match(/[\p{Script=Han}]/gu) || []).length
  const letters = (sample.match(/[\p{Letter}]/gu) || []).length || 1
  return cjk / letters > 0.5 ? 'zh' : 'en'
}

// ── 翻译步骤 ──

async function translateTranscriptIfNeeded(
  transcript: TranscriberResult,
  _title: string,
  llmProvider: LLMProvider | undefined,
  llmModel: string | undefined,
  llmApiKey: string | undefined,
  llmApiBase: string | undefined,
  processSet: Set<ChildProcess>,
  emitProgress: (stage: AnalysisStage, percent: number, overallPercent: number, message: string) => void,
  usage?: LLMUsageAccumulator,
  requestedTarget?: TranslationTargetLanguage
): Promise<TranscriberResult> {
  // 无段落 → 跳过
  if (!transcript.paragraphs?.length) return transcript

  const targetLang = resolveTranslationTargetLanguage(requestedTarget, getUiLocale())
  if (!targetLang) {
    emitProgress('translating', 100, 86, L('已关闭双语翻译，跳过', 'Bilingual translation disabled, skipped'))
    return transcript
  }

  const sample = transcript.paragraphs.map(p => p.text).join(' ').slice(0, 3000)
  if (shouldSkipTranslation(sample, targetLang)) {
    emitProgress(
      'translating',
      100,
      86,
      L(
        `原文与目标语言 (${targetLang}) 一致，跳过双语翻译`,
        `Source transcript already matches target language (${targetLang}), skipping translation`
      )
    )
    return transcript
  }

  // 无 LLM provider → 跳过
  const provider = llmProvider || 'deepseek'
  if (provider === 'codex-cli') {
    emitProgress(
      'translating',
      100,
      86,
      L('Codex CLI 暂不支持翻译，跳过', 'Codex CLI translation not supported, skipped')
    )
    return transcript
  }

  try {
    emitProgress(
      'translating',
      0,
      82,
      L(
        `正在调用 ${provider} 翻译 ${transcript.paragraphs.length} 个段落 (${targetLang})...`,
        `Translating ${transcript.paragraphs.length} paragraphs to ${targetLang} via ${provider}...`
      )
    )
    const result = await translateParagraphs(transcript.paragraphs, {
      sourceLanguage: transcript.language || 'auto',
      targetLanguage: targetLang,
      provider: llmProvider || 'deepseek',
      model: llmModel,
      apiKey: llmApiKey,
      apiBase: llmApiBase,
      processSet,
      usage,
      onProgress: (msg) => emitProgress('translating', 40, 84, msg)
    })
    emitProgress(
      'translating',
      100,
      86,
      L(
        `翻译完成: ${result.translations.length} 段`,
        `Translation complete: ${result.translations.length} paragraphs`
      )
    )
    // 短暂延迟避免下游 LLM 分析触发 API 限流
    await new Promise(r => setTimeout(r, 1500))

    return {
      ...transcript,
      translation: {
        targetLanguage: targetLang,
        paragraphs: result.translations,
        processingTimeMs: result.processingTimeMs
      }
    }
  } catch (err) {
    const errMsg = (err as Error).message
    emitProgress(
      'translating',
      100,
      86,
      L(`翻译失败: ${errMsg.slice(0, 100)}`, `Translation failed: ${errMsg.slice(0, 100)}`)
    )
    return {
      ...transcript,
      translation: {
        targetLanguage: targetLang,
        paragraphs: [],
        processingTimeMs: 0,
        error: errMsg
      }
    }
  }
}

function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\r\n\t]+/g, '')
    .replace(/[.,!?;:'"`~，。！？；：""''、（）()[\]{}<>《》【】|/\\_-]/g, '')
}

function charSetSimilarity(a: string, b: string): number {
  const left = new Set([...a])
  const right = new Set([...b])
  if (!left.size || !right.size) return 0
  let intersection = 0
  for (const ch of left) { if (right.has(ch)) intersection += 1 }
  return intersection / (left.size + right.size - intersection)
}

function editSimilarity(a: string, b: string): number {
  if (!a && !b) return 1
  if (!a || !b) return 0
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  const curr = new Array<number>(b.length + 1)
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length)
}

function textSimilarity(a: string, b: string): number {
  const left = normalizeForMatch(a)
  const right = normalizeForMatch(b)
  if (!left || !right) return 0
  if (left.includes(right) || right.includes(left)) {
    return Math.min(left.length, right.length) / Math.max(left.length, right.length)
  }
  return Math.max(charSetSimilarity(left, right), editSimilarity(left, right))
}

function shouldUseOcrCorrection(asrText: string, ocrText: string, score: number): boolean {
  if (score < 0.78) return false
  const asr = normalizeForMatch(asrText)
  const ocr = normalizeForMatch(ocrText)
  if (!asr || !ocr) return false
  const lengthRatio = ocr.length / asr.length
  if (lengthRatio < 0.6 || lengthRatio > 1.6) return false
  if (/https?:\/\/|www\.|\.com|\.cn|\.jp|\.html|\.co\.jp/i.test(ocrText)) return false
  if (/^@\w+/.test(ocrText.trim())) return false
  const badChars = (ocrText.match(/�|锟/g) || []).length
  if (badChars > ocrText.length * 0.1) return false
  const asrUsefulChars = (asrText.match(/[\p{Script=Han}\p{Letter}\p{Number}]/gu) || []).length
  const ocrUsefulChars = (ocrText.match(/[\p{Script=Han}\p{Letter}\p{Number}]/gu) || []).length
  return ocrUsefulChars >= asrUsefulChars
}

function crossValidate(
  asrSegments: TranscriberResult['segments'],
  ocrSegments: OcrSegment[],
  threshold = 0.5,
  windowMs = 3000
): {
  merged: TranscriberResult['segments']
  stats: { asrOnly: number; ocrOnly: number; matched: number; corrected: number }
} {
  const merged = asrSegments.map((segment) => ({ ...segment }))
  const matchedAsrIndexes = new Set<number>()
  let matched = 0; let ocrOnly = 0; let corrected = 0

  for (const ocr of ocrSegments) {
    const candidates = asrSegments
      .map((segment, index) => ({ segment, index }))
      .filter(({ segment }) => segment.end >= ocr.start - windowMs && segment.start <= ocr.end + windowMs)
    const windowText = candidates.map(({ segment }) => segment.text).join('')
    let bestScore = textSimilarity(ocr.text, windowText)
    let bestIndex = candidates[0]?.index ?? -1
    for (const candidate of candidates) {
      const score = textSimilarity(ocr.text, candidate.segment.text)
      if (score > bestScore) { bestScore = score; bestIndex = candidate.index }
    }
    if (bestScore >= threshold && bestIndex >= 0) {
      matched += 1
      matchedAsrIndexes.add(bestIndex)
      if (shouldUseOcrCorrection(merged[bestIndex].text, ocr.text, bestScore)) {
        merged[bestIndex].text = ocr.text.trim()
        corrected += 1
      }
    } else { ocrOnly += 1 }
  }
  return {
    merged,
    stats: {
      asrOnly: Math.max(0, asrSegments.length - matchedAsrIndexes.size),
      ocrOnly, matched, corrected
    }
  }
}

function isReadableTranscript(transcript: TranscriberResult): boolean {
  const text = transcript.fullText.replace(/\s+/g, '')
  if (text.length < 20 || transcript.segments.length === 0) return false
  const badChars = (text.match(/锟絻Error/g) || []).length
  if (badChars > text.length * 0.08) return false
  const readableChars = (text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Letter}\p{Number}]/gu) || []).length
  if (readableChars / text.length < 0.55) return false
  const avgSegmentLength = text.length / Math.max(transcript.segments.length, 1)
  return avgSegmentLength >= 2
}

function extractTranscriptFromReadme(content: string): string {
  const lines = content.replace(/\r/g, '').split('\n')
  const start = lines.findIndex((line) => /^##\s+/.test(line) && /(转录文本|Transcript|transcript)/i.test(line))
  if (start < 0) return ''

  const collected: string[] = []
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) break
    collected.push(lines[i])
  }
  return collected.join('\n').trim()
}

interface ReadTranscriptResult {
  text: string
  segments?: WhisperSegment[]
  language?: string
}

async function readExistingTranscript(candidatePath: string, folderPath: string): Promise<ReadTranscriptResult> {
  // 优先从 transcript.json 读取（含真实 segments + 时间戳 + 语言）
  const jsonPath = join(folderPath, 'transcript.json')
  try {
    const jsonRaw = await fs.readFile(jsonPath, 'utf8')
    const json = JSON.parse(jsonRaw)
    if (Array.isArray(json.segments) && json.segments.length > 0) {
      return {
        text: json.fullText || json.segments.map((s: any) => s.text).join(' '),
        segments: json.segments.map((s: any) => ({
          start: s.start ?? 0,
          end: s.end ?? 0,
          text: String(s.text || '').trim()
        })),
        language: json.language || undefined
      }
    }
  } catch {
    // JSON 不存在或损坏，fall through 到 txt/readme
  }

  const content = await fs.readFile(candidatePath, 'utf8')
  if (basename(candidatePath).toLowerCase() === 'readme.md') {
    const transcript = extractTranscriptFromReadme(content)
    if (!transcript) throw new Error('README.md 中没有找到”## 转录文本”或”## Transcript”段落。')
    return { text: transcript }
  }
  return { text: content.trim() }
}

async function listExistingTranscriptCandidates(folderPath: string): Promise<ExistingTranscriptCandidate[]> {
  const entries = await fs.readdir(folderPath, { withFileTypes: true })
  const files = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name))
  const exactNames: Array<{ name: string; kind: 'transcript' | 'readme' }> = [
    { name: 'transcript.txt', kind: 'transcript' },
    { name: 'transcript.md', kind: 'transcript' },
    { name: 'transcript.llm.md', kind: 'transcript' },
    { name: 'README.md', kind: 'readme' }
  ]

  return exactNames
    .filter((item) => files.has(item.name))
    .map((item, index) => ({
      path: join(folderPath, item.name),
      name: item.name,
      kind: item.kind,
      recommended: index === 0
    }))
}

async function runExistingFolderAnalysis(
  mainWindow: BrowserWindow,
  request: ExistingAnalysisRequest
): Promise<AnalysisResult> {
  const pipelineStart = Date.now()
  const emitProgress = (stage: AnalysisStage, percent: number, overallPercent: number, message: string) => {
    const elapsed = Math.floor((Date.now() - pipelineStart) / 1000)
    sendProgress(mainWindow, { id: request.id, stage, percent, overallPercent, message, elapsed })
  }

  emitProgress('fetching-info', 0, 5, L('正在读取已有转录文件...', 'Reading existing transcript files...'))
  const candidates = await listExistingTranscriptCandidates(request.folderPath)
  if (!candidates.length) {
    throw new Error(
      L(
        '未找到候选转录文件。请使用 transcript.txt、transcript.md、transcript.llm.md，或包含“## 转录文本”的 README.md。',
        'No candidate transcript found. Use transcript.txt, transcript.md, transcript.llm.md, or a README.md with "## Transcript" / "## 转录文本".'
      )
    )
  }

  const selected = request.transcriptPath
    ? candidates.find((candidate) => candidate.path === request.transcriptPath)
    : candidates[0]
  if (!selected) {
    throw new Error(L('选择的转录文件不在当前文件夹候选列表中。', 'Selected transcript file is not in this folder’s candidates.'))
  }

  const readResult = await readExistingTranscript(selected.path, request.folderPath)
  if (!readResult.text.trim()) throw new Error(L('转录文本为空，无法分析。', 'Transcript text is empty and cannot be analyzed.'))

  // 如果有 JSON 里的真实 segments，用它们；否则从纯文本生成
  const transcript: TranscriberResult = readResult.segments?.length
    ? {
        fullText: formatTranscript(readResult.segments),
        segments: readResult.segments,
        language: readResult.language || guessLanguage(readResult.text),
        processingTime: 0,
        paragraphs: groupTranscriptParagraphs(readResult.segments)
      }
    : plainTextToTranscript(readResult.text)
  const title = basename(request.folderPath)
  const readmePath = join(request.folderPath, 'README.md')
  const txtPath = selected.path
  const jsonPath = join(request.folderPath, 'analysis.json')

  emitProgress('fetching-info', 100, 10, L(`已读取 ${selected.name}`, `Loaded ${selected.name}`))
  const fetchMs = Date.now() - pipelineStart
  const usage = createUsageAccumulator()

  const transStart = Date.now()
  const translated = await translateTranscriptIfNeeded(
    transcript, title,
    request.llmProvider, request.llmModel, request.llmApiKey, request.llmApiBase,
    getProcessSet(request.id), emitProgress, usage, request.translationTarget
  )
  const translateMs = Date.now() - transStart
  const analysisRequest: AnalysisRequest = {
    id: request.id,
    url: '',
    savePath: request.folderPath,
    language: request.language || 'auto',
    llmProvider: request.llmProvider,
    llmModel: request.llmModel,
    llmApiKey: request.llmApiKey,
    llmApiBase: request.llmApiBase,
    analysisTypes: request.analysisTypes,
    analysisPreset: request.analysisPreset,
    outputLanguage: request.outputLanguage,
    translationTarget: request.translationTarget
  }
  const llmStart = Date.now()
  const llm = await runLlmAnalysis(analysisRequest, translated, getProcessSet(request.id), emitProgress, usage)
  const llmMs = Date.now() - llmStart
  const metrics = buildRunMetrics(
    Date.now() - pipelineStart,
    [
      { code: 'FETCH', label: L('读取归档', 'Load Archive'), durationMs: fetchMs },
      { code: 'AUDIO', label: L('媒体提取', 'Media'), durationMs: 0, skipped: true },
      { code: 'ASR', label: L('语音识别', 'ASR'), durationMs: 0, skipped: true },
      { code: 'TRANSLATE', label: L('双语翻译', 'Translate'), durationMs: translateMs, skipped: !translated.translation?.paragraphs?.length },
      { code: 'LLM', label: L('AI 分析', 'LLM Analysis'), durationMs: llmMs }
    ],
    llm.provider,
    llm.model,
    usage
  )

  try {
    await fs.access(readmePath)
  } catch {
    await fs.writeFile(readmePath, [`# ${title}`, '', L('## 转录文本', '## Transcript'), '', readResult.text, ''].join('\n'), 'utf8')
  }

  await appendAnalysisToReadme(readmePath, llm.results)
  const readableFiles = await writeReadableAnalysisFiles(request.folderPath, title, llm)
  await fs.writeFile(jsonPath, JSON.stringify({
    title,
    sourceFile: selected.path,
    analyzedAt: nowUTC8(),
    llmProvider: llm.provider,
    llmModel: llm.model,
    analysis: llm.results,
    translation: translated.translation,
    ...(llm.preset ? { analysisPreset: llm.preset } : {}),
    ...(llm.classification ? { classification: llm.classification } : {}),
    metrics
  }, null, 2), 'utf8')

  // 原文 Markdown（所有语言都生成）
  if (translated.paragraphs?.length) {
    const transcriptMdPath = join(request.folderPath, 'transcript.md')
    const lang = translated.language || request.language || 'unknown'
    const mdLines: string[] = [
      `# ${title}`,
      '',
      `- **${L('语言', 'Language')}**: ${lang}`,
      `- **${L('分段数', 'Segments')}**: ${translated.paragraphs.length}`,
      '',
      '---',
      ''
    ]
    for (const para of translated.paragraphs) {
      mdLines.push(`### [${formatTimestampMs(para.startMs)}]`)
      mdLines.push('')
      mdLines.push(para.text)
      mdLines.push('')
      mdLines.push('---')
      mdLines.push('')
    }
    await fs.writeFile(transcriptMdPath, mdLines.join('\n'), 'utf8')
  }

  // 生成双语对照文件（非中文 → 中文翻译时生成）
  if (translated.translation?.paragraphs?.length && translated.paragraphs?.length) {
    const bilingualPath = join(request.folderPath, 'transcript.bilingual.md')
    const bilingualLines: string[] = [
      `# ${title} | ${L('双语对照', 'Bilingual')}`,
      '',
      `- **${L('原文语言', 'Source Language')}**: ${translated.language}`,
      `- **${L('翻译语言', 'Target Language')}**: ${translated.translation.targetLanguage}`,
      `- **${L('翻译耗时', 'Translation Time')}**: ${(translated.translation.processingTimeMs / 1000).toFixed(1)}s`,
      ...(translated.translation.error ? [`- **${L('翻译错误', 'Translation Error')}**: ${translated.translation.error}`] : []),
      '',
      '---',
      ''
    ]
    for (let i = 0; i < translated.paragraphs.length; i++) {
      const para = translated.paragraphs[i]
      const translation = translated.translation.paragraphs[i]
      if (!translation) continue
      bilingualLines.push(`### [${formatTimestampMs(para.startMs)}]`)
      bilingualLines.push('')
      bilingualLines.push(`> ${para.text}`)
      bilingualLines.push('')
      bilingualLines.push(translation)
      bilingualLines.push('')
      bilingualLines.push('---')
      bilingualLines.push('')
    }
    await fs.writeFile(bilingualPath, bilingualLines.join('\n'), 'utf8')
  }

  killAllProcesses(request.id)
  emitProgress('done', 100, 100, L(`已有文本分析完成，已追加到 ${readmePath}`, `Existing transcript analysis complete; appended to ${readmePath}`))

  return {
    id: request.id,
    title,
    url: '',
    subtitleSource: 'none',
    transcript: translated,
    outputFiles: { txt: txtPath, json: jsonPath, readme: readmePath, ...readableFiles },
    savePath: request.folderPath,
    summary: llm.results.summary,
    keyPoints: llm.results.keyPoints,
    mindMap: llm.results.mindMap,
    llmProvider: llm.provider,
    llmModel: llm.model,
    analysisPreset: llm.preset,
    classification: llm.classification,
    metrics
  }
}

async function runPipeline(
  mainWindow: BrowserWindow,
  request: AnalysisRequest
): Promise<AnalysisResult> {
  const defaultModel = getRuntimeConfig().defaultWhisperModel
  const { id, url, savePath, sessData, strategy = 'subtitle-first', model = defaultModel, language = 'auto' } = request
  const pipelineStart = Date.now()
  const usage = createUsageAccumulator()

  const ensureWhisperReadyOrThrow = async () => {
    const depCheck = await checkWhisperDeps(model)
    if (!depCheck.whisperAvailable) {
      throw new Error(L('whisper-cli 未找到，请检查安装包或通过 setup-dev-bins 初始化开发二进制', 'whisper-cli not found. Check your package or run setup-dev-bins for development binaries.'))
    }
    if (!depCheck.modelAvailable) {
      throw new Error(
        `[WHISPER_MODEL_MISSING:${model}] ${L(
          `当前选择的 Whisper 模型 (${model}) 尚未下载。\n请前往「CONFIG 配置 → 组件与模型管理中心」下载或导入本地模型后再开始转录。`,
          `Selected Whisper model (${model}) is not downloaded yet.\nGo to "CONFIG → Runtime & Model Center" to download or import it before transcribing.`
        )}`
      )
    }
  }

  if (strategy === 'asr-only' || strategy === 'ocr') {
    await ensureWhisperReadyOrThrow()
  }

  const emitProgress = (stage: AnalysisStage, percent: number, overallPercent: number, message: string) => {
    const elapsed = Math.floor((Date.now() - pipelineStart) / 1000)
    sendProgress(mainWindow, { id, stage, percent, overallPercent, message, elapsed })
  }

  // 清理之前失败运行残留的临时文件
  await cleanupOrphanTempFiles(savePath)

  // === Step 1: 获取视频信息 ===
  emitProgress('fetching-info', 0, 5, L('正在获取视频信息...', 'Fetching video metadata...'))

  const cookieFilePath = createCookieFile(sessData || '')
  const proxyArgs = await getProxyArgsAsync(url)

  const videoInfo = await new Promise<{ title: string; duration: number; hasSubtitles: boolean }>((resolve, reject) => {
    const ytDlpPath = getBinaryPath('yt-dlp')
    const args = [
      url, '-J', '--no-playlist', '--rm-cache-dir',
      ...getJsRuntimeArgs(),
      '--user-agent',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      ...proxyArgs
    ]
    if (cookieFilePath) args.push('--cookies', cookieFilePath)

    const proc = spawnManaged(ytDlpPath, args)
    registerProcess(id, proc)

    let stdout = ''
    let stderr = ''

    proc.stdout?.on('data', (data: Buffer) => { stdout += data.toString() })
    proc.stderr?.on('data', (data: Buffer) => { stderr += data.toString() })

    proc.on('close', (code) => {
      cleanupCookieFile(cookieFilePath)
      if (code !== 0) return reject(new Error(L(`获取视频信息失败: ${stderr.slice(-200)}`, `Failed to fetch video info: ${stderr.slice(-200)}`)))

      try {
        const json = JSON.parse(stdout)
        const hasSubtitles = !!(
          (json.subtitles && Object.keys(json.subtitles).length > 0) ||
          (json.automatic_captions && Object.keys(json.automatic_captions).length > 0)
        )
        resolve({
          title: json.title || L('未知标题', 'Untitled Video'),
          duration: json.duration || 0,
          hasSubtitles
        })
      } catch (e) {
        reject(new Error(L(`解析视频信息失败: ${(e as Error).message}`, `Failed to parse video metadata: ${(e as Error).message}`)))
      }
    })

    proc.on('error', (err) => reject(new Error(L(`无法启动 yt-dlp: ${err.message}`, `Failed to start yt-dlp: ${err.message}`))))
  })

  const durationMin = Math.round((videoInfo.duration || 0) / 60)
  const fetchMs = Date.now() - pipelineStart
  emitProgress(
    'fetching-info',
    100,
    10,
    L(
      `视频: ${videoInfo.title} · ${durationMin}min · ${videoInfo.hasSubtitles ? '有字幕' : '无字幕'}`,
      `Video: ${videoInfo.title} · ${durationMin}min · ${videoInfo.hasSubtitles ? 'Subtitles available' : 'No subtitles'}`
    )
  )

  // === Step 2: 尝试外挂字幕 (subtitle-first 策略) ===
  let subtitleResult: TranscriberResult | null = null

  if (strategy === 'subtitle-first' && videoInfo.hasSubtitles) {
    emitProgress('downloading', 0, 15, L('检测到外挂字幕, 尝试下载...', 'External subtitles detected, attempting download...'))

    try {
      subtitleResult = await downloadAndParseSubtitles(id, url, savePath, sessData, (msg) => {
        emitProgress('downloading', 50, 20, msg)
      })

      if (subtitleResult && isReadableTranscript(subtitleResult)) {
        killAllProcesses(id)

        const transStart = Date.now()
        const translatedSub = await translateTranscriptIfNeeded(
          subtitleResult, videoInfo.title,
          request.llmProvider, request.llmModel, request.llmApiKey, request.llmApiBase,
          getProcessSet(id), emitProgress, usage, request.translationTarget
        )
        const translateMs = Date.now() - transStart

        const safeTitle = safeFilename(videoInfo.title)
        const files = await saveAnalysisFiles(savePath, safeTitle,
          { title: videoInfo.title, url },
          'external', model, language, translatedSub)
        const llmStart = Date.now()
        const llm = await runLlmAnalysis(request, translatedSub, getProcessSet(id), emitProgress, usage)
        const llmMs = Date.now() - llmStart
        await appendAnalysisToReadme(files.readme, llm.results)
        const readableFiles = await writeReadableAnalysisFiles(files.articleDir, videoInfo.title, llm)
        const metrics = buildRunMetrics(
          Date.now() - pipelineStart,
          [
            { code: 'FETCH', label: L('获取信息', 'Fetch Info'), durationMs: fetchMs },
            { code: 'AUDIO', label: L('外挂字幕', 'Subtitles'), durationMs: 0, skipped: true },
            { code: 'ASR', label: L('语音识别', 'ASR'), durationMs: 0, skipped: true },
            { code: 'TRANSLATE', label: L('双语翻译', 'Translate'), durationMs: translateMs, skipped: !translatedSub.translation?.paragraphs?.length },
            { code: 'LLM', label: L('AI 分析', 'LLM Analysis'), durationMs: llmMs }
          ],
          llm.provider,
          llm.model,
          usage
        )
        await mergeAnalysisIntoJson(files.json, llm.results, llm.provider, llm.model, { analysisPreset: llm.preset, classification: llm.classification, metrics })

        emitProgress('done', 100, 100, L(`字幕分析完成, 已保存到 article/${safeTitle}/`, `Subtitle analysis complete; saved to article/${safeTitle}/`))
        return {
          id, title: videoInfo.title, url,
          subtitleSource: 'external',
          transcript: translatedSub,
          outputFiles: { txt: files.txt, json: files.json, readme: files.readme, ...readableFiles },
          savePath: files.articleDir,
          summary: llm.results.summary,
          keyPoints: llm.results.keyPoints,
          mindMap: llm.results.mindMap,
          llmProvider: llm.provider,
          llmModel: llm.model,
          analysisPreset: llm.preset,
          classification: llm.classification,
          metrics
        }
      }
      emitProgress('downloading', 100, 25, L('外挂字幕不可用, 切换到 ASR 模式', 'External subtitles unavailable, switching to ASR mode'))
    } catch {
      emitProgress('downloading', 100, 25, L('字幕下载失败, 切换到 ASR 模式', 'Subtitle download failed, switching to ASR mode'))
    }
  }

  // === OCR cross-validation branch ===
  if (strategy === 'ocr') {
    const procSet = getProcessSet(id)
    const audioPath = join(savePath, `analysis_${id}_audio.wav`)

    // Step 3: Download video
    emitProgress('downloading', 0, 25, L('正在下载视频 (OCR模式)...', 'Downloading video (OCR mode)...'))
    const videoFilenameOcr = `analysis_${id}_video`
    const videoPathOcr = join(savePath, `${videoFilenameOcr}.mp4`)

    await new Promise<void>((resolve, reject) => {
      const ytDlpPath = getBinaryPath('yt-dlp')
      const ffmpegPath = getBinaryPath('ffmpeg')
      const cookieFile = createCookieFile(sessData || '')
      const args = [
        url, '--ffmpeg-location', ffmpegPath,
        '-o', join(savePath, `${videoFilenameOcr}.%(ext)s`),
        '-f', 'bestvideo[height<=720]+bestaudio/best[height<=720]',
        '--merge-output-format', 'mp4',
        '--no-playlist', '--rm-cache-dir', '--progress', '--newline',
        ...getJsRuntimeArgs(),
        '--user-agent',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        ...proxyArgs
      ]
      if (cookieFile) args.push('--cookies', cookieFile)
      const proc = spawnManaged(ytDlpPath, args)
      registerProcess(id, proc)
      let ocrStderr = ''
      const handleOcrDlOutput = (data: Buffer, isErr: boolean) => {
        const text = decodeOutput(data)
        if (isErr) ocrStderr = (ocrStderr + text).slice(-600)
        const lines = text.split(/[\r\n]+/)
        let lastPct: number | null = null
        for (const line of lines) {
          const m = line.match(/\[download\]\s+(\d{1,3}(?:\.\d+)?)%/)
          if (m) {
            const v = parseFloat(m[1])
            if (!isNaN(v)) lastPct = Math.min(100, Math.max(0, v))
          }
        }
        if (lastPct !== null) {
          emitProgress('downloading', Math.round(lastPct), Math.round(25 + lastPct * 0.3), L(`下载中 ${lastPct.toFixed(1)}%`, `Downloading ${lastPct.toFixed(1)}%`))
        }
      }
      proc.stdout?.on('data', (data: Buffer) => handleOcrDlOutput(data, false))
      proc.stderr?.on('data', (data: Buffer) => handleOcrDlOutput(data, true))
      proc.on('close', (code) => {
        cleanupCookieFile(cookieFile)
        code === 0 ? resolve() : reject(new Error(L(`视频下载失败, 退出码: ${code}${ocrStderr ? ', ' + ocrStderr.slice(-300) : ''}`, `Video download failed, exit code: ${code}${ocrStderr ? ', ' + ocrStderr.slice(-300) : ''}`)))
      })
      proc.on('error', (err) => reject(new Error(L(`无法启动 yt-dlp: ${err.message}`, `Failed to start yt-dlp: ${err.message}`))))
    })
    emitProgress('downloading', 100, 55, L('视频下载完成 (OCR模式)', 'Video download complete (OCR mode)'))

    // Run ASR and OCR in parallel
    emitProgress('extracting-audio', 0, 55, 'Starting ASR and OCR cross-validation...')

    const asrPromise = (async () => {
      const videoDurationSecOcr = videoInfo.duration || 0
      emitProgress('extracting-audio', 0, 55, `Extracting audio for ASR... (video ~${Math.round(videoDurationSecOcr)}s)`)
      await extractAudio(videoPathOcr, audioPath, {
        onProgress: (progress) => {
          const pct = videoDurationSecOcr > 0
            ? Math.round(Math.min(99, (progress.elapsed / videoDurationSecOcr) * 100))
            : Math.min(99, Math.round((progress.elapsed / 60) * 100))
          emitProgress('extracting-audio', pct, 55 + Math.round(pct * 0.1), `Extracting audio... ${progress.elapsed}s / ~${Math.round(videoDurationSecOcr)}s`)
        },
        processSet: procSet
      })
      emitProgress('extracting-audio', 100, 65, 'Audio extraction complete')
      emitProgress('transcribing', 0, 65, 'Running ASR for OCR verification...')
      const result = await transcribe(audioPath, {
        model, language,
        onProgress: (pct, msg) => emitProgress('transcribing', pct, 65 + (pct * 0.2), msg),
        processSet: procSet
      })
      emitProgress('transcribing', 100, 85, `ASR complete: ${result.segments.length} segments`)
      return result
    })()

    const resolvedOcrPy = await resolveOcrPythonPath()
    const ocrPromise = extractSubtitles({
      videoPath: videoPathOcr, language, fps: 1, cropBottom: true,
      pythonPath: resolvedOcrPy.path || undefined,
      onProgress: (status) => {
        emitProgress('extracting-audio', status.phasePercent, 55 + Math.round(status.phasePercent * 0.25), status.message)
      },
      processSet: procSet
    })

    const [asrResult, ocrResult] = await Promise.all([asrPromise, ocrPromise])

    emitProgress('cross-validating', 0, 85, 'Cross-validating ASR and OCR segments...')
    const validation = crossValidate(asrResult.segments, ocrResult.segments)
    const transcriptOcr: TranscriberResult = {
      fullText: formatTranscript(validation.merged),
      segments: validation.merged,
      paragraphs: groupTranscriptParagraphs(validation.merged),
      language: asrResult.language || language,
      processingTime: asrResult.processingTime + ocrResult.processingTime
    }
    emitProgress('cross-validating', 100, 82,
      `Cross-validation complete: matched ${validation.stats.matched}, corrected ${validation.stats.corrected}, discarded OCR-only ${validation.stats.ocrOnly}, kept ASR-only ${validation.stats.asrOnly}`)

    const ocrTransStart = Date.now()
    const translatedOcr = await translateTranscriptIfNeeded(
      transcriptOcr, videoInfo.title,
      request.llmProvider, request.llmModel, request.llmApiKey, request.llmApiBase,
      procSet, emitProgress, usage, request.translationTarget
    )
    const ocrTranslateMs = Date.now() - ocrTransStart

    const safeTitleOcr = safeFilename(videoInfo.title)
    const filesOcr = await saveAnalysisFiles(savePath, safeTitleOcr,
      { title: videoInfo.title, url }, 'ocr', model, language, translatedOcr)
    const ocrLlmStart = Date.now()
    const llmOcr = await runLlmAnalysis(request, translatedOcr, procSet, emitProgress, usage)
    const ocrLlmMs = Date.now() - ocrLlmStart
    await appendAnalysisToReadme(filesOcr.readme, llmOcr.results)
    const readableFilesOcr = await writeReadableAnalysisFiles(filesOcr.articleDir, videoInfo.title, llmOcr)
    const ocrMetrics = buildRunMetrics(
      Date.now() - pipelineStart,
      [
        { code: 'FETCH', label: L('获取信息', 'Fetch Info'), durationMs: fetchMs },
        { code: 'AUDIO', label: L('媒体下载', 'Media'), durationMs: Math.max(0, ocrTransStart - pipelineStart - fetchMs - (asrResult.processingTime || 0)) },
        { code: 'ASR', label: 'ASR+OCR', durationMs: asrResult.processingTime + ocrResult.processingTime },
        { code: 'TRANSLATE', label: L('双语翻译', 'Translate'), durationMs: ocrTranslateMs, skipped: !translatedOcr.translation?.paragraphs?.length },
        { code: 'LLM', label: L('AI 分析', 'LLM Analysis'), durationMs: ocrLlmMs }
      ],
      llmOcr.provider,
      llmOcr.model,
      usage
    )
    await mergeAnalysisIntoJson(filesOcr.json, llmOcr.results, llmOcr.provider, llmOcr.model, { analysisPreset: llmOcr.preset, classification: llmOcr.classification, metrics: ocrMetrics })

    try { await fs.unlink(videoPathOcr) } catch {}
    try { await fs.unlink(audioPath) } catch {}
    const entriesOcr = await fs.readdir(savePath).catch(() => [])
    for (const entry of entriesOcr) {
      if (entry.startsWith(`analysis_${id}_`)) {
        try { await fs.unlink(join(savePath, entry)) } catch {}
      }
    }

    killAllProcesses(id)
    emitProgress('done', 100, 100, `OCR cross-validated analysis complete, saved to article/${safeTitleOcr}/`)

    return {
      id, title: videoInfo.title, url,
      subtitleSource: 'ocr',
      transcript: translatedOcr,
      outputFiles: { txt: filesOcr.txt, json: filesOcr.json, readme: filesOcr.readme, ...readableFilesOcr },
      savePath: filesOcr.articleDir,
      summary: llmOcr.results.summary,
      keyPoints: llmOcr.results.keyPoints,
      mindMap: llmOcr.results.mindMap,
      llmProvider: llmOcr.provider,
      llmModel: llmOcr.model,
      analysisPreset: llmOcr.preset,
      classification: llmOcr.classification,
      metrics: ocrMetrics
    }
  }

  // === Step 3: 下载视频 ===
  await ensureWhisperReadyOrThrow()
  const mediaStart = Date.now()
  emitProgress('downloading', 0, 25, L('正在下载视频...', 'Downloading video...'))

  const videoFilename = `analysis_${id}_video`
  const videoPath = join(savePath, `${videoFilename}.mp4`)

  await new Promise<void>((resolve, reject) => {
    const ytDlpPath = getBinaryPath('yt-dlp')
    const ffmpegPath = getBinaryPath('ffmpeg')
    const cookieFile = createCookieFile(sessData || '')

    const args = [
      url, '--ffmpeg-location', ffmpegPath,
      '-o', join(savePath, `${videoFilename}.%(ext)s`),
      '-f', 'bestvideo[height<=720]+bestaudio/best[height<=720]',
      '--merge-output-format', 'mp4',
      '--no-playlist', '--rm-cache-dir', '--progress', '--newline',
      ...getJsRuntimeArgs(),
      '--user-agent',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      ...proxyArgs
    ]
    if (cookieFile) args.push('--cookies', cookieFile)

    const proc = spawnManaged(ytDlpPath, args)
    registerProcess(id, proc)

    let stderr = ''
    const handleDlOutput = (data: Buffer, isErr: boolean) => {
      const text = decodeOutput(data)
      if (isErr) stderr = (stderr + text).slice(-600)
      const lines = text.split(/[\r\n]+/)
      let lastPct: number | null = null
      for (const line of lines) {
        const m = line.match(/\[download\]\s+(\d{1,3}(?:\.\d+)?)%/)
        if (m) {
          const v = parseFloat(m[1])
          if (!isNaN(v)) lastPct = Math.min(100, Math.max(0, v))
        }
      }
      if (lastPct !== null) {
        emitProgress('downloading', Math.round(lastPct), Math.round(25 + lastPct * 0.3), L(`下载中 ${lastPct.toFixed(1)}%`, `Downloading ${lastPct.toFixed(1)}%`))
      }
    }
    proc.stdout?.on('data', (data: Buffer) => handleDlOutput(data, false))
    proc.stderr?.on('data', (data: Buffer) => handleDlOutput(data, true))

    proc.on('close', (code) => {
      cleanupCookieFile(cookieFile)
      code === 0 ? resolve() : reject(new Error(L(`视频下载失败, 退出码: ${code}${stderr ? ', ' + stderr.slice(-300) : ''}`, `Video download failed, exit code: ${code}${stderr ? ', ' + stderr.slice(-300) : ''}`)))
    })

    proc.on('error', (err) => reject(new Error(L(`无法启动 yt-dlp: ${err.message}`, `Failed to start yt-dlp: ${err.message}`))))
  })

  emitProgress('downloading', 100, 55, L('视频下载完成', 'Video download complete'))

  // === Step 4: 提取音频 ===
  const audioPath = join(savePath, `analysis_${id}_audio.wav`)

  // 获取进程集合，传给 extractAudio 以便追踪
  const procSet = getProcessSet(id)
  const videoDurationSec = videoInfo.duration || 0

  emitProgress('extracting-audio', 0, 55, L(`正在提取音频... (视频时长 ${Math.round(videoDurationSec)}s)`, `Extracting audio... (duration ~${Math.round(videoDurationSec)}s)`))

  await extractAudio(videoPath, audioPath, {
    onProgress: (progress) => {
      const pct = videoDurationSec > 0
        ? Math.round(Math.min(99, (progress.elapsed / videoDurationSec) * 100))
        : Math.min(99, Math.round((progress.elapsed / 60) * 100))
      emitProgress('extracting-audio', pct, 55 + Math.round(pct * 0.1), L(`提取音频中... ${progress.elapsed}s / ~${Math.round(videoDurationSec)}s`, `Extracting audio... ${progress.elapsed}s / ~${Math.round(videoDurationSec)}s`))
    },
    processSet: procSet  // ← 关键: 让 extractAudio 的 ffmpeg 进程可被取消
  })

  emitProgress('extracting-audio', 100, 65, L('音频提取完成', 'Audio extraction complete'))
  const mediaMs = Date.now() - mediaStart

  // === Step 5: ASR 转录 ===
  const asrStart = Date.now()
  emitProgress('transcribing', 0, 65, L('正在语音识别...', 'Transcribing speech...'))

  const transcript = await transcribe(audioPath, {
    model,
    language,
    onProgress: (pct, msg) => {
      emitProgress('transcribing', pct, 65 + (pct * 0.25), msg)
    },
    processSet: procSet  // ← 关键: 让 transcribe 的 whisper-cli 进程可被取消
  })
  const asrMs = Date.now() - asrStart

  emitProgress('transcribing', 100, 82, L(`转录完成, ${transcript.segments.length} 个片段`, `Transcription complete, ${transcript.segments.length} segments`))

  // === 翻译 ===
  const transStart = Date.now()
  const translated = await translateTranscriptIfNeeded(
    transcript, videoInfo.title,
    request.llmProvider, request.llmModel, request.llmApiKey, request.llmApiBase,
    procSet, emitProgress, usage, request.translationTarget
  )
  const translateMs = Date.now() - transStart

  // === 保存到 article/ ===
  const safeTitle = safeFilename(videoInfo.title)
  const files = await saveAnalysisFiles(savePath, safeTitle,
    { title: videoInfo.title, url },
    'asr', model, language, translated)
  const llmStart = Date.now()
  const llm = await runLlmAnalysis(request, translated, procSet, emitProgress, usage)
  const llmMs = Date.now() - llmStart
  await appendAnalysisToReadme(files.readme, llm.results)
  const readableFiles = await writeReadableAnalysisFiles(files.articleDir, videoInfo.title, llm)
  const metrics = buildRunMetrics(
    Date.now() - pipelineStart,
    [
      { code: 'FETCH', label: L('获取信息', 'Fetch Info'), durationMs: fetchMs },
      { code: 'AUDIO', label: L('下载提取', 'Media'), durationMs: mediaMs },
      { code: 'ASR', label: L('语音识别', 'ASR'), durationMs: asrMs },
      { code: 'TRANSLATE', label: L('双语翻译', 'Translate'), durationMs: translateMs, skipped: !translated.translation?.paragraphs?.length },
      { code: 'LLM', label: L('AI 分析', 'LLM Analysis'), durationMs: llmMs }
    ],
    llm.provider,
    llm.model,
    usage
  )
  await mergeAnalysisIntoJson(files.json, llm.results, llm.provider, llm.model, { analysisPreset: llm.preset, classification: llm.classification, metrics })

  // === 清理临时文件 ===
  try { await fs.unlink(videoPath) } catch {}
  try { await fs.unlink(audioPath) } catch {}
  const entries = await fs.readdir(savePath).catch(() => [])
  for (const entry of entries) {
    if (entry.startsWith(`analysis_${id}_`)) {
      try { await fs.unlink(join(savePath, entry)) } catch {}
    }
  }

  // === 完成 ===
  killAllProcesses(id)
  emitProgress('done', 100, 100, L(`分析完成, 已保存到 article/${safeTitle}/`, `Analysis complete; saved to article/${safeTitle}/`))

  return {
    id, title: videoInfo.title, url,
    subtitleSource: 'asr',
    transcript: translated,
    outputFiles: { txt: files.txt, json: files.json, readme: files.readme, ...readableFiles },
    savePath: files.articleDir,
    summary: llm.results.summary,
    keyPoints: llm.results.keyPoints,
    mindMap: llm.results.mindMap,
    llmProvider: llm.provider,
    llmModel: llm.model,
    analysisPreset: llm.preset,
    classification: llm.classification,
    metrics
  }
}

// ===== 字幕下载与解析 =====

async function downloadAndParseSubtitles(
  id: string, url: string, savePath: string, sessData: string | undefined,
  onMsg: (msg: string) => void
): Promise<TranscriberResult | null> {
  const ytDlpPath = getBinaryPath('yt-dlp')
  const cookieFile = createCookieFile(sessData || '')
  const proxyArgs = await getProxyArgsAsync(url)

  return new Promise((resolve) => {
    const subFile = join(savePath, `analysis_${id}_sub`)

    const args = [
      url, '--write-subs', '--write-auto-subs',
      '--sub-langs', 'zh.*,en.*',
      '--sub-format', 'vtt/best',
      '--skip-download',
      '-o', subFile,
      '--no-playlist', '--rm-cache-dir',
      ...proxyArgs
    ]
    if (cookieFile) args.push('--cookies', cookieFile)

    const proc = spawnManaged(ytDlpPath, args)
    registerProcess(id, proc)

    proc.on('close', async (code) => {
      cleanupCookieFile(cookieFile)
      if (code !== 0) return resolve(null)

      const entries = await fs.readdir(savePath).catch(() => [])
      const subtitleFiles = entries.filter(f =>
        f.startsWith(`analysis_${id}_sub`) && /\.(vtt|srt)$/i.test(f)
      )

      if (!subtitleFiles.length) return resolve(null)

      const subPath = join(savePath, subtitleFiles[0])
      onMsg(L(`找到字幕: ${subtitleFiles[0]}`, `Found subtitle: ${subtitleFiles[0]}`))

      const buf = await fs.readFile(subPath)
      const content = buf.toString('utf8').replace(/^\uFEFF/, '')

      const segments: Array<{ start: number; end: number; text: string }> = []
      const blocks = content
        .replace(/^\uFEFF?WEBVTT[^\n]*(?:\n|$)/, '')
        .replace(/\r/g, '')
        .split(/\n{2,}/)
        .map(b => b.trim())
        .filter(Boolean)

      for (const block of blocks) {
        const lines = block.split('\n').map(l => l.trim()).filter(Boolean).filter(l => !/^NOTE\b/.test(l))
        const timeIdx = lines.findIndex(l => l.includes('-->'))
        if (timeIdx < 0) continue

        const [startRaw, endRaw] = lines[timeIdx].split('-->').map(p => p.trim().split(/\s+/)[0])
        const text = lines.slice(timeIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim()
        if (!text) continue

        const parseVttTime = (v: string) => {
          const m = v.trim().replace(',', '.').match(/(?:(\d+):)?(\d{2}):(\d{2})(?:\.(\d{1,3}))?/)
          if (!m) return 0
          return (Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number((m[4] || '0').padEnd(3, '0').slice(0, 3))
        }

        segments.push({
          start: parseVttTime(startRaw),
          end: parseVttTime(endRaw),
          text
        })
      }

      // 从文件名提取语言代码（如 analysis_xxx_sub.zh-Hans.vtt → zh-Hans）
      const langMatch = subtitleFiles[0].match(/\.([a-z]{2,3}(?:-[A-Z][a-z]+)?)\.(?:vtt|srt)$/i)
      const detectedLang = langMatch?.[1] || 'unknown'

      // 清理所有下载的字幕文件（yt-dlp 可能下载了多个语言版本）
      for (const f of subtitleFiles) {
        try { await fs.unlink(join(savePath, f)) } catch {}
      }

      if (!segments.length) return resolve(null)

      resolve({
        fullText: formatTranscript(segments),
        segments,
        language: detectedLang,
        processingTime: 0,
        paragraphs: groupTranscriptParagraphs(segments)
      })
    })

    proc.on('error', () => resolve(null))
  })
}

// ===== 清理 =====

/** 清理之前失败运行残留的孤儿临时文件（analysis_*_video.mp4 / analysis_*_audio.wav / analysis_*_sub.*.vtt） */
async function cleanupOrphanTempFiles(savePath: string) {
  const entries = await fs.readdir(savePath).catch(() => [])
  for (const entry of entries) {
    if (/^analysis_[0-9a-f-]+_(video|audio|sub)\./.test(entry)) {
      try { await fs.unlink(join(savePath, entry)) } catch {}
    }
  }
}

async function cleanupAnalysisFiles(savePath: string, id: string) {
  const entries = await fs.readdir(savePath).catch(() => [])
  for (const entry of entries) {
    if (entry.includes(`analysis_${id}`)) {
      try { await fs.unlink(join(savePath, entry)) } catch {}
    }
  }
}

// ===== 分析历史记录扫描 / 加载 / 删除 =====

export interface AnalysisHistoryItem {
  folderPath: string
  folderName: string
  title: string
  url: string
  analyzedAt: string
  subtitleSource: 'external' | 'asr' | 'ocr' | 'none'
  llmProvider?: string
  llmModel?: string
  hasArticle: boolean
  hasBilingual: boolean
  keyPointsCount: number
  sizeBytes: number
  metrics?: AnalysisRunMetrics
}

async function getFolderSizeBytes(dirPath: string): Promise<number> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => [])
  let total = 0
  for (const e of entries) {
    if (!e.isFile()) continue
    const st = await fs.stat(join(dirPath, e.name)).catch(() => null)
    if (st) total += st.size
  }
  return total
}

async function listAnalysisHistory(savePath: string): Promise<{
  articleRoot: string
  totalBytes: number
  items: AnalysisHistoryItem[]
}> {
  const articleRoot = join(savePath, 'article')
  const entries = await fs.readdir(articleRoot, { withFileTypes: true }).catch(() => [])
  const items: AnalysisHistoryItem[] = []
  let totalBytes = 0

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const folderPath = join(articleRoot, entry.name)
    const transcriptJsonPath = join(folderPath, 'transcript.json')
    const analysisJsonPath = join(folderPath, 'analysis.json')
    const analysisMdPath = join(folderPath, 'analysis.md')
    const bilingualMdPath = join(folderPath, 'transcript.bilingual.md')

    let tJson: any = null
    let aJson: any = null
    try { tJson = JSON.parse(await fs.readFile(transcriptJsonPath, 'utf8')) } catch {}
    try { aJson = JSON.parse(await fs.readFile(analysisJsonPath, 'utf8')) } catch {}

    const hasArticle = await fs.access(analysisMdPath).then(() => true).catch(() => false)
    const hasBilingual = await fs.access(bilingualMdPath).then(() => true).catch(() => false)

    if (!tJson && !aJson && !hasArticle) continue

    const sizeBytes = await getFolderSizeBytes(folderPath)
    totalBytes += sizeBytes

    const stat = await fs.stat(folderPath).catch(() => null)
    const fallbackDate = stat ? new Date(stat.mtimeMs).toISOString().replace('T', ' ').slice(0, 19) : ''
    const mergedAnalysis = aJson?.analysis || tJson?.analysis || {}

    items.push({
      folderPath,
      folderName: entry.name,
      title: String(aJson?.title || tJson?.title || entry.name),
      url: String(tJson?.url || ''),
      analyzedAt: String(aJson?.analyzedAt || tJson?.analyzedAt || fallbackDate),
      subtitleSource: (tJson?.subtitleSource || 'none') as AnalysisHistoryItem['subtitleSource'],
      llmProvider: aJson?.llmProvider || tJson?.llmProvider,
      llmModel: aJson?.llmModel || tJson?.llmModel,
      hasArticle,
      hasBilingual: hasBilingual || Boolean(tJson?.translation?.paragraphs?.length),
      keyPointsCount: Array.isArray(mergedAnalysis?.keyPoints) ? mergedAnalysis.keyPoints.length : 0,
      sizeBytes,
      metrics: aJson?.metrics || tJson?.metrics
    })
  }

  items.sort((a, b) => (b.analyzedAt || '').localeCompare(a.analyzedAt || ''))
  return { articleRoot, totalBytes, items }
}

async function loadAnalysisHistoryItem(folderPath: string): Promise<{
  result: AnalysisResult
  articleContent: string
}> {
  const transcriptJsonPath = join(folderPath, 'transcript.json')
  const analysisJsonPath = join(folderPath, 'analysis.json')
  const analysisMdPath = join(folderPath, 'analysis.md')
  const promptMdPath = join(folderPath, 'analysis.prompt.md')
  const txtPath = join(folderPath, 'transcript.txt')
  const readmePath = join(folderPath, 'README.md')

  let tJson: any = null
  let aJson: any = null
  try { tJson = JSON.parse(await fs.readFile(transcriptJsonPath, 'utf8')) } catch {}
  try { aJson = JSON.parse(await fs.readFile(analysisJsonPath, 'utf8')) } catch {}

  const articleContent = await fs.readFile(analysisMdPath, 'utf8').catch(() => '')
  const hasPrompt = await fs.access(promptMdPath).then(() => true).catch(() => false)
  const hasReadme = await fs.access(readmePath).then(() => true).catch(() => false)
  const hasAnalysisMd = Boolean(articleContent)

  const segments: WhisperSegment[] = Array.isArray(tJson?.segments)
    ? tJson.segments.map((s: any) => ({
        start: Number(s.start || 0),
        end: Number(s.end || 0),
        text: String(s.text || '')
      }))
    : []

  const fullText = String(tJson?.fullText || (await fs.readFile(txtPath, 'utf8').catch(() => '')))
  const paragraphs = segments.length > 0 ? groupTranscriptParagraphs(segments) : undefined
  const mergedAnalysis = aJson?.analysis || tJson?.analysis || {}

  const result: AnalysisResult = {
    id: `history-${basename(folderPath)}`,
    title: String(aJson?.title || tJson?.title || basename(folderPath)),
    url: String(tJson?.url || ''),
    subtitleSource: (tJson?.subtitleSource || 'none') as AnalysisResult['subtitleSource'],
    transcript: {
      fullText,
      segments,
      language: String(tJson?.language || 'unknown'),
      processingTime: Number(tJson?.processingTime || 0),
      paragraphs,
      translation: aJson?.translation || tJson?.translation
    },
    outputFiles: {
      txt: txtPath,
      json: transcriptJsonPath,
      ...(hasReadme ? { readme: readmePath } : {}),
      ...(hasAnalysisMd ? { analysisMd: analysisMdPath } : {}),
      ...(hasPrompt ? { promptMd: promptMdPath } : {})
    },
    savePath: folderPath,
    summary: mergedAnalysis.summary,
    keyPoints: mergedAnalysis.keyPoints,
    mindMap: mergedAnalysis.mindMap,
    llmProvider: aJson?.llmProvider || tJson?.llmProvider,
    llmModel: aJson?.llmModel || tJson?.llmModel,
    analysisPreset: aJson?.analysisPreset || tJson?.analysisPreset,
    classification: aJson?.classification || tJson?.classification,
    metrics: aJson?.metrics || tJson?.metrics
  }

  return { result, articleContent }
}

// ===== IPC 处理器 =====

export function setupAnalysisHandlers(mainWindow: BrowserWindow) {
  migrateLegacyLlmStore()

  ipcMain.handle('start-analysis', async (_event, request: AnalysisRequest) => {
    try {
      const result = await runPipeline(mainWindow, request)
      if (!result.error) {
        completedAnalyses.set(request.id, { result, request })
        mainWindow.webContents.send('analysis-complete', result)
      }
      return result
    } catch (e) {
      const errorMsg = (e as Error).message
      mainWindow.webContents.send('analysis-error', { id: request.id, error: errorMsg })
      killAllProcesses(request.id)
      // 延迟让进程完全退出，避免文件被锁
      await new Promise(r => setTimeout(r, 800))
      await cleanupAnalysisFiles(request.savePath, request.id)
      return { id: request.id, error: errorMsg }
    }
  })

  ipcMain.handle('cancel-analysis', async (_event, id: string) => {
    killAllProcesses(id)
    return true
  })

  ipcMain.handle('check-analysis-deps', async (_event, model?: WhisperModelId) => {
    return checkWhisperDeps(model)
  })

  ipcMain.handle('list-analysis-history', async (_event, savePath: string) => {
    if (!savePath) return { articleRoot: '', totalBytes: 0, items: [] }
    return listAnalysisHistory(savePath)
  })

  ipcMain.handle('load-analysis-history-item', async (_event, folderPath: string) => {
    return loadAnalysisHistoryItem(folderPath)
  })

  ipcMain.handle('delete-analysis-history-item', async (_event, folderPath: string) => {
    const resolved = resolvePath(String(folderPath || '').trim())
    const segments = resolved.split(/[/\\]+/).filter(Boolean)
    const articleIdx = segments.findIndex((s) => s.toLowerCase() === 'article')
    if (articleIdx < 0 || articleIdx >= segments.length - 1) {
      throw new Error(L('仅允许删除 article 归档目录下的分析记录', 'Only items inside the article archive directory can be deleted'))
    }
    await fs.rm(resolved, { recursive: true, force: true })
    return true
  })

  ipcMain.handle('list-existing-transcripts', async (_event, folderPath: string) => {
    return listExistingTranscriptCandidates(folderPath)
  })

  ipcMain.handle('analyze-existing-folder', async (_event, request: ExistingAnalysisRequest) => {
    try {
      const result = await runExistingFolderAnalysis(mainWindow, request)
      const syntheticRequest: AnalysisRequest = {
        id: request.id,
        url: '',
        savePath: request.folderPath,
        language: request.language,
        llmProvider: request.llmProvider,
        llmModel: request.llmModel,
        llmApiKey: request.llmApiKey,
        llmApiBase: request.llmApiBase,
        analysisTypes: request.analysisTypes
      }
      completedAnalyses.set(request.id, { result, request: syntheticRequest })
      mainWindow.webContents.send('analysis-complete', result)
      return result
    } catch (e) {
      const errorMsg = (e as Error).message
      mainWindow.webContents.send('analysis-error', { id: request.id, error: errorMsg })
      killAllProcesses(request.id)
      await new Promise(r => setTimeout(r, 800))
      // 已有文件夹分析不会下载视频，但以防万一清理临时文件
      await cleanupAnalysisFiles(request.folderPath, request.id)
      return { id: request.id, error: errorMsg }
    }
  })

  ipcMain.handle('read-analysis-file', async (_event, filePath: string) => {
    try {
      const resolved = resolvePath(String(filePath || '').trim())
      if (!/\.(md|txt|json|srt|vtt)$/i.test(resolved)) {
        throw new Error(L('不支持读取该文件类型', 'Unsupported file type'))
      }
      const st = await fs.stat(resolved)
      if (!st.isFile()) {
        throw new Error(L('目标不是有效文件', 'Target is not a valid file'))
      }
      const content = await fs.readFile(resolved, 'utf8')
      return content
    } catch (e) {
      throw new Error(L(`无法读取文件: ${(e as Error).message}`, `Failed to read file: ${(e as Error).message}`))
    }
  })

  ipcMain.handle('get-llm-providers-config', async () => {
    return llmConfigStore.getPublicConfig()
  })

  ipcMain.handle('save-llm-provider-config', async (_event, patch: ProviderUpdatePatch) => {
    return llmConfigStore.update(patch)
  })

  ipcMain.handle('scan-local-llm-models', async (_event, customBaseUrl?: string) => {
    return scanLocalLlmModels(customBaseUrl)
  })

  ipcMain.handle(
    'test-llm-provider',
    async (
      _event,
      opts: { provider: LLMProvider; model?: string; apiKey?: string; apiBase?: string }
    ) => {
      return testLLMConnection(opts)
    }
  )

  ipcMain.handle('ask-question', async (_event, args: {
    analysisId: string
    question: string
    llmProvider?: LLMProvider
    llmModel?: string
    llmApiKey?: string
    llmApiBase?: string
  }) => {
    const entry = completedAnalyses.get(args.analysisId)
    if (!entry) throw new Error('Analysis result not found for this question.')

    const provider = args.llmProvider || entry.request.llmProvider || 'deepseek'
    const model = args.llmModel || entry.request.llmModel || getDefaultModel(provider)
    const response = await askQuestion(
      args.question,
      entry.result.transcript.fullText,
      toAnalyzerSegments(entry.result.transcript),
      {
        provider,
        model,
        apiKey: args.llmApiKey || entry.request.llmApiKey || getStoredApiKey(provider),
        apiBase: args.llmApiBase || entry.request.llmApiBase,
        language: entry.request.language || 'zh',
        processSet: getProcessSet(args.analysisId)
      }
    )
    return response
  })
}
