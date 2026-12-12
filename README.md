# Downloader Pro

English | [简体中文](README.zh-CN.md)

**Downloader Pro** is a cross-platform desktop application (Windows x64 & macOS Apple Silicon `arm64`) built with Electron, React, and TypeScript. It combines multi-site video/audio/subtitle downloading, local `whisper.cpp` ASR transcription, optional burned-in subtitle OCR, and multi-provider LLM deep analysis in one streamlined workspace.

---

## Key Features

- **Multi-Site Video, Audio & Subtitle Downloads**: Powered by `yt-dlp` and a built-in HLS sniffer with 12-thread concurrent segment downloading, in-memory AES-128 decryption, `.hls-cache` segment-level resume, unified pause/resume across engines, tactical batch queue operations, and configurable network proxy modes (`System` by default, `Direct`, or `Custom`) shared across downloads, runtime/model installers, and app updates.
- **Local Whisper ASR Transcription**: Runs `whisper.cpp` locally across six preset models (`tiny`, `base`, `small`, `medium`, `large-v3-turbo`, `large-v3`).
  - **Windows x64**: Includes a baseline CPU engine out of the box and supports one-click on-demand Vulkan GPU engine installation with automatic CPU fallback.
  - **macOS Apple Silicon (`arm64`)**: Uses native Metal GPU acceleration out of the box.
- **In-App Runtime & Model Center**:
  - Download Whisper models with `HuggingFace` official / `hf-mirror` source switching, single-source `.part` resume, and mandatory SHA256 verification.
  - Configure a custom model storage directory, import existing `ggml-*.bin` files, or remove unused models.
  - Auto-detect or install a managed **Deno** JS runtime (`userData/runtimes/`) for YouTube JS challenges.
  - Scan or bootstrap an isolated **RapidOCR** Python environment (`userData/ocr-venv/`) with DirectML / CoreML / CPU detection.
  - Detect local LLM servers (Ollama, LM Studio, llama.cpp) with quick-start pull commands.
- **Multi-Provider LLM Deep Analysis**: Supports DeepSeek, OpenRouter, OpenAI, Gemini, Claude, GLM, Qwen, and local OpenAI-compatible endpoints. API keys and cookies are encrypted with the OS keychain (`electron.safeStorage`) with atomic writes and no plaintext fallback.
- **Bilingual UI & Decoupled AI Output**: Full English and Simplified Chinese localization (`i18next`), with independent AI analysis output language and translation target controls.
- **Built-in Dual-Platform Auto-Updater**: Checks GitHub Releases (`Tx77/downloader-pro-releases`) with delta blockmap support, active-job restart protection, native NSIS installation on Windows, and atomic `manual-zip` (`ditto`) self-update with automatic rollback on macOS.

---

## Installation & First Launch

Download the latest installer or archive from [Releases](https://github.com/Tx77/downloader-pro-releases/releases):

- **Windows (x64)**: `downloader-pro-<version>-setup.exe`
- **macOS (Apple Silicon `arm64`)**: `downloader-pro-<version>-arm64.dmg` (or `.zip`)

> **Important Note on Unsigned Builds**
> Open-source builds are currently distributed without paid EV/Apple Developer certificates. Your OS may show a security prompt on first launch:

### Windows SmartScreen
1. Double-click the installer or app executable.
2. If Windows Defender SmartScreen displays **"Windows protected your PC"**, click **More info**.
3. Click **Run anyway** to proceed.

### macOS Gatekeeper (Apple Silicon `arm64`)
1. Open the `.dmg` and drag **Downloader Pro.app** into **Applications**.
2. Option A (UI): Right-click (or `Control`-click) **Downloader Pro.app** -> **Open**, or go to **System Settings -> Privacy & Security -> Open Anyway**.
3. Option B (Terminal): Clear the quarantine attribute:
   ```bash
   xattr -cr "/Applications/Downloader Pro.app"
   ```
   *(A copy of these instructions is also bundled inside the DMG as `First Launch Help.txt`.)*

---

## Quick Start (Runtime Setup)

1. Open **CONFIG -> Network** if your environment requires a `System` or `Custom` HTTP/SOCKS proxy.
2. Open **CONFIG -> Runtime & Model Center**:
   - Download a recommended Whisper model (e.g. `small` for quick CPU runs or `large-v3-turbo` for high accuracy).
   - *(Windows)* Optionally download the **Vulkan GPU Engine** for faster transcription.
   - *(YouTube users)* Install the managed **Deno** JS runtime if system `node` / `deno` is not present.
3. Open **CONFIG -> LLM** to configure an API key (stored in your OS keychain) or select a local Ollama/LM Studio model.

---

## Build from Source

### Prerequisites
- **Node.js** v20+ (v22 LTS recommended)
- **pnpm** v8+
- **Python 3.8+** *(optional, only needed for RapidOCR burned-in subtitle extraction)*

### Steps

```bash
# 1. Clone the repository
git clone https://github.com/Tx77/downloader-pro-releases.git
cd downloader-pro-releases

# 2. Install JS dependencies
pnpm install

# 3. Download & verify pinned external binaries (yt-dlp, LGPL FFmpeg, whisper-cli)
# Windows x64:
node scripts/setup-dev-bins.mjs --platform win-x64
# macOS Apple Silicon:
node scripts/setup-dev-bins.mjs --platform darwin-arm64

# 4. Run in development mode
pnpm dev

# 5. Typecheck, lint, test, and build
node --test tests/*.test.mjs
npx tsc --noEmit -p tsconfig.node.json --composite false
npx tsc --noEmit -p tsconfig.web.json --composite false
pnpm lint
pnpm build
```

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for architecture details, LGPL FFmpeg rules (`--strict-lgpl`), updater testing env vars, and packaging instructions.

---

## Contributing & Security

- Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.
- To report a security vulnerability privately, follow [SECURITY.md](SECURITY.md).
- Release history is tracked in [CHANGELOG.md](CHANGELOG.md).

---

## License & Disclaimer

- Application source code is licensed under the [MIT License](LICENSE).
- External CLI tools (`yt-dlp`, LGPL-shared `FFmpeg` / `FFprobe`, `whisper.cpp`, and optional `RapidOCR`) are invoked as standalone subprocesses under their respective licenses; see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
- **Lawful Use Disclaimer**: Downloader Pro is intended solely for personal learning, accessibility, research workflows, and archiving content you own or have permission to download. Users are solely responsible for complying with applicable copyright laws and platform terms of service.
