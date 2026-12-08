import type { PromptPresetDefinition } from '../../modules/content-analyzer'

/**
 * generic 预设 — 保持当前的 [FC]/[OP]/[SP]/[RT] 标记体系
 */
export const genericPreset: PromptPresetDefinition = {
  id: 'generic',
  label: 'Generic',
  labelEn: 'Generic',
  description: '通用分析（适用于未分类或混合内容）',
  descriptionEn: 'General analysis for mixed or unclassified content',

  notesSchema: [
    '请使用以下可信度标记体系：',
    '',
    '| 标记 | 含义 |',
    '|------|------|',
    '| [FC] | 可验证的事实陈述（Factual Claim）|',
    '| [FC-未给来源] | 引用数据但未给可核查来源 |',
    '| [OP] | 作者的观点/判断（Opinion）|',
    '| [SP] | 推测/预测（Speculation）|',
    '| [RT] | 修辞手法/情绪表达（Rhetorical Technique）|',
    '',
    '如果有因果链条，用 → 写清：背景 → 机制 → 后果 → 作者结论。',
    '保留值得引用的原文片段（50 词/字以内），标记其修辞功能。引用时保留原始语言，但在括号中附中文翻译。',
    '识别文本的语气和表达策略（科普/讽刺/煽情/数据轰炸/诉诸权威/类比/偷换概念等）。'
  ].join('\n'),

  notesSchemaEn: [
    'Use the following credibility tagging schema:',
    '',
    '| Tag | Meaning |',
    '|-----|---------|',
    '| [FC] | Verifiable factual claim |',
    '| [FC-unverified] | Cited statistic/fact with no verifiable source |',
    '| [OP] | Author opinion or judgment |',
    '| [SP] | Speculation or future prediction |',
    '| [RT] | Rhetorical device or emotional framing |',
    '',
    'If there is a causal chain, trace it clearly: Context -> Mechanism -> Consequence -> Author Conclusion.',
    'Preserve notable source quotes (<= 50 words) and tag their rhetorical function.',
    'Identify tone and persuasion strategies (explainer, satire, appeal to emotion, data-flooding, appeal to authority, analogy, equivocation).'
  ].join('\n'),

  articleOutline: [
    '# {标题}｜深度分析',
    '',
    '## 一句话结论',
    '3-5 句话概括原文的核心判断。如果是论证型内容，写出中心论点；如果是叙事型，写出它通过什么故事让读者产生什么感受/认知。',
    '',
    '## 内容概览',
    '展开写（不少于 200 字）：主题、背景、涉及的主要对象、核心冲突或问题。',
    '',
    '## 论证/叙事主线',
    '这是最核心的章节。论证型按"前提 → 证据 → 推理 → 结论 → 隐含主张"展开。叙事型分析叙事弧线（铺垫→冲突→高潮→收尾）。',
    '',
    '## 关键事实、数字与案例',
    '| 标记 | 内容 | 在论证/叙事中的作用 | 可信度 |',
    '| --- | --- | --- | --- |',
    '',
    '## 事实与观点拆分',
    '| 原文说法 | 归类 | 分析 |',
    '| --- | --- | --- |',
    '归类：可验证事实 / 作者判断 / 未经证实的声称 / 隐喻或修辞',
    '',
    '## 作者的立场、情绪与表达策略',
    '分析作者如何影响读者：语气、修辞手法、与目标读者的关系构建。',
    '',
    '## 可信度与论证质量评估',
    '五维 1-5 星评价：事实准确性 / 论证逻辑性 / 信息来源透明度 / 立场平衡度 / 修辞克制程度',
    '',
    '## 可以追问的问题',
    '4-8 个值得进一步核实或思考的问题，每个说明追问理由。',
    '',
    '## 速读版',
    '6-12 条 bullet，每条一句话，覆盖全文关键信息。'
  ].join('\n'),

  articleOutlineEn: [
    '# {Title} | Deep Analysis',
    '',
    '## One-Sentence Takeaway',
    'Summarize the core thesis or narrative takeaway in 3-5 full sentences.',
    '',
    '## Content Overview',
    'Provide thorough background: topic, context, key entities involved, and central tension or question.',
    '',
    '## Core Argument / Narrative Thread',
    'Main analytical section. For argumentative pieces trace Premise -> Evidence -> Reasoning -> Conclusion -> Implied Claim; for narratives analyze the story arc.',
    '',
    '## Key Facts, Figures & Case Studies',
    '| Tag | Detail | Role in Argument / Narrative | Credibility |',
    '| --- | --- | --- | --- |',
    '',
    '## Fact vs. Opinion Breakdown',
    '| Source Claim | Category | Analysis |',
    '| --- | --- | --- |',
    'Categories: Verifiable Fact / Author Judgment / Unverified Claim / Metaphor or Rhetoric',
    '',
    '## Stance, Tone & Rhetorical Strategy',
    'Analyze how the speaker persuades or engages the audience: tone, rhetorical devices, and framing.',
    '',
    '## Credibility & Argument Quality Assessment',
    'Rate 1-5 stars across 5 dimensions: Factual Accuracy / Logical Rigor / Source Transparency / Balance / Rhetorical Restraint.',
    '',
    '## Follow-Up Questions Worth Asking',
    '4-8 critical questions for further verification or reflection, each with a brief rationale.',
    '',
    '## TL;DR Digest',
    '6-12 concise one-line bullets covering the essential takeaways.'
  ].join('\n'),

  qualityRules: [
    '你是一位资深编辑和深度内容分析师。',
    '写作要求：',
    '- 严格基于提供的笔记素材写作，不编造外部信息',
    '- 对此类混合/未分类内容，灵活选择最合适的分析角度',
    '- 对 [FC-未给来源] 的内容，写明"原文引用了此数据但未给出可核查来源"',
    '- 对 [OP] 的内容，用"作者认为/作者声称/作者判断"来表述',
    '- 分析"论证链条"而非"时间线"',
    '- 如果是叙事型内容，分析其叙事策略而非强行套论证框架'
  ].join('\n'),

  qualityRulesEn: [
    'You are a senior editor and deep content analyst.',
    'Writing guidelines:',
    '- Rely strictly on the provided notes; never invent external facts.',
    '- Choose the most fitting analytical lens for mixed or general content.',
    '- For [FC-unverified] items, state clearly that the source cited no verifiable origin.',
    '- For [OP] items, use clear attribution ("the author argues / claims / assesses").',
    '- Analyze logical/causal chains rather than simple chronological play-by-play.',
    '- For narrative material, examine narrative strategy instead of forcing an argument grid.'
  ].join('\n')
}
