# 视频内容分析工具 — 技术方案

> **更新**: 2026-11-28
> **当前阶段**: Phase 1 ✅ | Phase 2 ✅ | Phase 2.5 ✅ | Phase 3 ✅ | Phase 3.5 ✅ | Phase 3.6 ✅ | Phase 3.7 ✅ | Phase 3.8 ✅ | Phase 4 📋

## 实现状态

| Phase | 内容 | 状态 |
|-------|------|------|
| Phase 1 | 音频提取 + ASR 转录 + GPU 加速 + 分析面板 | ✅ 完成 |
| Phase 2 | LLM 深度内容分析 (文章/可信度评分/广告过滤) | ✅ 完成 |
| Phase 2.5 | Prompt Preset Router (内容分类 + 6 套预设 + 动态字数) | ✅ 完成 |
| Phase 3 | OCR 硬字幕提取 (RapidOCR + DirectML GPU) | ✅ 完成 |
| Phase 3.5 | ASR + OCR 交叉验证 | ✅ 完成 |
| Phase 3.6 | CLI 日志/进度优化 + 转录格式化 + 双语翻译 | ✅ 完成 |
| Phase 3.7 | 模型默认 large-v3 / yt-dlp 更新入口 / 全语言原文 md / JS runtime 修复 | ✅ 完成 |
| Phase 3.8 | Marathon HUD UI 升级 + 多模型加密配置/本机扫描 + 实时监控/费用总结 + 历史回溯管理 | ✅ 完成 |
| Phase 4 | whisper-server 常驻 / large-v3-turbo / SenseVoice / 批量 / 问答增强 | 📋 待实现 |

---

## Phase 1: 转录生成 ✅

- ffmpeg 提取 16kHz 单声道 WAV
- whisper.cpp ASR, Vulkan GPU (Windows) / Metal (macOS) + CPU fallback
- 字幕优先策略: 外挂字幕 → ASR fallback
- 5 阶段进度 + 全进程追踪取消
- **转录格式化** (2026-06-26): `formatTranscript()` 基于 segment gap (默认 2s) + 句末标点双策略自动分段，段落首行加时间戳。`groupTranscriptParagraphs()` 返回结构化段落数组。字幕/OCR/ASR 三路径 + 已有文件夹分析统一使用
- **双语翻译** (2026-06-26): `translator.ts` LLM 段落翻译模块。非中文 → 中文自动翻译。单次 LLM 调用完成所有段落。`transcript.bilingual.md` 逐段原文+翻译对照。UI 双语开关。翻译失败不阻塞流水线
- **已有文件夹分析增强**: 优先读 `transcript.json` 获取 whisper 原始 segments (真实毫秒时间戳 → 精确段落分组)
- **LLM 容错**: `callLLM` 120s 超时 + 详细错误。`generateAnalysisArticle` 失败保留摘要/要点/思维导图
- **临时文件清理修复**: IPC error handler 先 kill 进程 (等 800ms) 再删文件。流水线启动时清孤儿文件
- 输出: `{savePath}/article/{title}/` (transcript.txt / transcript.md / transcript.json / transcript.bilingual.md / README.md / analysis.md / analysis.prompt.md / analysis.json)

## Phase 2: LLM 深度内容分析 ✅

### Providers
- DeepSeek (默认, api.deepseek.com)
- OpenAI-compatible (可配 endpoint)
- Codex CLI (本地子进程)

### 分析流程
1. **素材提取**: 转录按 8000 字符切块, 每块提取结构化笔记:
   - [FC] 可验证事实 / [OP] 观点 / [SP] 推测 / [RT] 修辞 / [FC-未给来源] 未给来源的引用
   - 广告/赞助内容在此阶段排除
2. **文章合成**: 合并笔记 → 生成 9 章深度分析文章 (max_tokens=8192)
3. **可信度五维评分**: 事实准确性 / 论证逻辑性 / 来源透明度 / 立场平衡度 / 修辞克制程度

### 输出
- `analysis.md` — 主阅读文件
- `analysis.prompt.md` — Prompt 审计 (含标记规则 + 广告过滤规则)
- `analysis.json` — 结构化缓存

### UI 改进
- 左侧 CLI 实时日志推送
- 统一顶层 Tab
- 完成提示紧凑化 + 文件路径可折叠

---

## Phase 3: OCR 硬字幕提取 ✅

### 实现状态 (2026-06-26)

**已实现**:
- OCR 策略选项已加入 UI（三选一：字幕优先 / 纯 ASR / OCR 硬字幕）
- ffmpeg 抽帧 + 纯 TypeScript pHash 去重（无外部依赖）
- RapidOCR Python 子进程（替换了原计划的 PaddleOCR）
- DirectML GPU 加速（通过 monkey-patch 强制开启）
- `cropBottom: true` 默认只识别画面底部 1/3
- 乱码过滤（URL、日期、社交账号、非中文片段）

**架构**:
```
下载视频 → ffmpeg fps=1 抽帧 → pHash 去重
→ RapidOCR (Python 子进程, stdin/stdout JSON 协议)
→ 合并时间轴 → 过滤非字幕文本 → 输出 transcript
→ Phase 2 LLM 分析 (复用)
```

### 当前问题 / Gotchas

1. **乱码**: Windows pipe 默认 GBK (cp936) 编码 → 已在 spawn 设 `PYTHONIOENCODING=utf-8` + worker 内 `sys.stdout.reconfigure(encoding='utf-8')`
2. **GPU 不工作**: RapidOCR 内部 `use_dml` 默认 false → 已 monkey-patch `ProviderConfig.is_dml_available()` 返回 True
3. **OCR 识别画面所有文字**: 不只字幕 → 已启用 `cropBottom: true` + 后置文本过滤器
4. **numpy 2.x 兼容**: `onnxruntime-directml` 需要 numpy<2 → 已降级
5. **速度慢**: DirectML 首帧 shader 编译 ~10-15s，后续帧秒级。ASR（whisper GPU）是一次性推理所以快，OCR 是 N 帧逐帧推理，本质不同

### 打包检查清单

每次打包前必须确认：

1. **升级版本号**: `package.json` 的 `version` 字段，按语义化版本 (本次: 1.1.0 → 1.2.0)
2. **更新 yt-dlp**: `./resources/bin/yt-dlp.exe -U`（YouTube 接口频繁变动，最好打包当天更新）
3. **模型部署路径**: `getModelDir()` 使用 `app.getPath('userData')`，此路径 = `%APPDATA%/{package.json name}/`。当前 `package.json` `name="downloader-pro"`，`productName="Downloader Pro"`（见 `src/shared/app-meta.ts`），支持在 Runtime & Model Center 自定义模型路径。
4. **model 类型一致性**: 改 model 列表时需同步更新 transcriber.ts、analysis-pipeline.ts、env.d.ts、preload/index.d.ts、VideoAnalysisPanel 五处

### 依赖
- Python 3.8+
- `pip install rapidocr onnxruntime-directml "numpy<2"`
- ffmpeg（已捆绑）

### 待解决
- DirectML GPU 占用率低（模型小、batch=1，GPU 利用率天然不如 ASR 大模型）
- 无硬字幕视频用 OCR 会产出噪音（需用户自行判断策略选择）
- 可考虑批量推理多帧提升 GPU 利用率

---

## Phase 3.5: ASR + OCR 交叉验证 📋

### 问题
纯 OCR 在纪录片/新闻类视频中噪音太大——画面里的日期、水印、社交账号、新闻标题等全被识别为"字幕"。即使 cropBottom + 文本过滤后，仍无法区分子幕与画面文字。但 ASR 准确度高（GPU 加速下 `large-v3` 转录很快），只是无法捕获无声字幕。

### 方案: ASR 为主，OCR 为辅

```
用户选 "OCR 硬字幕" 策略
    ↓
同时启动两条管线:
    ├─ ASR: 下载视频 → 提取音频 → whisper large-v3 转录
    └─ OCR: ffmpeg 抽帧 → pHash 去重 → RapidOCR 识别
    ↓
交叉验证:
    对 OCR 的每个 segment，与 ASR segments 做滑动窗口语义比对
    ├─ 匹配 (相似度 > 阈值) → 高置信度，以 ASR 文本为准
    ├─ OCR 独有 → 丢弃（大概率画面噪音）
    └─ ASR 独有 → 保留（正常，不是所有字幕都在画面上）
    ↓
输出: 以 ASR 为主体的干净 transcript，OCR 验证标记
```

### 实现细节

**语义比对**: 不需要 LLM，用简单的文本相似度即可：
- 对 OCR segment 的文本，在 ASR 时间窗口 ±3s 内找匹配
- 相似度计算: Jaccard 相似度（字符级）或编辑距离
- 阈值可调，默认 0.5

**交互流程修改** (strategy = `'ocr'` 时):
```
当前: 只跑 OCR → transcript → LLM 分析
改为: 并行跑 ASR + OCR → 交叉比对 → 合并 transcript → LLM 分析
```

**进度条**: OCR 阶段新增子阶段 `cross-validating`，进度范围 70-90%

### 修改文件

| 文件 | 改动 |
|------|------|
| `src/main/modules/analysis-pipeline.ts` | OCR 分支内改为并行启动 ASR+OCR，增加 `crossValidate()` 调用 |
| `src/main/modules/ocr-extractor.ts` | 无需改动（OCR 输出接口不变） |
| `src/main/modules/transcriber.ts` | 无需改动（ASR 接口不变） |

### 核心函数签名

```typescript
// 新增: 交叉验证函数 (放在 analysis-pipeline.ts 或新文件 cross-validator.ts)
function crossValidate(
  asrSegments: WhisperSegment[],
  ocrSegments: OcrSegment[],
  threshold: number = 0.5
): {
  merged: TranscriptSegment[]     // 以 ASR 为主的最终结果
  stats: {
    asrOnly: number               // 仅 ASR 有 (保留)
    ocrOnly: number               // 仅 OCR 有 (丢弃)
    matched: number               // 双源匹配 (高置信)
  }
}
```

### 预期效果
- 解决纯 OCR 噪音问题 → transcript 准确度接近纯 ASR
- OCR 发挥辅助作用 → 匹配到的片段标记为"双源验证"
- 用户无感知 → 策略仍叫 "OCR 硬字幕"，但实际内部是融合模式

### 验证方法
1. 对已知有硬字幕的视频运行 → transcript 应与 ASR 结果高度一致
2. 对纯旁白视频（无字幕）运行 → OCR 结果几乎全被丢弃，最终等同纯 ASR
3. 检查 stats 输出: `{asrOnly: 45, ocrOnly: 120, matched: 8}` → 说明 OCR 噪音多

---

## Phase 3.6: CLI 日志与进度优化 ✅

### 问题

1. CLI 日志太稀疏 — 只在阶段切换和 25% 间隔记录，大量进度信息被丢弃
2. 进度条是假的 — 音频提取写死 50%，LLM 分析用回调计数冒充百分比
3. 报错信息不详细 — 子进程失败只显示退出码，不显示 stderr

### 目标

- CLI 日志每 ~10% 记录一次，每条带耗时
- 有真实进度源的用真实进度（下载百分比、转录百分比、音频提取 elapsed/duration），没有的用子任务计数
- 子进程错误消息包含 stderr tail（最后 300 字符）
- 不引入新的 logger 模块、log 文件、DiagnosticError 类型——在现有框架内修

### 已做改动

**UI 端** (`VideoAnalysisPanel/index.tsx`):
- 25% 间隔 → 10% 间隔
- 每条日志带耗时 `(Xs)`
- 阶段切换全部记录，不丢消息

**Pipeline 端** (`analysis-pipeline.ts`):
- 音频提取: 写死 50% → `elapsed/duration` 实时百分比
- LLM 分析: 回调计数 → 按完成子任务数 / 总子任务数
- 视频信息: 只显标题 → 标题 + 时长(min) + 是否有字幕
- 下载错误: `退出码: 1` → `退出码: 1, {stderr tail}`

### 待做

- [ ] `decodeOutput` + `iconv-lite` 的 cp936 在部分 Windows 环境下仍可能出乱码，考虑 `chardet` 自动检测
- [ ] 已有文件夹分析路径的进度消息改进

---
## Phase 3.6: 转录格式化 + 双语翻译 ✅

### 转录段落格式化

`src/main/modules/transcriber.ts`:
- `formatTranscript(segments, options)` — 双策略自适应: gap > 2s 硬分段(ASR), 句末标点每 N 句分段(字幕)
- `groupTranscriptParagraphs(segments, options)` — 返回 `TranscriptParagraph[]` 数组
- `TranscriptParagraph = { startMs, endMs, text }`
- `TranscriberResult` 新增 `paragraphs?` + `translation?` 字段
- `transcribe()` 从 whisper JSON 提取检测语言 (`json.result.language`)

### 双语翻译

`src/main/modules/translator.ts` (新文件):
- `translateParagraphs(paragraphs, options)` — 单次 LLM 调用，返回 `TranslationResult`
- 所有段落编号后一次性发送，返回 JSON 数组
- Prompt 强调: 保留原意/语气/修辞，专有名词不翻译
- 复用 `callLLM` + `extractJson` (已 export)

`src/main/modules/analysis-pipeline.ts`:
- 新增 `translating` stage (progress 82-86%)
- `translateTranscriptIfNeeded()` — 统一翻译入口，CJK 检测 (>50% 跳过)，try-catch 兜底
- 注入 4 条流水线路径 (subtitle/ASR/OCR/existing-folder)
- `saveAnalysisFiles` 生成 `transcript.bilingual.md`
- `runExistingFolderAnalysis` 也生成双语文件

### 已有文件夹分析增强

- `readExistingTranscript` 优先读 `transcript.json` 获取真实 segments (含毫秒时间戳)
- Fallback 到 `transcript.txt` → `plainTextToTranscript` (按句末标点拆分)
- `guessLanguage(text)` CJK 占比检测

### UI

- `TranscriptContent` 组件重构: 使用 `paragraphs` prop (非重新按 gap 分组)
- "显示中文对照" checkbox，默认勾选
- `.paragraph-translation` 绿色左边框 + 深绿背景样式
- `AnalysisResultPayload.transcript` 新增 `paragraphs?` + `translation?`

### LLM 容错 + 临时文件清理

- `callLLM` 加 120s AbortController 超时，区分 timeout vs network error
- `runLlmAnalysis` 中 `generateAnalysisArticle` 失败 → catch 后保留 summary/keypoints/mindmap
- IPC error handler: 先 `killAllProcesses` → 等 800ms → `cleanupAnalysisFiles`
- `cleanupOrphanTempFiles()` 在流水线启动时清理上次残留
- `downloadAndParseSubtitles` 清理所有字幕文件 (之前只删第一个)

## Phase 3.7: 模型默认 / yt-dlp 更新 / 全语言原文 md / JS Runtime 修复 ✅

### 改动 (2026-07-02)

**1. yt-dlp YouTube 下载修复**:
- 问题: yt-dlp 弃用了无 JS runtime 的 YouTube 提取 → HTTP 403
- 修复: `download.ts` 传 `--js-runtimes node`（系统需安装 Node.js 且在 PATH）
- 新增 gotcha #19: yt-dlp YouTube 下载必须传 `--js-runtimes node`

**2. Whisper 模型默认值改为 large-v3**:
- 5 处改动: `VideoAnalysisPanel` useState、`runPipeline` 默认值、`transcribe()` 默认值、`checkWhisperDeps()` 默认值、`check-analysis-deps` IPC 调用
- 影响: 用户首次使用默认选中 large-v3 (~3GB)，依赖检查也检查 large-v3 模型文件

**3. yt-dlp 一键更新入口**:
- UI: 左侧面板底部并发滑块下方，"更新 yt-dlp" 按钮
- 交互: 点击 → 按钮禁用+旋转动画 → 全局日志实时显示 `yt-dlp -U` 输出 → 成功变绿色"重启应用"按钮
- 打包模式: `app.relaunch()` + `app.exit(0)` 自动重启
- 开发模式: 显示"请手动重启: Ctrl+C 后重新运行 pnpm dev"（因 vite dev server 会随进程退出）
- IPC: `update-ytdlp` handler (spawn yt-dlp -U, webContents.send 进度), `restart-app` handler
- Preload: `updateYtdlp()`, `restartApp()`, `onYtdlpUpdateProgress()`
- 类型: `env.d.ts` 新增对应方法签名

**4. 全语言原文 transcript.md**:
- 之前: 只有非中文内容生成 `transcript.bilingual.md`（原文+中文翻译对照），中文内容不生成 md
- 现在: 所有语言都生成 `transcript.md`（原文 markdown，段落+时间戳格式）
  - 中文视频: `transcript.md`（中文原文）
  - 非中文视频: `transcript.md`（原文）+ `transcript.bilingual.md`（双语对照）
- 字幕语言修复: `downloadAndParseSubtitles` 不再硬编码 `language: 'zh'`，改为从文件名提取真实语言代码

### 涉及文件

| 文件 | 改动 |
|------|------|
| `src/main/modules/download.ts` | `--js-runtimes node` 参数 |
| `src/main/modules/ipc.ts` | `update-ytdlp` + `restart-app` handlers (app + BrowserWindow import) |
| `src/preload/index.ts` | `updateYtdlp` / `restartApp` / `onYtdlpUpdateProgress` bridge |
| `src/renderer/src/env.d.ts` | 新 API 类型声明 |
| `src/renderer/src/App.tsx` | yt-dlp 更新按钮 + 进度/结果/重启逻辑 |
| `src/renderer/src/assets/App.css` | spin 动画 |
| `src/renderer/src/components/VideoAnalysisPanel/index.tsx` | 默认模型 large-v3 |
| `src/main/modules/analysis-pipeline.ts` | 默认模型 large-v3 / transcript.md 生成 / 字幕语言修复 |
| `src/main/modules/transcriber.ts` | 默认模型 large-v3 (两处) |

### 新 Gotchas

19. **yt-dlp YouTube 下载**: 必须传 `--js-runtimes node`，否则 YouTube 提取已弃用无 JS runtime 的模式，会导致 HTTP 403。系统需安装 Node.js 且在 PATH 中。
20. **yt-dlp 更新按钮**: `restart-app` handler 在 dev 模式下返回 false（不执行 relaunch），UI 显示手动重启提示。打包模式下正常 `app.relaunch()` + `app.exit(0)`。

---

## Phase 4: 优化 📋

- whisper-server 常驻模式 (见 `whisper-optimization.md`)
- 批量分析
- 跨视频问答/RAG
- 导出格式 (PDF/HTML)
- 分析模板优化 (TED 演讲等)

