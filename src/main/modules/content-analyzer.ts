import { type ChildProcess } from 'child_process'
import { spawnManaged } from './process-utils'
import {
  getPreset,
  buildChunkNotesPrompt,
  buildArticlePrompt,
  buildClassificationPrompt,
  formatWordCountGuidance
} from '../prompts'
import {
  llmConfigStore,
  LLM_PROVIDER_PRESETS,
  normalizeChatEndpoint,
  type LLMProvider
} from './llm-config'
import { getUiLocale } from './locale-store'
import { L } from './main-i18n'

export type { LLMProvider }
export type AnalysisType = 'summary' | 'key-points' | 'mind-map'
export type AnalysisPreset = 'auto' | 'news' | 'knowledge' | 'opinion' | 'interview' | 'tutorial' | 'generic'

export interface ContentClassification {
  type: AnalysisPreset
  confidence: number
  reason: string
  secondaryTypes?: AnalysisPreset[]
  recommendedPreset: Exclude<AnalysisPreset, 'auto'>
}

export interface PromptPresetDefinition {
  id: Exclude<AnalysisPreset, 'auto'>
  label: string
  labelEn: string
  description: string
  descriptionEn: string
  notesSchema: string
  notesSchemaEn: string
  articleOutline: string
  articleOutlineEn: string
  qualityRules: string
  qualityRulesEn: string
}

export interface TranscriptSegment {
  start: number
  end: number
  text: string
}

export interface LLMUsageAccumulator {
  calls: number
  inputTokens: number
  outputTokens: number
  cacheHitTokens: number
}

export interface AnalyzerOptions {
  provider?: LLMProvider
  model?: string
  apiKey?: string
  apiBase?: string
  language?: string
  outputLanguage?: 'zh' | 'en'
  processSet?: Set<ChildProcess>
  onProgress?: (message: string) => void
  usage?: LLMUsageAccumulator
}

export interface SummaryResult {
  text: string
  style: 'concise' | 'detailed'
}

export interface KeyPoint {
  title: string
  description: string
  timestamp: number
  importance: 1 | 2 | 3 | 4 | 5
}

export interface MindMapNode {
  topic: string
  children: MindMapNode[]
}

export interface AnalysisResults {
  summary?: SummaryResult
  keyPoints?: KeyPoint[]
  mindMap?: MindMapNode
}

export interface ArticleAnalysisResult {
  markdown: string
  prompt: string
  preset: Exclude<AnalysisPreset, 'auto'>
  classification?: ContentClassification
}

export interface QAResponse {
  answer: string
  references: Array<{ startTime: number; endTime: number; text: string }>
}

const MAX_CHARS_PER_REQUEST = 8000
const CODEX_DEFAULT_MODEL = 'gpt-5'

export async function callLLM(
  systemPrompt: string,
  userPrompt: string,
  options: AnalyzerOptions = {},
  maxTokens = 8192
): Promise<string> {
  const provider = options.provider || 'deepseek'
  if (provider === 'codex-cli') {
    return callCodexCli(systemPrompt, userPrompt, options)
  }

  const meta = LLM_PROVIDER_PRESETS[provider] || LLM_PROVIDER_PRESETS.deepseek
  const resolved = llmConfigStore.resolveRuntimeCredentials(provider, {
    apiKey: options.apiKey,
    apiBase: options.apiBase,
    model: options.model
  })

  if (meta.requiresKey && !resolved.apiKey) {
    throw new Error(
      L(
        `${meta.label} 尚未配置 API Key，请在「MODEL STRATEGY → 配置」中填写并保存。`,
        `${meta.label} API Key is not configured. Open MODEL STRATEGY -> Config to enter and save it.`
      )
    )
  }
  if (!resolved.baseUrl) {
    throw new Error(
      L(
        `${meta.label} 尚未配置 Base URL，请检查模型策略设置。`,
        `${meta.label} Base URL is not configured. Please check MODEL STRATEGY settings.`
      )
    )
  }
  if (!resolved.model) {
    throw new Error(
      L(
        `${meta.label} 尚未选择或填写模型名称。`,
        `${meta.label} model name is missing.`
      )
    )
  }

  const isAnthropicNative =
    provider === 'claude' && resolved.baseUrl.toLowerCase().includes('api.anthropic.com')
  const endpoint = normalizeChatEndpoint(resolved.baseUrl, isAnthropicNative)

  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 120_000)

  let response: Response
  try {
    if (isAnthropicNative) {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'x-api-key': resolved.apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: resolved.model,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
          temperature: 0.2,
          max_tokens: maxTokens
        }),
        signal: controller.signal
      })
    } else {
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (resolved.apiKey) {
        headers.authorization = `Bearer ${resolved.apiKey}`
      }
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: resolved.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ],
          temperature: 0.2,
          max_tokens: maxTokens
        }),
        signal: controller.signal
      })
    }
  } catch (err) {
    clearTimeout(timeoutId)
    const msg = (err as Error).message || String(err)
    if (msg.includes('abort')) {
      throw new Error(L(`LLM API 超时 (120s): ${endpoint}`, `LLM API timeout (120s): ${endpoint}`))
    }
    throw new Error(
      L(`LLM API 网络错误 (${endpoint}): ${msg}`, `LLM API network error (${endpoint}): ${msg}`)
    )
  }
  clearTimeout(timeoutId)

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(
      L(
        `LLM API 失败 (${response.status}): ${text.slice(0, 300)}`,
        `LLM API failed (${response.status}): ${text.slice(0, 300)}`
      )
    )
  }

  const json = (await response.json()) as any
  if (options.usage) {
    options.usage.calls += 1
    if (isAnthropicNative && json.usage) {
      options.usage.inputTokens += Number(json.usage.input_tokens || 0)
      options.usage.outputTokens += Number(json.usage.output_tokens || 0)
    } else if (json.usage) {
      options.usage.inputTokens += Number(json.usage.prompt_tokens || json.usage.input_tokens || 0)
      options.usage.outputTokens += Number(
        json.usage.completion_tokens || json.usage.output_tokens || 0
      )
      options.usage.cacheHitTokens += Number(
        json.usage.prompt_cache_hit_tokens ||
          json.usage.prompt_tokens_details?.cached_tokens ||
          0
      )
    }
  }
  if (isAnthropicNative) {
    const blocks = Array.isArray(json.content) ? json.content : []
    return blocks
      .filter((b: any) => b?.type === 'text')
      .map((b: any) => String(b.text || ''))
      .join('\n')
      .trim()
  }
  return String(json.choices?.[0]?.message?.content || '').trim()
}

export async function testLLMConnection(options: {
  provider: LLMProvider
  model?: string
  apiKey?: string
  apiBase?: string
}): Promise<{ ok: boolean; latencyMs: number; message: string }> {
  const start = Date.now()
  try {
    const reply = await callLLM('Reply with OK.', 'ping', options, 16)
    return {
      ok: true,
      latencyMs: Date.now() - start,
      message: reply
        ? L(`连接成功 (${Date.now() - start}ms)`, `Connected (${Date.now() - start}ms)`)
        : L(`连接成功 (${Date.now() - start}ms)`, `Connected (${Date.now() - start}ms)`)
    }
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      message: (err as Error).message || String(err)
    }
  }
}

function callCodexCli(systemPrompt: string, userPrompt: string, options: AnalyzerOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const prompt = `${systemPrompt}\n\n${userPrompt}`
    const args = ['exec', '--skip-git-repo-check', '--model', options.model || CODEX_DEFAULT_MODEL, prompt]
    const proc = spawnManaged('codex', args, { windowsHide: true })

    options.processSet?.add(proc)

    let stdout = ''
    let stderr = ''
    proc.stdout?.on('data', (data: Buffer) => { stdout += data.toString('utf8') })
    proc.stderr?.on('data', (data: Buffer) => { stderr += data.toString('utf8') })
    proc.on('close', (code) => {
      options.processSet?.delete(proc)
      if (code === 0 && stdout.trim()) resolve(stdout.trim())
      else reject(new Error(`Codex CLI failed (${code ?? 'unknown'}): ${stderr.slice(-300)}`))
    })
    proc.on('error', (err) => {
      options.processSet?.delete(proc)
      reject(new Error(`Unable to start Codex CLI: ${err.message}`))
    })
  })
}

/**
 * 将文本按最大字符数切块，优先在段落边界处切分。
 *
 * 切分优先级:
 * 1. 段落边界 (双换行 \n\n) — 最好的切分点
 * 2. 单换行 — 次优选
 * 3. 句末标点 (。！？. ! ?) + 空格 — 兜底
 * 4. 硬切 — 最后手段
 *
 * 现在 transcript 已格式化 (段落 + 时间戳)，这个函数会尽量保持段落完整。
 */
function chunkText(text: string, maxChars = MAX_CHARS_PER_REQUEST): string[] {
  if (text.length <= maxChars) return [text]

  const chunks: string[] = []
  let cursor = 0

  while (cursor < text.length) {
    // 如果剩余部分已经小于 maxChars，直接收尾
    if (text.length - cursor <= maxChars) {
      chunks.push(text.slice(cursor).trim())
      break
    }

    const targetEnd = Math.min(cursor + maxChars, text.length)
    let breakAt: number
    let separator: string

    // Priority 1: paragraph boundary (\n\n) within range
    breakAt = text.lastIndexOf('\n\n', targetEnd)
    if (breakAt > cursor + maxChars * 0.3) {
      separator = '\n\n'
    } else {
      // Priority 2: single newline
      breakAt = text.lastIndexOf('\n', targetEnd)
      if (breakAt > cursor + maxChars * 0.5) {
        separator = '\n'
      } else {
        // Priority 3: sentence-ending punctuation
        const searchStart = cursor + Math.floor(maxChars * 0.6)
        const searchRegion = text.slice(searchStart, targetEnd)
        const punctMatch = searchRegion.match(/[。！？.!?]\s/g)
        if (punctMatch) {
          breakAt = searchStart + searchRegion.lastIndexOf(punctMatch[punctMatch.length - 1]) + 1
          separator = ' '
        } else {
          // Priority 4: hard cut
          breakAt = targetEnd
          separator = ''
        }
      }
    }

    chunks.push(text.slice(cursor, breakAt).trim())
    cursor = skipAfter(text, breakAt, separator)
  }

  return chunks.filter(Boolean)
}

/** 从 position 开始跳过指定分隔符字符，返回新的位置 */
function skipAfter(text: string, position: number, separator: string): number {
  if (!separator) return position
  let pos = position
  while (pos < text.length && separator.includes(text[pos])) {
    pos++
  }
  return pos
}

export function extractJson<T>(text: string, fallback: T): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced?.[1] || text
  const firstArray = candidate.indexOf('[')
  const firstObject = candidate.indexOf('{')
  const first = firstArray >= 0 && (firstObject < 0 || firstArray < firstObject) ? firstArray : firstObject

  if (first < 0) return fallback
  const last = candidate[first] === '[' ? candidate.lastIndexOf(']') : candidate.lastIndexOf('}')
  if (last <= first) return fallback

  try {
    return JSON.parse(candidate.slice(first, last + 1)) as T
  } catch {
    return fallback
  }
}

export function getDefaultModel(provider: LLMProvider): string {
  if (provider === 'codex-cli') return CODEX_DEFAULT_MODEL
  return LLM_PROVIDER_PRESETS[provider]?.defaultModel || 'deepseek-chat'
}

export async function generateSummary(text: string, options: AnalyzerOptions = {}): Promise<SummaryResult> {
  const outLang = options.outputLanguage || getUiLocale()
  options.onProgress?.(L('摘要生成: 正在提炼核心摘要...', 'Summary: extracting core takeaways...'))
  const chunks = chunkText(text)

  const systemPrompt = [
    'You are a professional content analyst.',
    'The input transcript may be in any language (Chinese, English, Japanese, etc).',
    outLang === 'en'
      ? 'You MUST write the entire summary in clear, natural English.'
      : 'You MUST write the entire summary in clear, natural Chinese.',
    'Return concise, factual Markdown. Preserve important names, claims, numbers, and conclusions.'
  ].join('\n')

  const partials: string[] = []
  for (let i = 0; i < chunks.length; i++) {
    options.onProgress?.(
      L(
        `摘要生成: 正在处理分块 ${i + 1}/${chunks.length}...`,
        `Summary: processing chunk ${i + 1}/${chunks.length}...`
      )
    )
    partials.push(await callLLM(systemPrompt, `Transcript chunk:\n${chunks[i]}`, options))
  }

  const summaryText = partials.length === 1
    ? partials[0]
    : await callLLM(systemPrompt, `Merge these partial summaries into one coherent final summary:\n\n${partials.join('\n\n---\n\n')}`, options)

  return {
    text: summaryText.trim(),
    style: text.length > 500 ? 'detailed' : 'concise'
  }
}

export async function extractKeyPoints(segments: TranscriptSegment[], options: AnalyzerOptions = {}): Promise<KeyPoint[]> {
  const outLang = options.outputLanguage || getUiLocale()
  options.onProgress?.(L('要点提取: 正在识别时间轴重点...', 'Key points: extracting timeline highlights...'))
  const textWithTime = segments
    .map((s) => `[${formatTime(s.start)}] ${s.text}`)
    .join('\n')

  const chunks = chunkText(textWithTime)
  const allPoints: KeyPoint[] = []

  const systemPrompt = [
    'Extract key points from a transcript with timestamps. Input may be in any language.',
    'Return only a JSON array: [{"title":"...", "description":"...", "timestamp": seconds, "importance": 1-5}].',
    outLang === 'en'
      ? 'Title and description MUST be written in English.'
      : 'Title and description MUST be written in Chinese.',
    'Use timestamps that appear in the transcript. Keep 5-10 strong points total when possible.'
  ].join('\n')

  for (let i = 0; i < chunks.length; i++) {
    options.onProgress?.(
      L(
        `要点提取: 处理分块 ${i + 1}/${chunks.length}...`,
        `Extracting key points ${i + 1}/${chunks.length}...`
      )
    )
    const response = await callLLM(systemPrompt, chunks[i], options)
    allPoints.push(...extractJson<KeyPoint[]>(response, []))
  }

  return allPoints
    .map(normalizeKeyPoint)
    .filter((point): point is KeyPoint => !!point)
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(0, 12)
}

export async function generateMindMap(text: string, options: AnalyzerOptions = {}): Promise<MindMapNode> {
  const outLang = options.outputLanguage || getUiLocale()
  options.onProgress?.(L('思维导图: 正在构建结构树...', 'Mind map: building topic hierarchy...'))
  const chunks = chunkText(text)

  const systemPrompt = [
    'Turn the transcript into a mind-map tree. Input may be in any language.',
    'Return only JSON: {"topic":"...", "children":[{"topic":"...", "children":[]}]}',
    outLang === 'en'
      ? 'All node topics MUST be in concise English. Keep depth <= 3, node topics short, and include 3-6 top-level branches.'
      : 'All node topics MUST be in concise Chinese. Keep depth <= 3, node topics short, and include 3-6 top-level branches.'
  ].join('\n')

  const fallbackTopic = outLang === 'en' ? 'Video Content' : '视频内容'
  const partialMaps: MindMapNode[] = []
  for (let i = 0; i < chunks.length; i++) {
    options.onProgress?.(
      L(
        `思维导图: 处理分块 ${i + 1}/${chunks.length}...`,
        `Generating mind map ${i + 1}/${chunks.length}...`
      )
    )
    const response = await callLLM(systemPrompt, chunks[i], options)
    partialMaps.push(normalizeMindMap(extractJson<MindMapNode>(response, { topic: fallbackTopic, children: [] })))
  }

  if (partialMaps.length === 1) return partialMaps[0]

  const merged = await callLLM(
    systemPrompt,
    `Merge these partial mind maps into one final map:\n${JSON.stringify(partialMaps, null, 2)}`,
    options
  )
  return normalizeMindMap(extractJson<MindMapNode>(merged, { topic: fallbackTopic, children: partialMaps }))
}

export async function analyzeTranscript(
  text: string,
  segments: TranscriptSegment[],
  analysisTypes: AnalysisType[],
  options: AnalyzerOptions = {}
): Promise<AnalysisResults> {
  const results: AnalysisResults = {}
  if (analysisTypes.includes('summary')) {
    results.summary = await generateSummary(text, options)
  }
  if (analysisTypes.includes('key-points')) {
    results.keyPoints = await extractKeyPoints(segments, options)
  }
  if (analysisTypes.includes('mind-map')) {
    results.mindMap = await generateMindMap(text, options)
  }
  return results
}

export async function generateAnalysisArticle(
  title: string,
  text: string,
  segments: TranscriptSegment[],
  options: AnalyzerOptions = {},
  analysisPreset: AnalysisPreset = 'auto'
): Promise<ArticleAnalysisResult> {
  const outLang = options.outputLanguage || getUiLocale()
  options.onProgress?.(L('正在确定深度分析策略...', 'Determining analysis strategy...'))

  const transcriptWithTime = segments.length
    ? segments.map((s) => `[${formatTime(s.start)}] ${s.text}`).join('\n')
    : text

  // ── Resolve preset ──
  let classification: ContentClassification | undefined
  let resolvedId: Exclude<AnalysisPreset, 'auto'>

  if (analysisPreset === 'auto') {
    options.onProgress?.(L('正在识别视频内容类型...', 'Classifying content type...'))
    classification = await classifyContentType(title, title || 'video', text, options)
    resolvedId = classification.confidence >= 0.65 ? classification.recommendedPreset : 'generic'
  } else {
    resolvedId = analysisPreset as Exclude<AnalysisPreset, 'auto'>
  }

  const preset = getPreset(resolvedId)
  const wordCountGuidance = formatWordCountGuidance(
    transcriptWithTime.length,
    segments.length || Math.floor(text.length / 200),
    outLang
  )

  // ── Chunking ──
  const TRANSCRIPT_DIRECT_THRESHOLD = 24000
  const useDirectTranscript = transcriptWithTime.length <= TRANSCRIPT_DIRECT_THRESHOLD
  const chunks = useDirectTranscript ? [transcriptWithTime] : chunkText(transcriptWithTime, MAX_CHARS_PER_REQUEST)

  // ── Stage 1: Note extraction (per chunk) ──
  const { system: noteSystemPrompt, user: noteUserPrompt } = buildChunkNotesPrompt(preset, outLang)

  const notes: string[] = []
  for (let i = 0; i < chunks.length; i++) {
    options.onProgress?.(
      L(
        `深度文章 [1/2]: 提取结构化素材笔记 ${i + 1}/${chunks.length}...`,
        `Writing article notes ${i + 1}/${chunks.length}...`
      )
    )
    const chunkMarker = chunks.length > 1
      ? outLang === 'en'
        ? `\n\n[Chunk ${i + 1}/${chunks.length}: chars ${transcriptWithTime.indexOf(chunks[i]) + 1}-${transcriptWithTime.indexOf(chunks[i]) + chunks[i].length} of ${transcriptWithTime.length}]\n`
        : `\n\n[Chunk ${i + 1}/${chunks.length}: 原文第 ${transcriptWithTime.indexOf(chunks[i]) + 1}–${transcriptWithTime.indexOf(chunks[i]) + chunks[i].length} 字符, 全文共 ${transcriptWithTime.length} 字符]\n`
      : ''
    notes.push(await callLLM(noteSystemPrompt, `${noteUserPrompt}${chunkMarker}\n\n${chunks[i]}`, options))
  }

  // ── Stage 2: Article synthesis ──
  const ARTICLE_MAX_TOKENS = 16384
  const notesText = notes.join('\n\n---\n\n')

  const { system: finalSystemPrompt, user: finalUserPrompt } = buildArticlePrompt(
    preset,
    title,
    notesText,
    wordCountGuidance,
    classification,
    outLang
  )

  options.onProgress?.(L('深度文章 [2/2]: 正在合成最终文章...', 'Synthesizing final article...'))
  const markdown = await callLLM(finalSystemPrompt, finalUserPrompt, options, ARTICLE_MAX_TOKENS)

  // ── Prompt audit file ──
  const transcriptInputDesc = useDirectTranscript
    ? `Source length ${transcriptWithTime.length} chars (<= ${TRANSCRIPT_DIRECT_THRESHOLD}, single pass).`
    : `Source length ${transcriptWithTime.length} chars, split into ${chunks.length} chunks (max ${MAX_CHARS_PER_REQUEST}).`

  const presetLabel = outLang === 'en' ? preset.labelEn : preset.label
  const presetInfo = analysisPreset === 'auto'
    ? [
        `- Requested preset: auto`,
        `- Resolved preset: ${resolvedId} (${presetLabel})`,
        `- Confidence: ${classification ? Math.round(classification.confidence * 100) + '%' : 'N/A'}`,
        `- Rationale: ${classification?.reason || 'N/A'}`,
        ...(classification?.secondaryTypes?.length ? [`- Secondary types: ${classification.secondaryTypes.join(', ')}`] : [])
      ]
    : [`- Requested preset: ${analysisPreset} (manual)`, `- Resolved preset: ${resolvedId} (${presetLabel})`]

  const noteUserPlaceholder = outLang === 'en' ? 'Transcript:' : '文本：'
  const noteUserTemplate =
    noteUserPrompt.indexOf(noteUserPlaceholder) >= 0
      ? noteUserPrompt.replace(
          noteUserPrompt.slice(noteUserPrompt.indexOf(noteUserPlaceholder)),
          '[Chunk transcript + marker inserted here]'
        )
      : noteUserPrompt

  const prompt = [
    '# LLM Analysis Prompt & Rules',
    '',
    '## Preset & Language',
    `- Output language: ${outLang}`,
    ...presetInfo,
    '',
    '## Word Count Guidance',
    `- ${wordCountGuidance}`,
    '',
    '## Input Organization',
    '',
    transcriptInputDesc,
    '- Stage 1: Structured analytical note extraction per chunk with ad/sponsor filtering.',
    '- Stage 2: Deep article synthesis following the resolved preset outline.',
    '',
    '## Stage 1 System Prompt',
    '',
    '```text',
    noteSystemPrompt,
    '```',
    '',
    '## Stage 1 User Prompt Template',
    '',
    '```text',
    noteUserTemplate,
    '```',
    '',
    '## Stage 2 System Prompt',
    '',
    '```text',
    finalSystemPrompt,
    '```',
    '',
    '## Stage 2 User Prompt Template',
    '',
    '```text',
    finalUserPrompt.replace(notesText, '[Extracted notes inserted here]'),
    '```'
  ].join('\n')

  return { markdown: markdown.trim(), prompt, preset: resolvedId, classification }
}

// ── Stage 0: Content Classification ──

const FALLBACK_CLASSIFICATION: ContentClassification = {
  type: 'generic',
  confidence: 0,
  reason: 'Classification failed or returned invalid JSON',
  recommendedPreset: 'generic'
}

export async function classifyContentType(
  title: string,
  url: string,
  transcriptText: string,
  options: AnalyzerOptions = {}
): Promise<ContentClassification> {
  const outLang = options.outputLanguage || getUiLocale()
  const excerpt = transcriptText.slice(0, 6000)
  const { system, user } = buildClassificationPrompt(title, url, excerpt, outLang)

  try {
    const response = await callLLM(system, user, options, 512)
    const parsed = extractJson<ContentClassification>(response, FALLBACK_CLASSIFICATION)
    if (!parsed || !parsed.type) return FALLBACK_CLASSIFICATION
    // Ensure recommendedPreset is set
    if (!parsed.recommendedPreset) {
      parsed.recommendedPreset = parsed.type === 'auto' ? 'generic' : parsed.type as Exclude<AnalysisPreset, 'auto'>
    }
    return parsed
  } catch {
    return FALLBACK_CLASSIFICATION
  }
}

export async function askQuestion(
  question: string,
  transcriptText: string,
  segments: TranscriptSegment[],
  options: AnalyzerOptions = {}
): Promise<QAResponse> {
  const compactSegments = segments
    .slice(0, 300)
    .map((s) => `[${formatTime(s.start)}-${formatTime(s.end)}] ${s.text}`)
    .join('\n')

  const systemPrompt = [
    'Answer questions about the video transcript.',
    'Return only JSON: {"answer":"...", "references":[{"startTime":0,"endTime":0,"text":"..."}]}.',
    'Cite only transcript segments that directly support the answer.'
  ].join('\n')

  const response = await callLLM(
    systemPrompt,
    `Question: ${question}\n\nTranscript:\n${chunkText(compactSegments || transcriptText, 12000)[0]}`,
    options
  )

  return extractJson<QAResponse>(response, { answer: response.trim(), references: [] })
}

function normalizeKeyPoint(value: any): KeyPoint | null {
  if (!value || typeof value !== 'object') return null
  const title = String(value.title || '').trim()
  const description = String(value.description || '').trim()
  if (!title || !description) return null

  const timestamp = Number(value.timestamp || 0)
  const importance = Math.min(5, Math.max(1, Number(value.importance || 3))) as 1 | 2 | 3 | 4 | 5
  return { title, description, timestamp: Number.isFinite(timestamp) ? timestamp : 0, importance }
}

function normalizeMindMap(node: any): MindMapNode {
  const fallback = L('视频内容', 'Video Content')
  const topic = String(node?.topic || fallback).trim().slice(0, 40) || fallback
  const children = Array.isArray(node?.children)
    ? node.children.slice(0, 8).map(normalizeMindMap)
    : []
  return { topic, children }
}

function formatTime(ms: number): string {
  const total = Math.floor(ms / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}
