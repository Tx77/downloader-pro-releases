# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| 1.0.x   | Yes       |
| < 1.0.0 | No        |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

If you discover a security issue (such as credential leakage, Electron sandbox/fuse bypass, path traversal in IPC handlers, unsafe shell/process invocation, or update verification bypass):

1. Open a private vulnerability report via **GitHub Security Advisories** on `https://github.com/Tx77/downloader-pro-releases/security/advisories/new`.
2. Include a clear description, affected version and OS/architecture, minimal reproduction steps, and potential impact.

You can expect an initial acknowledgment within 72 hours and updates as we investigate and prepare a fix.

## Security Design Overview

- **Renderer Isolation & Electron Fuses**: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true` on renderer windows, and production Electron Fuses (`RunAsNode=false`, `EnableCookieEncryption=true`, `EnableNodeOptionsEnvironmentVariable=false`, `EnableNodeCliInspectArguments=false`, `OnlyLoadAppFromAsar=true`) enforced in `build/afterPack.cjs`.
- **Encrypted Credential Storage**: LLM API keys (`src/main/modules/llm-config.ts`) and site cookies (`src/main/modules/cookie.ts`) are encrypted with `electron.safeStorage` and written atomically with restrictive permissions (`0o600` on POSIX via `src/main/modules/secure-fs.ts`). When OS keychain encryption is unavailable, secrets remain in memory only and are never written in plaintext or logged.
- **Verified Runtime & Update Artifacts**: Whisper models, JS runtimes, and engine archives downloaded via the Runtime & Model Center enforce SHA256 verification before atomic placement; app updates verify SHA512 metadata from `latest*.yml`.
- **Dev-Only `.env` Isolation**: Environment variables from `.env` are only read when `!app.isPackaged`, and packaged builds fail if `.env` leaks into app resources.
