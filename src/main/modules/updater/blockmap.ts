import { gunzipSync } from 'zlib'

export const MAX_BLOCKMAP_DECOMPRESSED_BYTES = 16 * 1024 * 1024
export const MAX_BLOCK_COUNT = 200_000
export const MAX_SINGLE_BLOCK_BYTES = 4 * 1024 * 1024

export interface DeltaConfig {
  concurrency: number
  maxRetries: number
  gapMergeBytes: number
  adaptiveGapMergeBytes: number
  adaptiveRangeTrigger: number
  adaptiveMaxExtraRatio: number
  maxRanges: number
  idleTimeoutMs: number
  overallDeadlineMs: number
  maxDeltaRatio: number
}

export const DEFAULT_DELTA_CONFIG: DeltaConfig = {
  concurrency: 4,
  maxRetries: 3,
  gapMergeBytes: 64 * 1024,
  adaptiveGapMergeBytes: 256 * 1024,
  adaptiveRangeTrigger: 64,
  adaptiveMaxExtraRatio: 0.06,
  maxRanges: 256,
  idleTimeoutMs: 30_000,
  overallDeadlineMs: 10 * 60 * 1000,
  maxDeltaRatio: 0.92
}

export interface BlockMapFileEntry {
  name: string
  offset: number
  checksums: string[]
  sizes: number[]
}

export interface BlockMapV2 {
  version: '2'
  files: [BlockMapFileEntry]
}

export interface DeltaCopyOp {
  kind: 'copy'
  oldStart: number
  oldEnd: number
  newStart: number
  newEnd: number
}

export interface DeltaDownloadOp {
  kind: 'download'
  start: number
  end: number
}

export type DeltaOperation = DeltaCopyOp | DeltaDownloadOp

export interface DeltaRange {
  start: number
  end: number
}

export interface DeltaPlan {
  totalBytes: number
  downloadBytes: number
  copyBytes: number
  savedPercent: number | null
  gapMergeBytesUsed: number
  ranges: DeltaRange[]
  operations: DeltaOperation[]
  shouldFallbackToFull: boolean
  fallbackReasonCode: 'too_many_ranges' | 'low_savings' | null
  fallbackReason: string | null
}

export interface LatestYamlFile {
  url: string
  sha512: string
  size: number
}

export interface ParsedLatestYaml {
  version: string | null
  releaseDate: string | null
  releaseNotes: string | null
  files: LatestYamlFile[]
  zipFile: LatestYamlFile | null
  dmgFile: LatestYamlFile | null
  incompatibleArch: boolean
}

export interface WindowsLogEvent {
  fullBytes?: number
  deltaBytes?: number
  savedPercent?: number
  fallbackReason?: string
}

const BASE64_24_RE = /^[A-Za-z0-9+/]{24}$/

export function parseAndValidateBlockMap(rawBuffer: Buffer, expectedSize?: number): BlockMapV2 {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
    throw new Error('Blockmap buffer is empty')
  }
  let jsonText: string
  try {
    const decompressed = gunzipSync(rawBuffer, {
      maxOutputLength: MAX_BLOCKMAP_DECOMPRESSED_BYTES
    })
    jsonText = decompressed.toString('utf8')
  } catch (err) {
    throw new Error(
      `Failed to decompress blockmap: ${err instanceof Error ? err.message : String(err)}`
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (err) {
    throw new Error(
      `Failed to parse blockmap JSON: ${err instanceof Error ? err.message : String(err)}`
    )
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Blockmap root must be an object')
  }
  const obj = parsed as Record<string, unknown>
  if (obj.version !== '2') {
    throw new Error(`Unsupported blockmap version: ${String(obj.version)}`)
  }
  if (!Array.isArray(obj.files) || obj.files.length !== 1) {
    throw new Error('Blockmap must contain exactly 1 file entry')
  }
  const entry = obj.files[0] as Record<string, unknown>
  if (!entry || typeof entry !== 'object') {
    throw new Error('Blockmap file entry is invalid')
  }
  if (entry.name !== 'file') {
    throw new Error(`Unexpected blockmap file name: ${String(entry.name)}`)
  }
  if (entry.offset !== 0) {
    throw new Error(`Unexpected blockmap file offset: ${String(entry.offset)}`)
  }
  if (!Array.isArray(entry.checksums) || !Array.isArray(entry.sizes)) {
    throw new Error('Blockmap checksums or sizes is not an array')
  }
  if (entry.checksums.length === 0 || entry.checksums.length !== entry.sizes.length) {
    throw new Error('Blockmap checksums/sizes length mismatch or empty')
  }
  if (entry.sizes.length > MAX_BLOCK_COUNT) {
    throw new Error(`Blockmap exceeds max block count (${entry.sizes.length})`)
  }

  let totalSize = 0
  for (let i = 0; i < entry.sizes.length; i++) {
    const cs = entry.checksums[i]
    const sz = entry.sizes[i]
    if (typeof cs !== 'string' || !BASE64_24_RE.test(cs)) {
      throw new Error(`Invalid blockmap checksum at index ${i}`)
    }
    if (typeof sz !== 'number' || !Number.isInteger(sz) || sz <= 0 || sz > MAX_SINGLE_BLOCK_BYTES) {
      throw new Error(`Invalid blockmap block size at index ${i}: ${String(sz)}`)
    }
    totalSize += sz
  }

  if (typeof expectedSize === 'number' && expectedSize > 0 && totalSize !== expectedSize) {
    throw new Error(
      `Blockmap total size (${totalSize}) does not match expected file size (${expectedSize})`
    )
  }

  return {
    version: '2',
    files: [
      {
        name: 'file',
        offset: 0,
        checksums: entry.checksums as string[],
        sizes: entry.sizes as number[]
      }
    ]
  }
}

function buildRawOperations(oldBlockMap: BlockMapV2, newBlockMap: BlockMapV2): {
  operations: DeltaOperation[]
  totalBytes: number
} {
  const oldFile = oldBlockMap.files[0]
  const newFile = newBlockMap.files[0]

  const oldIndex = new Map<string, { offset: number; size: number }>()
  let oldOffset = oldFile.offset
  for (let i = 0; i < oldFile.checksums.length; i++) {
    const cs = oldFile.checksums[i]
    const sz = oldFile.sizes[i]
    if (!oldIndex.has(cs)) {
      oldIndex.set(cs, { offset: oldOffset, size: sz })
    }
    oldOffset += sz
  }

  const operations: DeltaOperation[] = []
  let newOffset = newFile.offset

  for (let i = 0; i < newFile.checksums.length; i++) {
    const cs = newFile.checksums[i]
    const sz = newFile.sizes[i]
    const hit = oldIndex.get(cs)
    const last = operations[operations.length - 1]

    if (hit && hit.size === sz) {
      if (last && last.kind === 'copy' && last.oldEnd === hit.offset && last.newEnd === newOffset) {
        last.oldEnd += sz
        last.newEnd += sz
      } else {
        operations.push({
          kind: 'copy',
          oldStart: hit.offset,
          oldEnd: hit.offset + sz,
          newStart: newOffset,
          newEnd: newOffset + sz
        })
      }
    } else {
      if (last && last.kind === 'download' && last.end === newOffset) {
        last.end += sz
      } else {
        operations.push({
          kind: 'download',
          start: newOffset,
          end: newOffset + sz
        })
      }
    }
    newOffset += sz
  }

  return { operations, totalBytes: newOffset }
}

function coalesceOperations(rawOps: DeltaOperation[], gapMergeBytes: number): {
  operations: DeltaOperation[]
  ranges: DeltaRange[]
  downloadBytes: number
  copyBytes: number
} {
  const merged: DeltaOperation[] = []
  for (let i = 0; i < rawOps.length; i++) {
    const op = rawOps[i]
    const prev = merged[merged.length - 1]
    if (
      op.kind === 'copy' &&
      prev &&
      prev.kind === 'download' &&
      i + 1 < rawOps.length &&
      rawOps[i + 1].kind === 'download' &&
      op.newEnd - op.newStart <= gapMergeBytes
    ) {
      const nextDl = rawOps[i + 1] as DeltaDownloadOp
      prev.end = nextDl.end
      i++
      continue
    }
    if (op.kind === 'download' && prev && prev.kind === 'download' && prev.end === op.start) {
      prev.end = op.end
      continue
    }
    merged.push({ ...op })
  }

  let changed = true
  while (changed) {
    changed = false
    for (let i = 1; i < merged.length - 1; i++) {
      const prev = merged[i - 1]
      const curr = merged[i]
      const next = merged[i + 1]
      if (
        prev.kind === 'download' &&
        curr.kind === 'copy' &&
        next.kind === 'download' &&
        curr.newEnd - curr.newStart <= gapMergeBytes
      ) {
        prev.end = next.end
        merged.splice(i, 2)
        changed = true
        break
      }
    }
  }

  const ranges: DeltaRange[] = []
  let downloadBytes = 0
  let copyBytes = 0
  for (const op of merged) {
    if (op.kind === 'download') {
      ranges.push({ start: op.start, end: op.end })
      downloadBytes += op.end - op.start
    } else {
      copyBytes += op.newEnd - op.newStart
    }
  }
  return { operations: merged, ranges, downloadBytes, copyBytes }
}

export function computeDeltaPlan(
  oldBlockMap: BlockMapV2,
  newBlockMap: BlockMapV2,
  config: DeltaConfig = DEFAULT_DELTA_CONFIG
): DeltaPlan {
  const { operations: rawOps, totalBytes } = buildRawOperations(oldBlockMap, newBlockMap)
  let chosenGap = config.gapMergeBytes
  let coalesced = coalesceOperations(rawOps, chosenGap)

  if (
    coalesced.ranges.length > config.adaptiveRangeTrigger &&
    config.adaptiveGapMergeBytes > config.gapMergeBytes
  ) {
    const adaptive = coalesceOperations(rawOps, config.adaptiveGapMergeBytes)
    const extraBytes = adaptive.downloadBytes - coalesced.downloadBytes
    if (totalBytes > 0 && extraBytes <= totalBytes * config.adaptiveMaxExtraRatio) {
      coalesced = adaptive
      chosenGap = config.adaptiveGapMergeBytes
    }
  }

  let shouldFallbackToFull = false
  let fallbackReasonCode: DeltaPlan['fallbackReasonCode'] = null
  let fallbackReason: string | null = null

  if (coalesced.ranges.length > config.maxRanges) {
    shouldFallbackToFull = true
    fallbackReasonCode = 'too_many_ranges'
    fallbackReason = `Too many delta ranges (${coalesced.ranges.length} > ${config.maxRanges})`
  } else if (totalBytes > 0 && coalesced.downloadBytes >= totalBytes * config.maxDeltaRatio) {
    shouldFallbackToFull = true
    fallbackReasonCode = 'low_savings'
    fallbackReason = `Delta size is >= ${Math.round(config.maxDeltaRatio * 100)}% of full package`
  }

  const savedPercent =
    !shouldFallbackToFull && totalBytes > 0
      ? Math.max(0, Math.round(((totalBytes - coalesced.downloadBytes) / totalBytes) * 100))
      : null

  return {
    totalBytes,
    downloadBytes: coalesced.downloadBytes,
    copyBytes: coalesced.copyBytes,
    savedPercent,
    gapMergeBytesUsed: chosenGap,
    ranges: coalesced.ranges,
    operations: coalesced.operations,
    shouldFallbackToFull,
    fallbackReasonCode,
    fallbackReason
  }
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function isZipCompatibleWithArch(url: string, arch: string): boolean {
  const lower = url.toLowerCase()
  if (!lower.endsWith('.zip')) return false
  if (lower.includes('universal')) return true
  if (arch === 'arm64') {
    return lower.includes('arm64')
  }
  if (arch === 'x64') {
    if (lower.includes('arm64')) return false
    return lower.includes('x64') || !lower.includes('arm')
  }
  return lower.includes(arch.toLowerCase())
}

function isDmgCompatibleWithArch(url: string, arch: string): boolean {
  const lower = url.toLowerCase()
  if (!lower.endsWith('.dmg')) return false
  if (lower.includes('universal')) return true
  if (arch === 'arm64') return lower.includes('arm64')
  if (arch === 'x64') return !lower.includes('arm64')
  return lower.includes(arch.toLowerCase())
}

export function parseLatestMacYaml(yaml: string, arch: string): ParsedLatestYaml {
  const lines = yaml.split(/\r?\n/)
  let version: string | null = null
  let releaseDate: string | null = null
  let topPath: string | null = null
  let topSha512: string | null = null
  let releaseNotes: string | null = null
  const files: LatestYamlFile[] = []

  let inFiles = false
  let inReleaseNotes = false
  const noteLines: string[] = []
  let currentFile: Partial<LatestYamlFile> | null = null

  const flushFile = (): void => {
    if (currentFile && currentFile.url) {
      files.push({
        url: currentFile.url,
        sha512: currentFile.sha512 || '',
        size: typeof currentFile.size === 'number' ? currentFile.size : 0
      })
    }
    currentFile = null
  }

  for (const line of lines) {
    if (inReleaseNotes) {
      if (/^[a-zA-Z0-9_-]+:/.test(line)) {
        inReleaseNotes = false
      } else {
        noteLines.push(line.replace(/^ {2}/, ''))
        continue
      }
    }

    if (inFiles) {
      const listUrl = line.match(/^\s*-\s*url:\s*(.+)$/)
      if (listUrl) {
        flushFile()
        currentFile = { url: unquoteYamlValue(listUrl[1]) }
        continue
      }
      if (/^\s+/.test(line) && currentFile) {
        const kv = line.match(/^\s+(sha512|size|url):\s*(.+)$/)
        if (kv) {
          const k = kv[1]
          const v = unquoteYamlValue(kv[2])
          if (k === 'url') currentFile.url = v
          else if (k === 'sha512') currentFile.sha512 = v
          else if (k === 'size') currentFile.size = parseInt(v, 10) || 0
        }
        continue
      }
      if (line.trim() !== '') {
        flushFile()
        inFiles = false
      } else {
        continue
      }
    }

    if (/^files:\s*$/.test(line)) {
      inFiles = true
      continue
    }
    const notesHeader = line.match(/^releaseNotes:\s*(.*)$/)
    if (notesHeader) {
      const rest = notesHeader[1].trim()
      if (rest === '|' || rest === '|-') {
        inReleaseNotes = true
      } else if (rest) {
        releaseNotes = unquoteYamlValue(rest)
      }
      continue
    }

    const topKv = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/)
    if (topKv) {
      const key = topKv[1]
      const val = unquoteYamlValue(topKv[2])
      if (key === 'version') version = val
      else if (key === 'releaseDate') releaseDate = val
      else if (key === 'path') topPath = val
      else if (key === 'sha512') topSha512 = val
    }
  }
  flushFile()

  if (noteLines.length > 0) {
    const joined = noteLines.join('\n').trim()
    if (joined) releaseNotes = joined
  }

  if (files.length === 0 && topPath) {
    files.push({ url: topPath, sha512: topSha512 || '', size: 0 })
  }

  const allZips = files.filter((f) => f.url.toLowerCase().endsWith('.zip'))
  const zipFile = allZips.find((f) => isZipCompatibleWithArch(f.url, arch)) || null
  const allDmgs = files.filter((f) => f.url.toLowerCase().endsWith('.dmg'))
  const dmgFile = allDmgs.find((f) => isDmgCompatibleWithArch(f.url, arch)) || null

  const incompatibleArch =
    !zipFile && (allZips.length > 0 || (allDmgs.length > 0 && !dmgFile))

  return {
    version,
    releaseDate,
    releaseNotes,
    files,
    zipFile,
    dmgFile,
    incompatibleArch
  }
}

function unitSizeToBytes(value: number, unit: string): number {
  const u = unit.toUpperCase()
  const mult: Record<string, number> = {
    B: 1,
    KB: 1024,
    MB: 1024 * 1024,
    GB: 1024 * 1024 * 1024,
    TB: 1024 * 1024 * 1024 * 1024
  }
  return Math.round(value * (mult[u] || 1))
}

export function parseWindowsUpdaterLog(line: string): WindowsLogEvent | null {
  if (!line) return null
  const diffMatch = line.match(
    /Full:\s*([\d.]+)\s*([KMGT]?B),\s*To download:\s*([\d.]+)\s*([KMGT]?B)\s*\((\d+)%\)/i
  )
  if (diffMatch) {
    const fullBytes = unitSizeToBytes(parseFloat(diffMatch[1]), diffMatch[2])
    const deltaBytes = unitSizeToBytes(parseFloat(diffMatch[3]), diffMatch[4])
    const pctToDownload = parseInt(diffMatch[5], 10)
    const savedPercent = Number.isFinite(pctToDownload)
      ? Math.max(0, Math.min(100, 100 - pctToDownload))
      : undefined
    return { fullBytes, deltaBytes, savedPercent }
  }
  const fallbackMatch = line.match(/fallback to full download:\s*(.+)$/i)
  if (fallbackMatch) {
    return { fallbackReason: sanitizeUpdaterUrl(fallbackMatch[1].trim()) }
  }
  return null
}

export function sanitizeUpdaterUrl(text: string): string {
  if (!text) return ''
  let out = String(text)
  out = out.replace(
    /(https?:\/\/(?:release-assets\.githubusercontent\.com|objects\.githubusercontent\.com)\/[^\s"'<>?]+)\?[^\s"'<>]+/gi,
    '$1?[REDACTED]'
  )
  out = out.replace(/([?&](?:X-Amz-[^=&\s]+|sig|signature|token)=)[^&\s"'<>]+/gi, '$1[REDACTED]')
  return out
}

const HTML_TAG_DETECT_RE =
  /<\/?(?:h[1-6]|p|br|ul|ol|li|div|span|strong|b|em|i|code|pre|a|blockquote|hr|table|thead|tbody|tr|th|td|img)\b[^>]*>/i

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d'
}

function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex) {
        const code = parseInt(hex, 16)
        return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
      }
      if (dec) {
        const code = parseInt(dec, 10)
        return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
      }
      if (named) {
        const key = named.toLowerCase()
        return Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, key)
          ? NAMED_HTML_ENTITIES[key]
          : match
      }
      return match
    }
  )
}

/**
 * Convert GitHub Atom HTML release notes into readable plain text while leaving
 * plain Markdown release notes untouched.
 */
export function formatReleaseNotes(raw: string | null | undefined): string | null {
  if (!raw) return null
  const normalized = String(raw).replace(/\r\n?/g, '\n')
  if (!HTML_TAG_DETECT_RE.test(normalized)) {
    const trimmed = normalized.trim()
    return trimmed || null
  }

  let text = normalized
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
  text = text.replace(/<br\s*\/?>/gi, '\n')
  text = text.replace(/<hr\s*\/?>/gi, '\n---\n')
  text = text.replace(/<li\b[^>]*>/gi, '\n• ')
  text = text.replace(/<\/li>/gi, '')
  text = text.replace(/<\/(?:h[1-6]|p|div|blockquote|pre|ul|ol|tr|table)>/gi, '\n\n')
  text = text.replace(/<\/(?:td|th)>/gi, '  ')
  text = text.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*?)?\/?>/g, '')
  text = decodeHtmlEntities(text)

  const lines = text.split('\n').map((line) => line.replace(/[ \t]+$/g, '').replace(/^[ \t]+/g, ''))
  const cleaned = lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return cleaned || null
}
