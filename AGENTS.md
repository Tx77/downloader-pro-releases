# Downloader Pro - Agent Instructions

This repository is a cross-platform (Windows x64 + macOS Apple Silicon arm64) Electron desktop app for downloading videos and generating transcripts + LLM deep analysis.

## Architecture & Key Files

- `src/shared/app-meta.ts` — Centralized product metadata, repo identifiers, and shared network config types (update here when renaming)
- `src/shared/download-progress.ts` — Pure download progress state machine, fragment-safe percentage mapping, and multi-task ETA helpers
- `src/main/index.ts` — Window creation (Windows frameless / macOS `hiddenInset`), macOS native Edit/App menu, startup cleanup
- `src/main/modules/hls-playlist.ts` — Pure TypeScript M3U8 parser (Master/Media), AES-128 IV derivation, and fallback classification (no Electron imports)
- `src/main/modules/hls-downloader.ts` — 12-worker concurrent HLS downloader, AES-128-CBC decryption, `.hls-cache` resume, local `ffmpeg` merge, and cache cleanup
- `src/main/modules/hls-sniffer-utils.ts` — Pure HLS sniffer HTML extraction, Electron fetch header splitting, and metric helpers
- `src/main/modules/ytdlp-format-utils.ts` — `yt-dlp` format resolution ranking and filesize formatting helpers
- `src/main/modules/network-config.ts` — User-configurable proxy (`direct` / `system` / `custom`), shared across yt-dlp, HLS sniffer, and updater
- `src/main/modules/secure-fs.ts` — Atomic file write helper (`0o600` on POSIX)
- `src/main/modules/process-utils.ts` — Cross-platform `spawnManaged` & `killProcessTree` (`taskkill` on Windows, process group `SIGTERM`/`SIGKILL` on POSIX)
- `src/main/modules/llm-config.ts` — Multi-provider LLM presets (DeepSeek, OpenRouter, OpenAI, Gemini, Claude, GLM, Qwen, Local, Custom, Codex CLI) and `safeStorage` credential store
- `src/main/modules/cookie.ts` — Encrypted cookie store (`safeStorage`) & temporary Netscape cookie file lifecycle
- `src/main/modules/content-analyzer.ts` — LLM prompts, providers, and two-stage article synthesis
- `src/main/modules/analysis-pipeline.ts` — Pipeline orchestration (subtitle-first / ASR / OCR), IPC handlers, and output files (`analysis.md`, `analysis.prompt.md`, `analysis.json`)
- `src/main/modules/transcriber.ts` — Adaptive whisper.cpp ASR runner
- `src/main/modules/ocr-extractor.ts` & `resources/ocr/ocr_worker.py` — Cross-platform RapidOCR worker (DirectML / CoreML / CPU)
- `src/preload/index.ts` & `src/renderer/src/env.d.ts` — Preload API exposure and renderer TypeScript declarations
- `src/renderer/src/components/VideoAnalysisPanel/` & `AnalysisResultCard/` — Analysis UI
- `docs/DEVELOPMENT.md` — Cross-platform developer setup guide
- `.claude/skills/video-analysis/README.md` — Video analysis skill entrypoint

## Do Not Touch Unless Asked

- `src/main/modules/subtitle-parser.ts`
- Core yt-dlp progress regexes, `cp936` decoding, and subtitle download flow in `src/main/modules/download.ts`

## Security & Cross-Platform Invariants

- **Never persist credentials in plaintext**: API keys (`llm-config.ts`) and cookies (`cookie.ts`) must use `electron.safeStorage` + `atomicWriteFileSecureSync`. If keychain encryption is unavailable, keep secrets in process memory only and inform the user.
- **Never log API keys or cookies**.
- **No hardcoded local proxies or machine-specific paths**: Always read proxy settings from `network-config.ts` and resolve binaries via `getBinaryPath()` (`win-x64/` / `darwin-arm64/`).
- **Track every spawned process** in task `processSet` and terminate via `killProcessTree()` / `spawnManaged()`.
- **Windows whisper/yt-dlp stdout** → decode with `iconv-lite` `cp936` on `win32`, `utf8` on POSIX.
- **Dev-only `.env`**: Only read when `!app.isPackaged`.
- **Use `select-analysis-folder`** for folder selection in the analysis panel (not `select-folder`).

## Key Rules for LLM Analysis

- Reader-facing output = `analysis.md` (Markdown article, not JSON)
- Prompt audit output = `analysis.prompt.md`
- `analysis.json` = machine cache, not for humans
- Existing folder candidate files: `transcript.txt` > `transcript.md` > `transcript.llm.md` > README `## 转录文本` section only
- Ad/sponsor content must be filtered out
- Article `max_tokens` = 8192

## Typecheck, Lint & Build

```bash
npx tsc --noEmit -p tsconfig.node.json --composite false
npx tsc --noEmit -p tsconfig.web.json --composite false
pnpm lint
pnpm build
```
