/**
 * ASR 转录模块 — 使用 whisper.cpp 进行语音转文字
 * 依赖: whisper-cli.exe + 模型文件 (resources/bin/models/)
 */

import { type ChildProcess } from 'child_process'
import * as fs from 'fs/promises'
import * as os from 'os'
import { delimiter, dirname } from 'path'
import type { WhisperEngineStatus, WhisperModelId } from '../../shared/runtime-types'
import { spawnManaged } from './process-utils'
import { getRuntimeConfig } from './runtime-config'
import { resolveWhisperBinaries, resolveWhisperModelPath } from './runtime-manager'
import { shouldFallbackToCpu } from './whisper-policy'
import { L } from './main-i18n'
import iconv from 'iconv-lite'

// ===== 类型 =====

export interface TranscriberOptions {
  model?: WhisperModelId
  language?: string
  onProgress?: (percent: number, message: string) => void
  /** 收集子进程的 Set，用于外部取消 */
  processSet?: Set<ChildProcess>
}

export interface WhisperSegment {
  start: number    // 毫秒
  end: number      // 毫秒
  text: string
}

export interface TranscriptParagraph {
  startMs: number       // 段落起始毫秒
  endMs: number         // 段落结束毫秒
  text: string           // 段内 segments 拼接后的文本 (无时间戳前缀)
}

export interface TranscriptTranslation {
  targetLanguage: string
  paragraphs: string[]   // 与 paragraph[] 一一对应
  processingTimeMs: number
  error?: string
}

export interface TranscriberResult {
  fullText: string
  segments: WhisperSegment[]
  language: string
  processingTime: number
  paragraphs?: TranscriptParagraph[]
  translation?: TranscriptTranslation
}

// ===== 转录文本格式化 =====

export interface FormatTranscriptOptions {
  /**
   * 相邻 segment 间隔超过此值(秒)视为段落边界。
   * 默认 2.0s — 说话中的自然停顿。
   * 对于字幕来源(无真实停顿间隔), 可设为 Infinity 以禁用段落分割。
   */
  paragraphGapSec?: number
  /** 是否在段落开头插入时间戳, 默认 true */
  timestamps?: boolean
  /**
   * 句末标点触发段落边界的最小句子数。
   * 当 segment gap 不足以分段时（字幕常见），每积累 N 个句子后遇句末标点就分段。
   * 默认 2 — 大约 2-3 句话一个段落。
   */
  sentencesPerParagraph?: number
}

/** 段落内至少要有这么多句末标点才允许句末分段（防开头就断） */
const MIN_SENTENCE_BREAK_COUNT = 1

const SENTENCE_END_RE = /[。！？.!?]$/

/**
 * 将 segments 按时间间隔 + 句末标点分组为段落数组。
 *
 * 双策略自动适应：
 * - 对话/ASR（gap 大）→ 段落边界由时间间隔决定
 * - 字幕（gap 近零）→ 段落边界由句末标点决定（每 N 句分段）
 */
export function groupTranscriptParagraphs(
  segments: WhisperSegment[],
  options: FormatTranscriptOptions = {}
): TranscriptParagraph[] {
  const { paragraphGapSec = 2.0, sentencesPerParagraph = 2 } = options

  if (!segments.length) return []

  const paragraphs: TranscriptParagraph[] = []
  let currentSegs: WhisperSegment[] = []
  let sentenceEndCount = 0

  function flushParagraph() {
    if (currentSegs.length > 0) {
      paragraphs.push({
        startMs: currentSegs[0].start,
        endMs: currentSegs[currentSegs.length - 1].end,
        text: currentSegs.map(s => s.text).join(' ')
      })
    }
    currentSegs = []
    sentenceEndCount = 0
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const prevSeg = i > 0 ? segments[i - 1] : null
    const gap = prevSeg ? (seg.start - prevSeg.end) / 1000 : Infinity

    if (gap > paragraphGapSec) {
      flushParagraph()
      currentSegs = [seg]
      if (SENTENCE_END_RE.test(seg.text)) sentenceEndCount++
      continue
    }

    if (
      sentencesPerParagraph > 0 &&
      sentenceEndCount >= MIN_SENTENCE_BREAK_COUNT &&
      sentenceEndCount >= sentencesPerParagraph &&
      SENTENCE_END_RE.test(seg.text)
    ) {
      currentSegs.push(seg)
      flushParagraph()
      continue
    }

    currentSegs.push(seg)
    if (SENTENCE_END_RE.test(seg.text)) sentenceEndCount++
  }

  flushParagraph()
  return paragraphs
}

/**
 * 将 whisper/subtitle 的平铺 segments 格式化为有段落结构的可读文本。
 *
 * 内部调用 groupTranscriptParagraphs() 后 join。
 */
export function formatTranscript(
  segments: WhisperSegment[],
  options: FormatTranscriptOptions = {}
): string {
  const { timestamps = true } = options
  const paragraphs = groupTranscriptParagraphs(segments, options)
  return paragraphs
    .map(p => timestamps ? `[${formatTimestampMs(p.startMs)}] ${p.text}` : p.text)
    .join('\n\n')
}

/** 毫秒 → HH:MM:SS / MM:SS 字符串 */
export function formatTimestampMs(ms: number): string {
  const total = Math.floor(ms / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}

// ===== 转写 =====

async function runWhisperCliAttempt(params: {
  exePath: string
  modelPath: string
  audioPath: string
  language: string
  threads: number
  onProgress?: (percent: number, message: string) => void
  processSet?: Set<ChildProcess>
}): Promise<{ segments: WhisperSegment[]; language: string; stdout: string }> {
  const { exePath, modelPath, audioPath, language, threads, onProgress, processSet } = params
  const exeDir = dirname(exePath)
  const jsonPath = audioPath + '.json'

  return new Promise((resolve, reject) => {
    const args = [
      '-m', modelPath,
      '-f', audioPath,
      '-l', language,
      '-t', String(threads),
      '-p', '1',
      '-oj',
      '-ojf',
      '--print-progress',
      '--no-timestamps'
    ]

    const proc: ChildProcess = spawnManaged(exePath, args, {
      cwd: exeDir,
      env: {
        ...process.env,
        PATH: `${exeDir}${delimiter}${process.env.PATH || ''}`
      }
    })
    processSet?.add(proc)
    let stdout = ''
    let stderr = ''

    proc.stdout?.on('data', (data: Buffer) => {
      stdout += data.toString()
    })

    proc.stderr?.on('data', (data: Buffer) => {
      const text = decodeOutput(data)
      stderr += text

      const match = text.match(/progress\s*=\s*(\d+)%/)
      if (match) {
        const pct = parseInt(match[1])
        onProgress?.(pct, L(`转录中... ${pct}%`, `Transcribing... ${pct}%`))
      }
    })

    proc.on('close', async (code, signal) => {
      processSet?.delete(proc)
      const wasCanceled = Boolean(signal)
      if (code !== 0) {
        try { await fs.unlink(jsonPath) } catch {}
        const errors = stderr.split('\n').filter(l => l.trim()).slice(-5)
        const err = new Error(
          L(
            `whisper 转录失败:\n${errors.join('\n') || `退出码 ${code}`}`,
            `whisper transcription failed:\n${errors.join('\n') || `exit code ${code}`}`
          )
        ) as Error & {
          exitCode?: number | null
          stderr?: string
          wasCanceled?: boolean
        }
        err.exitCode = code
        err.stderr = stderr
        err.wasCanceled = wasCanceled
        return reject(err)
      }

      try {
        const jsonRaw = await fs.readFile(jsonPath, 'utf8')
        const json = JSON.parse(jsonRaw)
        const segments: WhisperSegment[] = (json.transcription || []).map((seg: any) => ({
          start: parseTimestamp(seg.timestamps?.from || seg.offsets?.from || 0),
          end: parseTimestamp(seg.timestamps?.to || seg.offsets?.to || 0),
          text: (seg.text || '').trim()
        }))
        const detectedLanguage = json.result?.language || language
        try { await fs.unlink(jsonPath) } catch {}
        resolve({ segments, language: detectedLanguage, stdout })
      } catch (e) {
        try { await fs.unlink(jsonPath) } catch {}
        const stdoutTail = stdout.slice(-200).replace(/\s+/g, ' ').trim()
        reject(new Error(
          L(
            `whisper 输出解析失败: ${(e as Error).message}\nJSON 文件: ${jsonPath}\nstdout 尾部: ${stdoutTail || '(空)'}`,
            `Failed to parse whisper output: ${(e as Error).message}\nJSON: ${jsonPath}\nstdout tail: ${stdoutTail || '(empty)'}`
          )
        ))
      }
    })

    proc.on('error', (err) => {
      processSet?.delete(proc)
      const wrapped = new Error(
        L(`无法启动 whisper-cli: ${err.message}`, `Failed to launch whisper-cli: ${err.message}`)
      ) as Error & {
        exitCode?: number | null
        stderr?: string
        wasCanceled?: boolean
      }
      wrapped.exitCode = -1
      wrapped.stderr = err.message
      wrapped.wasCanceled = false
      reject(wrapped)
    })
  })
}

export async function transcribe(
  audioPath: string,
  options: TranscriberOptions = {}
): Promise<TranscriberResult> {
  const cfg = getRuntimeConfig()
  const { model = cfg.defaultWhisperModel, language = 'auto', onProgress, processSet } = options

  const bins = resolveWhisperBinaries()
  const modelResolved = resolveWhisperModelPath(model)

  if (!bins.cpuPath && !bins.gpuPath) {
    throw new Error(
      L(
        'whisper-cli 未找到，请检查安装包完整性或通过 setup-dev-bins 初始化开发二进制',
        'whisper-cli not found; check installation or run setup-dev-bins for dev binaries'
      )
    )
  }

  if (!modelResolved.path) {
    const expectedDir = dirname(modelResolved.expectedPath)
    try { await fs.mkdir(expectedDir, { recursive: true }) } catch {}
    throw new Error(
      L(
        `[WHISPER_MODEL_MISSING:${model}] 未找到 Whisper 模型文件: ggml-${model}.bin\n当前目录: ${expectedDir}\n请前往「CONFIG 配置 → 组件与模型管理中心」一键下载或导入本地模型。`,
        `[WHISPER_MODEL_MISSING:${model}] Whisper model file missing: ggml-${model}.bin\nDirectory: ${expectedDir}\nOpen CONFIG -> Runtime & Model Center to download or import a local model.`
      )
    )
  }

  const modelPath = modelResolved.path
  const startTime = Date.now()
  onProgress?.(0, L('正在加载模型...', 'Loading Whisper model...'))

  // 自动检测 CPU 核心数，避免在低核心数笔记本上拉起过多线程导致内存争抢
  const cpuCores = os.cpus().length
  const threads = Math.max(2, Math.min(8, Math.floor(cpuCores / 2)))

  const preferGpu =
    process.platform === 'darwin'
      ? Boolean(bins.gpuPath)
      : bins.preference === 'auto' && Boolean(bins.gpuPath)

  const primaryExe = preferGpu && bins.gpuPath ? bins.gpuPath : (bins.cpuPath || bins.gpuPath)!
  const fallbackCpuExe =
    process.platform === 'win32' &&
    preferGpu &&
    bins.cpuPath &&
    bins.cpuPath !== primaryExe
      ? bins.cpuPath
      : null

  let output: { segments: WhisperSegment[]; language: string; stdout: string }
  try {
    output = await runWhisperCliAttempt({
      exePath: primaryExe,
      modelPath,
      audioPath,
      language,
      threads,
      onProgress,
      processSet
    })
  } catch (err) {
    const typedErr = err as Error & { exitCode?: number | null; stderr?: string; wasCanceled?: boolean }
    const canceled = Boolean(typedErr.wasCanceled)
    if (
      fallbackCpuExe &&
      shouldFallbackToCpu(typedErr.exitCode ?? -1, typedErr.stderr || typedErr.message, canceled)
    ) {
      onProgress?.(
        0,
        L(
          'Vulkan GPU 引擎初始化或运行失败，正在自动回退至 CPU 引擎...',
          'Vulkan GPU engine failed to initialize/run; falling back to CPU engine...'
        )
      )
      output = await runWhisperCliAttempt({
        exePath: fallbackCpuExe,
        modelPath,
        audioPath,
        language,
        threads,
        onProgress,
        processSet
      })
    } else {
      throw err
    }
  }

  const processingTime = Date.now() - startTime
  onProgress?.(100, L('转录完成', 'Transcription complete'))

  return {
    fullText: formatTranscript(output.segments),
    segments: output.segments,
    language: output.language,
    processingTime,
    paragraphs: groupTranscriptParagraphs(output.segments)
  }
}

// ===== 检查依赖 =====

export async function checkWhisperDeps(model?: WhisperModelId): Promise<{
  whisperAvailable: boolean
  modelAvailable: boolean
  modelPath: string
  model: WhisperModelId
  effectiveBackend: WhisperEngineStatus['effectiveBackend']
  recommendedModel: WhisperModelId
}> {
  const cfg = getRuntimeConfig()
  const targetModel = model || cfg.defaultWhisperModel
  const bins = resolveWhisperBinaries()
  const resolved = resolveWhisperModelPath(targetModel)

  let effectiveBackend: WhisperEngineStatus['effectiveBackend'] = 'missing'
  if (process.platform === 'darwin') {
    effectiveBackend = bins.gpuPath ? 'metal' : 'missing'
  } else if (bins.preference === 'cpu') {
    effectiveBackend = bins.cpuPath ? 'cpu' : 'missing'
  } else if (bins.gpuPath) {
    effectiveBackend = 'vulkan'
  } else if (bins.cpuPath) {
    effectiveBackend = 'cpu'
  }

  return {
    whisperAvailable: Boolean(bins.cpuPath || bins.gpuPath),
    modelAvailable: Boolean(resolved.path),
    modelPath: resolved.path || resolved.expectedPath,
    model: targetModel,
    effectiveBackend,
    recommendedModel: 'large-v3-turbo'
  }
}

// ===== 辅助 =====

function parseTimestamp(ts: number | string): number {
  if (typeof ts === 'number') return ts
  // "00:00:02,500" 或 "00:00:02.500" → 毫秒
  const match = String(ts).match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/)
  if (!match) return 0
  return (
    parseInt(match[1]) * 3600000 +
    parseInt(match[2]) * 60000 +
    parseInt(match[3]) * 1000 +
    parseInt(match[4])
  )
}

function decodeOutput(buf: Buffer): string {
  if (process.platform === 'win32') {
    return iconv.decode(buf, 'cp936')
  }
  return buf.toString('utf8')
}
