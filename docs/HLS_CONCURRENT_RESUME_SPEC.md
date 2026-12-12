# Downloader Pro — HLS 多线程并发与分片断点续传改造规格书

> 本文档面向新窗口接续开发，定义如何在**不改动 `yt-dlp` 下载管线、任务队列与前端 UI 契约**的前提下，将 HLS（`.m3u8`）下载从单线程 `ffmpeg` 直拉升级为「**多连接并发拉片 + 分片级断点续传 + 本地 `ffmpeg` 无损合并 + 自动兜底回退**」。

---

## 1. 背景与目标

### 1.1 当前痛点

当前 `src/main/modules/hls-sniffer.ts` 中的 `downloadHls()` 直接调用 `ffmpeg -y -i <m3u8Url> -c copy out.mp4`：

1. **单线程串行拉片速度慢**：`ffmpeg` 内置 HLS demuxer 逐个请求 `.ts` / `.m4s` 分片，无法利用多连接并发吞吐，代理链路与海外 CDN 往返延迟放大明显。
2. **无分片级断点续传**：重启应用、网络断开或手动取消后，未完成 MP4 缺少尾部索引（`moov`）无法续写；点击重试会触发 `-y` 覆盖并从第 0 片重新拉取。

### 1.2 设计目标

- **高并发拉片**：默认 12 并发 Worker 拉取分片（支持 HTTP 429 / 503 自适应降速退避与单分片指数退避重试）。
- **跨重启 / 跨重嗅探的真断点续传**：已完成分片落盘缓存于 `.hls-cache/<cacheKey>/`，即使应用重启、中途取消，或因 URL 签名过期触发重新嗅探换取新 `auth_key`，仍可直接跳过已下载分片，仅补拉剩余分片。
- **零回归、低侵入**：
  - `src/main/modules/download.ts`（`yt-dlp`）、嗅探逻辑、IPC 通道与前端组件均不重构。
  - 遇到直播流（无 `#EXT-X-ENDLIST`）、非常规加密（如 `SAMPLE-AES`）或 `#EXT-X-BYTERANGE` 等情况，自动无缝回退到原有 `downloadHlsViaFfmpeg()`。

---

## 2. 改动范围与契约边界

### 2.1 新增文件

| 文件路径 | 职责说明 |
| :--- | :--- |
| `src/main/modules/hls-playlist.ts` | 纯 TypeScript M3U8（Master / Media）解析、AES-128 IV 推导与兼容性判定（**禁止引入 `electron`**，便于 `node --test` 直接单测） |
| `src/main/modules/hls-downloader.ts` | 并发分片下载调度器、Node `crypto` AES-128-CBC 解密、`.hls-cache` 断点管理与本地 `ffmpeg` 无损合并 |
| `tests/hls-downloader.test.mjs` | 解析器单测 + 本地 HTTP Mock 并发/AES-128/中断续传/403 保留缓存/直播回退集成测试 |

### 2.2 轻量调整文件

| 文件路径 | 改动点 |
| :--- | :--- |
| `src/main/modules/hls-sniffer.ts` | `downloadHls()` 优先调用新引擎，返回 `{ fallback: true }` 时回退旧 `downloadHlsViaFfmpeg()`；`cancel-download-hls` 同时支持中止 `AbortController` 与终止本地合并 `ffmpeg` |
| `src/main/modules/ipc.ts` | 在 `delete-local-file` 与 `delete-local-files` 删除任务关联文件时，顺带扫描并清理对应 `.hls-cache/<cacheKey>` 目录 |

### 2.3 保持不变的 IPC 契约

- `download-progress`：`{ id, log, percent, totalSize, downloadedSize, speed, speedMb }`
- `download-file`：`{ id, path }`
- `download-complete`：`{ id, code, error? }`
- `download-error`：`{ id, error }`
- `download-canceled`：`{ id, removed }`

---

## 3. 核心模块详细设计

### 3.1 Playlist 解析与回退判定（`hls-playlist.ts`）

1. **Master Playlist 处理（含 `#EXT-X-STREAM-INF`）**：
   - 解析所有变体并按 `BANDWIDTH` 降序选取最高码率变体，解析相对 URL（`new URL(uri, baseUrl)`）后拉取对应 Media Playlist。
2. **Media Playlist 解析**：
   - 解析 `#EXT-X-MEDIA-SEQUENCE`（默认 `0`）、`#EXTINF` 时长累加、`#EXT-X-ENDLIST` 标记。
   - 解析 `#EXT-X-MAP:URI="..."`（fMP4 初始化分片 `initSegmentUrl`）。
   - 解析 `#EXT-X-KEY` 并支持播放列表中间密钥轮换（Key Rotation）：
     - `METHOD=NONE`：清除当前密钥状态。
     - `METHOD=AES-128`：解析 `URI`（转绝对路径）与可选 `IV=0x...`；若未提供 `IV`，按 HLS 规范构造 **16 字节大端序整数**（`mediaSequence + segmentIndex` 写入低位 8 字节，高位 8 字节补零）。
3. **自动回退条件（返回 `{ supported: false, reason }`）**：
   - 缺失 `#EXT-X-ENDLIST`（直播或仍在生长的流）。
   - 出现 `METHOD` 非 `NONE` 且非 `AES-128`（如 `SAMPLE-AES` / `SAMPLE-AES-CTR`）。
   - 媒体分片使用 `#EXT-X-BYTERANGE`（暂不拆分单文件字节范围，交由 `ffmpeg` 处理）。
   - 解析后分片数量为 `0`，或清单拉取/解析异常。

### 3.2 分片级断点续传与跨签名指纹（`.hls-cache`）

1. **缓存目录结构**：
   ```text
   <savePath>/
     .hls-cache/
       <cacheKey>/
         meta.json          # 任务指纹、分片数、init 标记、输出路径与更新时间
         init.mp4           # 可选（当存在 #EXT-X-MAP 时）
         seg_000000.ts      # 已解密并校验完成的原子分片（fMP4 场景使用 .m4s）
         seg_000001.ts
         ...
         local.m3u8         # 合并阶段生成的纯本地清单（无加密标签）
   ```
2. **跨签名稳定指纹（`cacheKey`）**：
   - 剥离 `m3u8Url` 查询参数（保留 `origin + pathname`）作为 `stablePlaylistPath`：
     ```ts
     cacheKey = sha256(`${sanitizeFileName(title)}|${outExt}|${stablePlaylistPath}`).slice(0, 16)
     ```
   - 这样即使 `auth_key` / `token` 过期后用户点击重试触发重新嗅探，只要同一页面同一片源路径不变，仍命中同一 `cacheKey` 目录继续断点续传。
3. **缓存一致性校验**：
   - 读取既有 `meta.json` 时校验：`version === 1`、`segmentCount === segments.length`、`hasInitMap === Boolean(initSegmentUrl)`、`outExt === reqExt`。
   - 任一不匹配则清空该 `cacheKey` 目录并重建，防止不同片源或分片总数变化导致错位拼接。
4. **原子落盘与续传判定**：
   - 分片写入必须先写 `<cacheDir>/seg_000000.<ext>.tmp`，校验 `buffer.length > 0`（未加密且响应提供 `Content-Length` 时核对字节长度一致），再 `fs.rename` 覆盖为正式分片名。
   - 启动或续传扫描时，凡正式分片文件已存在且 `stat.size > 0`，即标记为已完成并直接跳过下载。

### 3.3 并发调度、AES-128 解密与自适应容错（`hls-downloader.ts`）

1. **并发 Worker 池**：
   - 默认并发数 `DEFAULT_CONCURRENCY = 12`（允许参数配置，限制在 `1..16`）。
   - 所有 Worker 共享同一把 `Promise` 级密钥缓存 `Map<string, Promise<Buffer>>`，同一密钥 URI 只请求一次。
2. **网络通道与代理/鉴权一致**：
   - 通过 `session.fromPartition('persist:hls-sniff')` 先执行 `await dlSession.setProxy(getElectronProxyConfig())`，再使用 `dlSession.fetch(url, { headers, signal, redirect: 'follow' })` 拉取清单、密钥与分片，确保与嗅探阶段完全一致的代理、TLS 栈及请求头：
     - `Referer`: `req.referer`
     - `Origin`: `new URL(req.referer).origin`
     - `User-Agent`: `req.userAgent || FALLBACK_BROWSER_UA`
     - `Cookie`: 仅当 `shouldShareCookieForStream(req.referer, targetUrl)` 为 `true` 时附加 `req.cookie`
   - 每次请求设置独立超时（例如 `20_000ms`）并与任务级 `AbortController` 联动。
3. **失败重试与自适应降速**：
   - 单分片最多重试 4 次，采用指数退避 + 随机抖动（基础延迟 `300ms` / `800ms` / `1800ms` / `3500ms`）。
   - 遇到 HTTP `429` 或 `503` 时触发自适应限流（动态降低活跃并发上限，避免被 CDN 封禁）。
4. **签名过期友好提示**：
   - 若某分片耗尽重试仍返回 HTTP `401` / `403`，**严格保留 `.hls-cache/<cacheKey>`**，向外返回明确提示（中文：`分片链接已过期或被拒绝（HTTP 401/403），已保留已下载分片，请点击「重试」重新嗅探后继续下载`；英文对应提示）。
5. **AES-128-CBC 内存解密**：
   - 在分片写入 `.tmp` 前，使用 Node 内置 `crypto.createDecipheriv('aes-128-cbc', keyBuffer, ivBuffer)` 完成解密（默认自动处理 PKCS#7 unpadding），无需额外三方库。

### 3.4 本地 `ffmpeg` 无损合并与清理

1. 全部分片（及可选 `init.mp4`）就绪后，在 `<cacheDir>` 生成 `local.m3u8`：
   - 写入 `#EXTM3U`、`#EXT-X-VERSION:6`（若含 `init.mp4` 则写入 `#EXT-X-MAP:URI="init.mp4"`）、各 `#EXTINF:<dur>,` 与相对文件名 `seg_000000.<ext>`，结尾写入 `#EXT-X-ENDLIST`（不包含任何 `#EXT-X-KEY`）。
2. 调用本地 `ffmpeg` 合并为临时文件 `<outPath>.merging.<ext>`（视频 `-c copy -movflags +faststart`，纯音频 `-vn -c:a libmp3lame -b:a 192k`），传入 `-allowed_extensions ALL -protocol_whitelist file`：
   - `cwd` 设为 `cacheDir` 并以 `-i local.m3u8` 作为输入，避免 Windows 路径或特殊字符转义问题。
3. 合并退出码为 `0` 后，原子 `fs.rename` 为最终 `outPath`，保留并复用现有的 `probeDuration(outPath)` 时长完整性校验（要求不低于 `expectedDurationSec * 0.95`）。
4. 发送 `download-file` 与 `download-complete`（`code: 0`），并 `fs.rm(cacheDir, { recursive: true, force: true })` 清理临时分片目录。

### 3.5 进度、网速上报与取消/删除策略

1. **节流与平滑网速（每 `250ms` 上报一次 `download-progress`）**：
   - `downloadedBytes` = 续传前已有分片总字节 + 本次新下载分片总字节（展示给用户真实总进度）。
   - `totalBytes` 估算：当 `completedCount >= 3` 时按 `(downloadedBytes / completedCount) * totalSegments` 动态估算（至少不小于 `downloadedBytes`）。
   - **纯新字节计算网速**：仅统计**本次启动后新下载完成的字节增量**计算 `speed`（`KB/s` 或 `MB/s`）与 `speedMb`，防止断点续传瞬间跳过大量本地缓存分片导致假性“百兆/千兆网速”。
   - 下载阶段 `percent` 映射在 `0..95`，本地合并阶段置为 `99`，完成置 `100`。
2. **取消行为（`cancel-download-hls`）**：
   - 触发 `AbortController.abort()` 并（若正处于合并阶段）`killProcessTree` 终止本地 `ffmpeg`。
   - 清理 `*.tmp` 与 `<outPath>.merging.*`，**保留已完成分片与 `meta.json`**，发送 `download-canceled`（`removed` 反映清理的未完成临时文件数）。
3. **删除任务顺带清理缓存（`ipc.ts`）**：
   - 在 `delete-local-file` 与 `delete-local-files` 执行删除时，检查目标目录及下载根目录下的 `.hls-cache/*`。
   - 读取其 `meta.json`，若 `meta.outPath` 或安全化后的 `title` 匹配当前被删文件/任务，且目录严格位于 `.hls-cache` 内（防路径穿越），一并删除该缓存目录。

---

## 4. 分阶段实施 Checklist（已在 v1.1.0 完成）

### Phase 1：Playlist 解析器（`hls-playlist.ts`）
- [x] 实现 Master Playlist 最高码率选取与 Media Playlist 全字段解析（含 `#EXT-X-KEY` 轮换、`IV` 默认推导、`#EXT-X-MAP`）。
- [x] 实现清晰的不支持原因判定（非点播、非常规加密、`#EXT-X-BYTERANGE` 等），供外层自动回退 `ffmpeg`。
- [x] 在 `tests/hls-downloader.test.mjs` 中编写纯解析单测。

### Phase 2：并发下载、AES-128 解密与断点续传（`hls-downloader.ts`）
- [x] 实现 `.hls-cache/<cacheKey>/` 指纹生成、`meta.json` 一致性校验与已完分片扫描跳过。
- [x] 实现 12 并发 Worker 池、共享密钥缓存、代理/Header/同站 Cookie 透传、429/503 限流退避与 AES-128-CBC 解密。
- [x] 实现 `local.m3u8` 生成、本地 `ffmpeg` 合并、时长校验、成功清理与 401/403 保留缓存报错。
- [x] 在 `tests/hls-downloader.test.mjs` 中使用 Node 本地 HTTP Server 覆盖集成测试：并发拉片、AES-128 加密分片解密验证、下载半途 Abort 后二次恢复跳过已下分片、403 保留缓存、直播流返回 `fallback: true`。

### Phase 3：主进程接入与删除清理（`hls-sniffer.ts` & `ipc.ts`）
- [x] 改造 `hls-sniffer.ts`：`downloadHls` 先尝试 `hls-downloader.ts`，遇到 `fallback: true` 时回退 `downloadHlsViaFfmpeg()`；更新 `cancel-download-hls` 注册句柄同时覆盖新引擎与旧 `ffmpeg`。
- [x] 改造 `ipc.ts`：`delete-local-file` / `delete-local-files` 联动清理匹配任务的 `.hls-cache/<cacheKey>`。
- [x] 运行全量校验与构建。

---

## 5. 验收与红线约束

1. **必须全部通过的校验命令（Windows PowerShell 5.1 语法，禁用 `&&`）**：
   ```powershell
   npm run typecheck; $rc1=$LASTEXITCODE
   node --test tests/*.test.mjs; $rc2=$LASTEXITCODE
   npm run build; $rc3=$LASTEXITCODE
   Write-Output "RC: typecheck=$rc1 test=$rc2 build=$rc3"
   ```
   要求 `typecheck=0`、`test=0`、`build=0`。
2. **开源红线审计（`tests/opensource-readiness.test.mjs`）**：
   - 严禁在任何代码、注释、文档或测试中写入本机代理端口、本机用户/工作区绝对路径、历史项目名或特定站点名称。
   - 所有新增文案或错误提示如涉及 `src/renderer/src/i18n/locales/*.json`，须保持 `en.json`（零中文字符）与 `zh.json` 100% 键名与占位符对齐（受 `tests/i18n-phase-c.test.mjs` 约束）。
