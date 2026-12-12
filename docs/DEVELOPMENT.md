# Development Guide (Windows x64 & macOS Apple Silicon arm64)

## Prerequisites

- **Node.js**: v20+ (v22 LTS recommended)
- **pnpm**: v8+ (`corepack enable` or `npm install -g pnpm`)
- **Python 3.8+** *(optional)*: only needed if using burned-in subtitle OCR (`rapidocr`)

## Repository Layout

```text
src/
├── shared/
│   ├── app-meta.ts         # Centralized product name, repo slugs, and shared network types
│   ├── download-progress.ts# Pure progress state machine and multi-task ETA helpers
│   ├── runtime-types.ts    # Runtime & Model Center IPC contracts
│   └── runtime-catalog.ts  # Whisper model catalog, Deno & Vulkan engine SHA256 manifests
├── main/                   # Electron main process, download-manager, runtime-manager, pipeline
├── preload/                # contextBridge APIs
└── renderer/               # React + TypeScript UI (including RuntimeCenter in CONFIG)
resources/
├── bin/                    # External binaries (git-ignored, NEVER commit binaries)
│   ├── win-x64/            # Windows x64 binaries (CPU whisper-cli + LGPL-shared ffmpeg + yt-dlp)
│   ├── darwin-arm64/       # macOS arm64 binaries (Metal whisper-cli + LGPL ffmpeg + yt-dlp)
│   └── models/             # Optional dev-only Whisper ggml-*.bin fallback
└── ocr/ocr_worker.py       # Optional RapidOCR worker
scripts/
└── setup-dev-bins.mjs      # Pinned binary setup & LGPL FFmpeg verification script
build/                      # Icons, NSIS hooks, and Windows WPF installer splash source
```

## Setup

1. Install JS dependencies:
   ```bash
   pnpm install
   ```

2. Prepare & verify external binaries in `resources/bin/<platform>/` (never commit `resources/bin/` binaries to Git):
   ```bash
   # Preview planned downloads and SHA256 pins
   node scripts/setup-dev-bins.mjs --dry-run

   # Download & verify pinned yt-dlp + CPU whisper-cli + LGPL-shared FFmpeg (Windows x64)
   node scripts/setup-dev-bins.mjs --platform win-x64

    # Audit local binaries & verify FFmpeg contains no --enable-gpl flag (strict fails if unknown flags)
    node scripts/setup-dev-bins.mjs --verify-only --strict-lgpl
    ```
    - **LGPL FFmpeg requirement**: Packaged releases must use **LGPL-shared** builds (`ffmpeg -version` must NOT include `--enable-gpl`). `electron-builder.yml` explicitly excludes `*.old`, `whisper-server*`, `ggml-vulkan.dll`, `models/**`, and `backup-cpu/**` from `extraResources`.
    - **CI Release requirement (`.github/workflows/release.yml`)**: Before triggering a tagged macOS release workflow, set the GitHub repository variable `FFMPEG_SRC_SHA256` to the verified SHA256 digest of the pinned `ffmpeg-7.1.1.tar.xz` source tarball (the workflow fails fast if unset).
    - **Windows (`resources/bin/win-x64/`)**: `yt-dlp.exe`, `ffmpeg.exe`, `ffprobe.exe` (LGPL-shared + `.dll`s), CPU-only `whisper-cli.exe` (`whisper.dll`, `ggml.dll`, `ggml-base.dll`, `ggml-cpu*.dll`). Optional Vulkan GPU engine is installed on-demand at runtime into `<userData>/whisper-engines/vulkan-win-x64/`.
    - **macOS (`resources/bin/darwin-arm64/`)**: `yt-dlp`, `ffmpeg`, `ffprobe` (LGPL), `whisper-cli` (Metal-enabled). Ensure executable permissions (`chmod +x`).

3. **Runtime & Model Center (`userData` layout)**:
   - Whisper models (`tiny` / `base` / `small` / `medium` / `large-v3-turbo` / `large-v3`): stored in `<userData>/whisper-models/` (or user-selected custom folder). Manageable in-app under **CONFIG -> Runtime & Model Center** with official HuggingFace / `hf-mirror` switching, single-source `.part` resume, and mandatory SHA256 verification.
   - Windows Vulkan GPU engine: `<userData>/whisper-engines/vulkan-win-x64/` (auto-falls back to CPU engine if GPU init/run fails).
   - Managed JS Runtime (Deno for YouTube `yt-dlp` challenges): `<userData>/runtimes/deno(.exe)`.
   - Managed OCR virtual environment: `<userData>/ocr-venv/` (`rapidocr` + `onnxruntime-directml` on Windows, `onnxruntime` on macOS).

4. *(Optional)* Configure dev-only API keys:
   ```bash
   cp .env.example .env
   ```
   Packaged builds ignore `.env` and `process.env`; keys configured in the UI are encrypted via OS Keychain (`electron.safeStorage`).

5. **Auto-Updater Local Testing Environment Variables** *(optional)*:
   - `DOWNLOADER_UPDATE_URL`: Point `AppUpdaterService` at a local or mirror `generic` HTTP feed serving `latest.yml` / `latest-mac.yml`.
   - `DOWNLOADER_DISABLE_DELTA=1`: Force full installer/ZIP download instead of `.blockmap` delta patching.

## Common Commands

```bash
# Start dev mode
pnpm dev

# Regenerate Windows NSIS installer splash executable (requires Windows .NET csc)
pnpm build:splash

# Unit tests (Node 24 native test runner)
node --test tests/*.test.mjs

# Typecheck
npx tsc --noEmit -p tsconfig.node.json --composite false
npx tsc --noEmit -p tsconfig.web.json --composite false

# Lint & Build
pnpm lint
pnpm build
```
