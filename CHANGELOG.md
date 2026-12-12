# Changelog

All notable changes to **Downloader Pro** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.1] - 2026-12-12

### Fixed
- **Incremental Update Ratio Bar & Completed Copy (`UpdateModal`)**:
  - Replaced the partially-filled delta savings bar with a 100%-filled two-segment composition bar (solid downloaded delta + hatched locally reused cache) with a legend, and updated downloaded-state copy so completed incremental updates no longer look like stalled downloads.

## [1.1.0] - 2026-12-12

### Added
- **Multi-Threaded HLS Concurrent Downloader & Segment-Level Resume**:
  - Added pure M3U8 parser (`src/main/modules/hls-playlist.ts`) supporting Master Playlist highest-bitrate selection, `#EXT-X-MAP`, `#EXT-X-KEY` AES-128 key rotation & sequence IV derivation, plus automatic fallback classification for live streams, `SAMPLE-AES`, and `#EXT-X-BYTERANGE`.
  - Added 12-worker concurrent HLS engine (`src/main/modules/hls-downloader.ts`) with shared `Promise` key caching, in-memory AES-128-CBC decryption, `429`/`503` adaptive rate limiting, `401`/`403` cache-preserving expiry guidance, `.hls-cache/<cacheKey>/` cross-signature segment resume, local `ffmpeg` lossless remuxing, and automatic cache cleanup on task deletion (`ipc.ts`).
- **Tactical Batch Queue Operations & Slot Selection**:
  - Added dual-mode queue toolbar (`PAUSE ALL` / `RESUME ALL` / `BATCH` toggle in normal view; `SELECT ALL`, `CLEAR`, `PAUSE (N)`, `RESUME (N)`, `DELETE (N)`, and `DONE` in batch mode).
  - Integrated sharp geometric selection toggles into the `[01]` card index rail with quick-click entry, `Shift+Click` range selection, `Esc` exit, and batch delete safety (pausing active tasks before removing files/caches).
- **Shared Progress State Machine, Format Utilities & Tests**:
  - Added `src/shared/download-progress.ts`, `src/main/modules/ytdlp-format-utils.ts`, and automated test suites `tests/hls-sniffer.test.mjs`, `tests/hls-downloader.test.mjs`, and `tests/download-progress.test.mjs`.

### Changed
- **Unified Pause / Resume / Retry Interaction**:
  - Both `yt-dlp` and HLS tasks now use unified `[Pause]` and `[Resume]` actions (`yt-dlp` pause preserves `.part` resume files; deleting cleans all temp files and `.hls-cache`).
- **Global Telemetry Panel & Format Ordering**:
  - Unified left telemetry readout (`active/max ACTIVE`, `TOTAL` throughput, longest `MAX ETA`, and waiting `QUEUED` count).
  - Prioritized direct HTTPS streams with exact `filesize` ahead of `m3u8_native` fragmented streams at the same resolution and labeled unmeasured `m3u8_native` streams as `Unknown (HLS)` instead of peak-bitrate estimates.
  - Switched default network proxy mode to `system`.

### Fixed
- Fixed Electron 39 `session.fetch` `ERR_BLOCKED_BY_CLIENT` / `ERR_FAILED` rejections on `Referer` / `Origin` headers via `splitElectronFetchHeaders()` + `referrer` / `onBeforeSendHeaders`, and added timeout guards to `sniffHls()` play-kick, stream probing, and cookie lookup.
- Fixed `yt-dlp` fragmented stream (`(frag X/Y)`) transient `100%` jumping progress to `85%`, subtitle `100%` leaking into video progress, and early `of ~ ...` estimate peaks locking reported total size.

## [1.0.0] - 2026-12-08

### Added
- **Runtime & Model Center (CONFIG)**:
  - Whisper model manager covering `tiny`, `base`, `small`, `medium`, `large-v3-turbo`, and `large-v3` with HuggingFace / `hf-mirror` switching, single-source `.part` resume, mandatory SHA256 verification, custom model folder selection, local `ggml-*.bin` import, and delete/default selection.
  - On-demand Windows Vulkan GPU `whisper-cli` engine download with automatic fallback to the bundled CPU engine; native Metal GPU support on macOS Apple Silicon (`arm64`).
  - Managed **Deno** JS runtime detector & one-click downloader (`userData/runtimes/`) integrated with `yt-dlp` YouTube challenge handling.
  - **RapidOCR** environment scanner & managed `userData/ocr-venv/` installer supporting DirectML / CoreML / CPU, plus local LLM server discovery (Ollama / LM Studio / llama.cpp).
- **Full EN / ZH Localization**:
  - Added `i18next` + `react-i18next` across renderer components, main-process status/error messages, bilingual AI analysis prompts, and bilingual Windows installer dialogs.
  - Decoupled AI output language (`analysisOutputLanguage`) from UI language (`uiLanguage`) and translation target (`translationLanguage`).
- **Dual-Platform Release Hardening & Auto-Updater**:
  - Added `build/afterPack.cjs` configuring Electron Fuses, macOS `arm64` bundle/binary ad-hoc signing, and `.env` packaging guard, plus `build/First Launch Help.txt` in macOS DMGs.
  - Added `AppUpdaterService` (`electron-updater` NSIS on Windows + `manual-zip` `.blockmap` / `ditto` atomic replacement & rollback on macOS) with active-job restart guard and Marathon HUD `UpdateModal`.
  - Added `.github/workflows/release.yml` for cross-platform release builds to `Tx77/downloader-pro-releases`.
- **Security & Open-Source Hygiene**:
  - Added configurable proxy modes (`direct` / `system` / `custom`) via `src/main/modules/network-config.ts`.
  - Enforced `electron.safeStorage` + `atomicWriteFileSecureSync` for API keys and cookies without plaintext fallback.
  - Added `scripts/setup-dev-bins.mjs` (with `--strict-lgpl`), `docs/DEVELOPMENT.md`, `LICENSE`, `THIRD_PARTY_LICENSES.md`, `.env.example`, and automated `node --test` suites.
