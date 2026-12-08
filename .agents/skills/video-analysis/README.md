# Video Analysis Skill

Use this skill when working on Downloader Pro video analysis: transcript generation, LLM deep analysis, existing folder analysis, or analysis UI.

## Current Implementation

### Phase 1 — Transcript Generation ✅

- `src/main/modules/audio-extractor.ts` — ffmpeg 16kHz WAV extraction
- `src/main/modules/transcriber.ts` — whisper.cpp ASR (Vulkan GPU)
- `src/main/modules/analysis-pipeline.ts` — pipeline orchestration

Capabilities:
- Subtitle-first strategy: external subtitles → ASR fallback
- GPU: whisper.cpp Vulkan backend (Windows optional) / Metal (macOS Apple Silicon) with CPU fallback
- **Transcript formatting**: paragraph breaks based on segment gaps + sentence punctuation, timestamps
- **Bilingual translation**: `translator.ts` LLM paragraph translation (non-Chinese → Chinese), UI toggle, `transcript.bilingual.md`
- **Universal transcript.md**: all languages generate `transcript.md` (original text with paragraph timestamps); Chinese stays in original, non-Chinese also gets `transcript.bilingual.md`
- **Existing folder re-analysis**: reads `transcript.json` segments for precise paragraph grouping
- **yt-dlp update button**: one-click update with real-time progress, auto-restart (packaged) or manual restart prompt (dev)
- **Default model**: large-v3 (~3GB) for best accuracy
- **LLM resilience**: 120s timeout, article generation failure doesn't lose summary/keypoints/mindmap
- **Cleanup**: orphan temp file cleanup at pipeline start, kill-before-delete ordering
- Output: `{savePath}/article/{safeTitle}/` (transcript.txt, transcript.md, transcript.json, transcript.bilingual.md, README.md, analysis.md, analysis.prompt.md, analysis.json)

### Phase 2 — LLM Deep Analysis ✅

- `src/main/modules/llm-config.ts` — encrypted multi-provider config (`safeStorage`), universal local model scanner (Ollama `:11434` / llama.cpp `:8080` / LM Studio `:1234` / vLLM `:8000` / custom), cost estimator, dev-only `.env` fallback
- `src/main/modules/content-analyzer.ts` — prompts, multi-provider calls (OpenAI-compatible + native Anthropic), token usage tracking, article generation, content classification
- `src/main/modules/analysis-pipeline.ts` — URL pipeline + existing-folder pipeline + stage timing metrics + history archive scan/load/delete
- `src/main/prompts/` — 6 套分析预设 (news/knowledge/opinion/interview/tutorial/generic)
- `src/main/prompts/common.ts` — 公共规则 + 动态字数函数 (600-8000字)
- `src/main/prompts/classification.ts` — Stage 0 内容分类 prompt
- `src/main/prompts/index.ts` — prompt builder (buildChunkNotesPrompt / buildArticlePrompt)

Providers: DeepSeek (`deepseek-v4-flash` default / `deepseek-v4-pro` / `deepseek-chat` / `deepseek-reasoner`), OpenAI, Gemini, Claude, GLM, Qwen, Local (auto-scanned), Custom API, Codex CLI

Analysis pipeline:
1. **Stage 0** — Content classification: title+URL+前6000字符 → 判别类型 (置信度 ≥0.65)
2. **Stage 1** — Per-chunk structured note extraction with preset-specific tag schema
3. **Stage 2** — Article synthesis with preset-specific outline + dynamic word count
4. Ad/sponsor content filtered at extraction stage
5. Cross-chunk context bridging: chunk markers + continuity hints

Presets:
- `auto` (default) — auto-classify, fallback to `generic` if confidence < 0.65
- `news` — [EVENT]/[TIMELINE]/[ACTOR]/[CLAIM]/[UNVERIFIED]
- `knowledge` — [CONCEPT]/[EXPLANATION]/[EXAMPLE]/[MISCONCEPTION]
- `opinion` — [THESIS]/[ARG]/[ASSUMPTION]/[COUNTER]/[WEAKNESS]
- `interview` — [SPEAKER]/[QUESTION]/[ANSWER]/[STORY]/[QUOTE]
- `tutorial` — [GOAL]/[PREREQ]/[STEP]/[COMMAND]/[PITFALL]/[VERIFY]
- `generic` — [FC]/[OP]/[SP]/[RT] (original tagging system)

Dynamic word count (based on transcript length):
- <5000 chars → 800-1500 字
- 5000-15000 chars → 1500-3500 字
- >15000 chars → 3000-8000 字

Output files:
- `analysis.md` — primary reading artifact (deep analysis article)
- `analysis.prompt.md` — prompt/rules audit trail (includes preset + classification info)
- `analysis.json` — structured cache (includes analysisPreset + classification)

Existing folder analysis:
- Priority: `transcript.json` (real segments) > `transcript.txt` > `transcript.md` > `transcript.llm.md` > README
- `transcript.json` segments provide real timestamps → precise paragraph grouping
- Uses `select-analysis-folder` IPC (does NOT modify download path)

### CLI Logs & Progress (Phase 3.6)

- Log interval: ~10% per stage (was 25%)
- Each log line includes elapsed time
- Real progress: audio extraction uses `elapsed/duration`, download/transcription use subprocess output
- Error messages include stderr tail (last 300 chars)
- Error banner has copy button → one-click copy to clipboard
- Stage label `下载` (generic) not `下载视频` — messages disambiguate subtitle vs video download

### GUI Features (Phase 3.8 Marathon HUD)
- Frameless Marathon HUD console with bundled local `Barlow Condensed` + `JetBrains Mono` + `Noto Sans SC` fonts
- Connected 5-stage pipeline track + live Pipeline Telemetry Monitor during execution (granular LLM sub-steps + live log stream)
- Post-analysis Run Summary Strip: total duration, per-stage timings, LLM token usage & estimated cost
- Built-in Analysis History Archive (`[历史 N]` / `[要点 M]`): scans `{savePath}/article/*`, shows disk usage, instant zero-token reload, open folder, and 2-click delete
- Unified tabs: 01 文章 / 02 摘要 / 03 要点 / 04 导图 / 05 转录 (chapter banners + stacked olive bilingual translation blocks)


### Phase 3 — OCR 硬字幕提取 ✅

- `src/main/modules/ocr-extractor.ts`
- `resources/ocr/ocr_worker.py`
- Engine: RapidOCR (ONNX Runtime + DirectML)

### Phase 3.5 — ASR+OCR 交叉验证 ✅

`ocr` strategy in pipeline: parallel ASR+OCR → crossValidate → merged output.

### Known Issues

**OCR:**
1. Encoding: `PYTHONIOENCODING=utf-8` critical
2. GPU: monkey-patch RapidOCR `is_dml_available()`
3. Noise: cropBottom + text filters needed
4. numpy<2 required

**Download:**
5. yt-dlp YouTube requires `--js-runtimes node` or HTTP 403
6. yt-dlp must be updated frequently (YouTube extraction changes)

**Models:**
7. Default: large-v3 (~3GB); medium available (~1.5GB)

## Next: Phase 4 📋

whisper-server, batch, RAG, export formats

## Reference Files

- `plan.md` — overall technical plan (all phases)
- `phase2-llm-analysis.md` — Phase 2 design notes and prompt strategy
- `whisper-optimization.md` — whisper-server persistent mode (future optimization)

## Verification

```bash
npx tsc --noEmit -p tsconfig.node.json --composite false
npx tsc --noEmit -p tsconfig.web.json --composite false
pnpm dev
```
