# Downloader Pro

[English](README.md) | 简体中文

**Downloader Pro** 是一款基于 Electron + React + TypeScript 构建的跨平台桌面应用（支持 Windows x64 与 macOS Apple Silicon `arm64`），集成多站点视频/音频/字幕下载、本地 `whisper.cpp` 语音转文字、可选硬字幕 OCR 提取以及多服务商 LLM 深度内容分析。

---

## 核心特性

- **多站点视频、音频与字幕下载**：基于 `yt-dlp` 与内置 HLS 嗅探器，支持 12 线程并发拉片、内存 AES-128 解密、`.hls-cache` 分片级断点续传、跨引擎统一的暂停/继续交互与战术批量操作，默认跟随系统代理（`System` / `Direct` / `Custom`）并同步应用于下载、组件拉取与应用自更新。
- **本地 Whisper 语音转录**：基于 `whisper.cpp` 提供 6 档预设模型（`tiny`、`base`、`small`、`medium`、`large-v3-turbo`、`large-v3`）。
  - **Windows x64**：内置通用 CPU 引擎保底可用，并支持在应用内按需下载 Vulkan GPU 引擎，初始化或运行失败时自动回退至 CPU。
  - **macOS Apple Silicon (`arm64`)**：原生使用内置 Metal GPU 加速。
- **应用内组件与模型管理中心（Runtime & Model Center）**：
  - 支持 `HuggingFace 官方` / `hf-mirror 国内镜像` 切换、单源 `.part` 断点续传与下载后强制 SHA256 校验。
  - 支持自定义 Whisper 模型存储目录、导入本地已有 `ggml-*.bin` 文件及删除管理。
  - 自动探测系统或按需安装托管版 **Deno** JS Runtime（`userData/runtimes/`），解决 YouTube JS challenge / 403 问题。
  - 支持扫描或一键创建独立 **RapidOCR** 虚拟环境（`userData/ocr-venv/`），自动识别 DirectML / CoreML / CPU 后端。
  - 扫描本地 LLM 服务（Ollama / LM Studio / llama.cpp）并提供快速拉取命令指引。
- **多服务商 LLM 深度分析**：支持 DeepSeek、OpenRouter、OpenAI、Gemini、Claude、GLM、Qwen 及本地 OpenAI 兼容服务。API Key 与 Cookie 均通过系统钥匙串（`electron.safeStorage`）加密并原子写盘，禁止明文存储与日志打印。
- **中英文双语与解耦输出语言**：UI 与主进程全面中英双语化（`i18next`），AI 分析输出语言与翻译目标语言独立可控。
- **双端自动更新**：对接 GitHub Releases（`Tx77/downloader-pro-releases`），支持增量 blockmap、运行中任务重启拦截、Windows NSIS 原生更新，以及 macOS 无签名包专用的 `manual-zip` (`ditto`) 原子自更新与失败回滚。

---

## 下载安装与首次启动指引

前往 [Releases 页面](https://github.com/Tx77/downloader-pro-releases/releases) 下载对应平台安装包：

- **Windows (x64)**：`downloader-pro-<version>-setup.exe`
- **macOS (Apple Silicon `arm64`)**：`downloader-pro-<version>-arm64.dmg`（或 `.zip`）

> **无签名开源版本首次启动提示**
> 当前开源发行版未使用付费商业代码签名证书，首次运行可能出现系统安全拦截提示，按下方步骤放行即可：

### Windows SmartScreen 拦截放行
1. 双击运行安装程序或主程序。
2. 若出现 **“Windows 已保护你的电脑”** 弹窗，点击 **“更多信息”**。
3. 点击 **“仍要运行”** 即可继续安装或启动。

### macOS Gatekeeper 放行（Apple Silicon `arm64`）
1. 打开 `.dmg` 并将 **Downloader Pro.app** 拖入 **Applications（应用程序）** 文件夹。
2. 方式一（系统设置）：前往 **系统设置 -> 隐私与安全性**，在安全拦截提示旁点击 **“仍要打开”**。
3. 方式二（终端命令）：移除隔离属性后正常启动：
   ```bash
   xattr -cr "/Applications/Downloader Pro.app"
   ```
   *（DMG 镜像内亦附带了双语版 `First Launch Help.txt` 供随时查看。）*

---

## 快速上手

1. 若网络环境需要代理，先前往 **CONFIG -> 网络设置** 选择系统代理或填写自定义代理地址。
2. 前往 **CONFIG -> 组件与模型管理中心**：
   - 下载推荐的 Whisper 模型（如轻量 `small` 或高精度 `large-v3-turbo`）。
   - *（Windows 用户）* 如需 GPU 加速，可按需下载 **Vulkan GPU 引擎**。
   - *（YouTube 下载）* 若本机未安装 `node` / `deno`，可一键安装托管 **Deno**。
3. 前往 **CONFIG -> LLM 配置** 填写 API Key（加密保存在系统钥匙串中）或选用本地 Ollama / LM Studio 模型。

---

## 从源码构建

### 环境要求
- **Node.js** v20+（推荐 v22 LTS）
- **pnpm** v8+
- **Python 3.8+** *（可选，仅在使用硬字幕 OCR 时需要）*

### 构建步骤

```bash
# 1. 克隆仓库
git clone https://github.com/Tx77/downloader-pro-releases.git
cd downloader-pro-releases

# 2. 安装依赖
pnpm install

# 3. 下载并校验固定版本外部二进制（yt-dlp、LGPL FFmpeg、whisper-cli）
# Windows x64：
node scripts/setup-dev-bins.mjs --platform win-x64
# macOS Apple Silicon：
node scripts/setup-dev-bins.mjs --platform darwin-arm64

# 4. 启动开发模式
pnpm dev

# 5. 运行测试、类型检查、Lint 与构建
node --test tests/*.test.mjs
npx tsc --noEmit -p tsconfig.node.json --composite false
npx tsc --noEmit -p tsconfig.web.json --composite false
pnpm lint
pnpm build
```

更多架构说明、LGPL FFmpeg 校验（`--strict-lgpl`）、自更新调试环境变量与打包细节请参阅 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

---

## 参与贡献与安全反馈

- 欢迎提交 Issue 与 Pull Request，贡献前请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。
- 若发现安全漏洞或隐私隐患，请通过 [SECURITY.md](SECURITY.md) 指引私下反馈，切勿公开披露。
- 版本变更记录详见 [CHANGELOG.md](CHANGELOG.md)。

---

## 开源协议与免责声明

- 本项目应用源码采用 [MIT 协议](LICENSE) 开源。
- 外部命令行工具（`yt-dlp`、LGPL 共享版 `FFmpeg` / `FFprobe`、`whisper.cpp` 与可选 `RapidOCR`）均作为独立子进程调用并遵循各自上游协议，详见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
- **合法使用声明**：Downloader Pro 仅用于个人学习、无障碍辅助、研究整理以及备份您拥有版权或已获授权的内容。使用者须自行确保遵守所在地区的法律法规及目标平台的服务条款。
