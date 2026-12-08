# Changelog

All notable changes to **Downloader Pro** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
