# Contributing to Downloader Pro

Thank you for your interest in contributing to **Downloader Pro**!

## Prerequisites

- **Node.js** v20+ (v22 LTS recommended)
- **pnpm** v8+
- **Python 3.8+** *(optional, only if testing RapidOCR extraction)*

## Development Setup

1. Fork and clone `https://github.com/Tx77/downloader-pro-releases`.
2. Install dependencies:
   ```bash
   pnpm install
   ```
3. Prepare platform binaries in `resources/bin/` (git-ignored):
   ```bash
   node scripts/setup-dev-bins.mjs --platform win-x64   # or darwin-arm64
   node scripts/setup-dev-bins.mjs --verify-only --strict-lgpl
   ```
4. *(Optional)* Copy `.env.example` to `.env` for dev-only API keys. **Never commit `.env` or any real credentials.**
5. Start development mode:
   ```bash
   pnpm dev
   ```

## Project Conventions & Invariants

- **Single Source of Metadata**: Product names, repo slug (`Tx77/downloader-pro-releases`), and app IDs live in `src/shared/app-meta.ts`. Do not hardcode alternative repo/product names elsewhere.
- **No Binaries or Secrets in Git**: Never commit `.env`, API keys, cookies, or executables under `resources/bin/`.
- **Secure Storage**: Any persistent credentials must use `electron.safeStorage` and `atomicWriteFileSecureSync` (`src/main/modules/secure-fs.ts`) with no plaintext fallback or logging.
- **LGPL FFmpeg Compliance**: Always keep FFmpeg distributed as an external LGPL-shared subprocess (`ffmpeg -version` must not enable `--enable-gpl`).
- **Process Management**: Track all spawned child processes via `spawnManaged()` / task `processSet` and terminate via `killProcessTree()`.
- **Localization**: Update both `src/renderer/src/i18n/locales/en.json` and `zh.json` when adding UI strings (verified by `tests/i18n-phase-c.test.mjs`).

## Required Checks Before Opening a PR

Run all checks cleanly in your local environment (exact commands for Windows PowerShell 5.1 shown):

```powershell
node --test tests/runtime-phase-b.test.mjs tests/i18n-phase-c.test.mjs tests/updater-phase-d.test.mjs tests/opensource-readiness.test.mjs
npx tsc --noEmit -p tsconfig.node.json --composite false
npx tsc --noEmit -p tsconfig.web.json --composite false
pnpm lint
pnpm build
```

## Pull Request Process

1. Keep PRs focused on a single feature or bug fix.
2. Fill out `.github/PULL_REQUEST_TEMPLATE.md`.
3. Confirm all checks above pass without introducing new TypeScript or ESLint errors.
