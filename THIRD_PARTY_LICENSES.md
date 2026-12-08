# Third-Party Licenses & Notices

Downloader Pro bundles or invokes the following open-source components as standalone external tools or packages. Each component remains subject to its respective upstream license.

## External CLI / Runtime Tools (Invoked as Standalone Subprocesses)

1. **yt-dlp**
   - License: Unlicense (Public Domain)
   - Upstream: https://github.com/yt-dlp/yt-dlp

2. **FFmpeg & FFprobe**
   - License: GNU Lesser General Public License (LGPL) v2.1 or later (when distributed as LGPL shared builds)
   - Upstream: https://ffmpeg.org/
   - Notice: FFmpeg is invoked strictly as an external subprocess binary (`ffmpeg` / `ffprobe`) without linking into the Electron main application. Source code for upstream FFmpeg builds is available from https://ffmpeg.org/download.html#get-sources.

3. **whisper.cpp**
   - License: MIT License
   - Upstream: https://github.com/ggml-org/whisper.cpp

4. **RapidOCR** (Optional external Python dependency for burned-in subtitle OCR)
   - License: Apache License 2.0
   - Upstream: https://github.com/RapidAI/RapidOCR

## Application Frameworks & Fonts

5. **Electron** — MIT License (https://github.com/electron/electron)
6. **React / React DOM** — MIT License (https://github.com/facebook/react)
7. **Lucide Icons** — ISC License (https://github.com/lucide-icons/lucide)
8. **Bundled Fonts** (`@fontsource/barlow-condensed`, `@fontsource/jetbrains-mono`, `@fontsource/noto-sans-sc`) — SIL Open Font License (OFL) 1.1

## Lawful Use Disclaimer

Downloader Pro is intended solely for personal learning, accessibility, archiving content you own or have permission to download, and research workflows. Users are solely responsible for complying with applicable copyright laws and platform terms of service.
