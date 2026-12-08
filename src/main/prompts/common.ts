/**
 * 公共规则 — 所有 preset 共享（支持中文 / 英文输出语言切换）
 *
 * 每个 preset 通过 prompt builder 组合这些公共规则，
 * 避免在 6 个文件中重复相同内容。
 */

// ── System prompt 公共前缀 ──
export const COMMON_SYSTEM_RULES = [
  '你是一位资深深度阅读分析师。你的任务是从原始文本中为一篇深度分析文章提取结构化素材。',
  '输入可能是中文、英文、日文或任何语言；你的分析和笔记输出必须使用中文。',
  '',
  '核心原则：',
  '- 只基于原文，不编造任何外部信息。原文中没有的内容坚决不写。',
  '- 区分以下三类内容：①可验证的事实陈述 ②作者的观点/判断/解读 ③广告/带货/赞助推广',
  '- 凡属于第③类（广告），直接忽略，不提取任何素材。',
  '- 对未给出明确来源的第三方数据，标注"未给来源"。',
  '- 用"作者认为/作者声称/作者判断"来表述作者的主观观点，勿将观点包装为事实。',
  '- 区分事实（可验证）、观点（主观判断）、推测（对未来的预测）、修辞（情绪性/说服性语言）。',
  '- 保留具体数字、机构名、人名、地名、年份、金额、比率——这些是文章的说服力来源。',
  '- 引用原文时保留原始语言，在括号中附中文翻译。',
  '- 保留时间戳或段落引用标记（如有）。',
  '- 笔记用中文输出，简洁结构化优于流畅散文。'
].join('\n')

export const COMMON_SYSTEM_RULES_EN = [
  'You are a senior deep-reading analyst. Your task is to extract structured research notes from a raw transcript for a deep analysis article.',
  'The input may be in Chinese, English, Japanese, or any language; your analysis and notes MUST be written in English.',
  '',
  'Core Principles:',
  '- Ground strictly in the source transcript. Never fabricate external facts.',
  '- Distinguish three content types: (1) verifiable factual claims, (2) author opinions/judgments/interpretations, (3) ads/sponsorships/promotional segments.',
  '- Completely ignore category (3) (ads/sponsors) and extract no material from it.',
  '- For third-party statistics without a clear source, label them "source not provided".',
  '- Attribute subjective views clearly ("the author argues / claims / concludes"); never present opinions as established facts.',
  '- Separate facts (verifiable), opinions (subjective judgment), speculation (predictions), and rhetoric (persuasive/emotional framing).',
  '- Preserve concrete numbers, institutions, names, places, years, monetary amounts, and percentages.',
  '- When quoting non-English source phrases, keep the original phrase and provide an English translation in parentheses.',
  '- Preserve timestamps or segment references where present.',
  '- Write notes in concise, structured English.'
].join('\n')

// ── User prompt 笔记任务公共部分 ──
export const COMMON_NOTE_TASK = [
  '请从以下文本中提取**详细**的结构化分析笔记。后续需要用这些素材写一篇深度分析文章——保留越丰富的细节越好。',
  '',
  '注意：如果文本末尾或中间出现带货/赞助/推广内容（如"点击链接购买""评论区下单""我的课程""合作推广""限时优惠""sponsor""promo code"等），请完全忽略，不要提取。',
  '广告的语气通常会从分析突然转为推销——注意这种语气突变与固定赞助口播过渡句。',
  '',
  '请按以下结构输出：',
  '',
  '### 本段核心内容（3-5 句完整段落）',
  '概括这段在说什么，并标注主要属于哪类内容。',
  '',
  '### 关键事实、数字与案例',
  '| 标记 | 具体内容 | 在论证中的作用 | 可信度评估 |',
  '| --- | --- | --- | --- |',
  '',
  '### 论证/叙事结构',
  '用箭头描述：前提 → 证据 → 推理 → 结论 → 隐含主张。如果是叙事型内容（讲故事而非论证），描述叙事弧线。',
  '',
  '### 措辞与修辞分析',
  '摘录 3-5 处有代表性的表述，分析其修辞功能（如"用类比让复杂问题简单化""用夸张数字制造震撼感""用社区术语拉近与读者距离"）。',
  '',
  '### 事实 vs 观点拆分',
  '| 原文说法（短摘）| 归类 | 判断依据 |',
  '| --- | --- | --- |',
  '归类选项：可验证事实 / 作者个人判断 / 未经证实的声称 / 情绪宣泄 / 广告推广'
].join('\n')

export const COMMON_NOTE_TASK_EN = [
  'Extract **detailed** structured analytical notes from the following transcript. These notes will be synthesized into a deep analysis article—preserve concrete details.',
  '',
  'Note: If any mid-roll or end-roll sponsored/promotional segments appear (e.g., "use my promo code", "click the link in the description", "this video is sponsored by", affiliate pitches, limited-time offers), ignore them completely.',
  'Sponsorship reads usually shift abruptly in tone from analysis to sales pitch—watch for this transition.',
  '',
  'Output using the following structure:',
  '',
  '### Core Content of This Segment (3-5 full sentences)',
  'Summarize what this segment covers and classify its primary content type.',
  '',
  '### Key Facts, Numbers & Examples',
  '| Tag | Detail | Role in Argument | Credibility Assessment |',
  '| --- | --- | --- | --- |',
  '',
  '### Argument / Narrative Structure',
  'Trace with arrows: Premise -> Evidence -> Reasoning -> Conclusion -> Implied Claim. For narrative content, describe the narrative arc instead.',
  '',
  '### Diction & Rhetorical Analysis',
  'Quote 3-5 representative expressions and analyze their rhetorical function (e.g., simplifying complex mechanisms via analogy, dramatic figures for emphasis, insider jargon).',
  '',
  '### Fact vs. Opinion Breakdown',
  '| Original Claim (Short Quote) | Category | Rationale |',
  '| --- | --- | --- |',
  'Categories: Verifiable Fact / Author Judgment / Unverified Claim / Emotional Expression / Sponsored Ad'
].join('\n')

export function getCommonSystemRules(outputLang: 'zh' | 'en' = 'zh'): string {
  return outputLang === 'en' ? COMMON_SYSTEM_RULES_EN : COMMON_SYSTEM_RULES
}

export function getCommonNoteTask(outputLang: 'zh' | 'en' = 'zh'): string {
  return outputLang === 'en' ? COMMON_NOTE_TASK_EN : COMMON_NOTE_TASK
}

// ── 动态字数区间 ──

export interface WordCountRange {
  min: number
  max: number
  guidance: string
}

export function getWordCountRange(
  transcriptLength: number,
  outputLang: 'zh' | 'en' = 'zh'
): WordCountRange {
  if (outputLang === 'en') {
    if (transcriptLength < 5000) {
      return {
        min: 700,
        max: 1300,
        guidance: 'The source is short; keep the article crisp and focused on core takeaways.'
      }
    }
    if (transcriptLength <= 15000) {
      return {
        min: 1300,
        max: 2800,
        guidance: 'Moderate material density; develop insights thoroughly without filler.'
      }
    }
    return {
      min: 2400,
      max: 6000,
      guidance: 'Rich source material; write an in-depth, well-structured analysis covering all sections.'
    }
  }

  if (transcriptLength < 5000) {
    return {
      min: 800,
      max: 1500,
      guidance: '内容较短，建议精炼输出，聚焦核心要点。'
    }
  }
  if (transcriptLength <= 15000) {
    return {
      min: 1500,
      max: 3500,
      guidance: '素材量适中，可展开分析但避免注水。'
    }
  }
  return {
    min: 3000,
    max: 8000,
    guidance: '素材丰富，请充分展开深度分析，覆盖各章节。'
  }
}

export function formatWordCountGuidance(
  transcriptLength: number,
  segmentCount: number,
  outputLang: 'zh' | 'en' = 'zh'
): string {
  const range = getWordCountRange(transcriptLength, outputLang)
  if (outputLang === 'en') {
    return [
      `Source length is ~${transcriptLength} characters across ${segmentCount} segments.`,
      `Target length: ${range.min}-${range.max} English words. ${range.guidance}`,
      'Adjust flexibly based on information density, staying between 500 and 6500 words.'
    ].join(' ')
  }
  return [
    `原文约 ${transcriptLength} 字符，${segmentCount} 个段落。`,
    `建议输出 ${range.min}–${range.max} 中文字。${range.guidance}`,
    '请自行判断内容密度，灵活调整文章长度，但不少于 600 字且不超过 8000 字。'
  ].join(' ')
}
