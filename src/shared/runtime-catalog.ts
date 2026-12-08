import { APP_META } from './app-meta'
import type { WhisperModelCatalogItem, WhisperModelId } from './runtime-types'

const HF_OFFICIAL_BASE = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main'
const HF_MIRROR_BASE = 'https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main'

export const WHISPER_MODEL_CATALOG: WhisperModelCatalogItem[] = [
  {
    id: 'tiny',
    label: 'tiny',
    fileName: 'ggml-tiny.bin',
    sizeBytes: 77691713,
    sizeLabel: '~75 MB',
    ramRequirement: '~1 GB',
    vramRequirement: '~1 GB',
    description: '极轻量极速模型，适合低配设备或快速粗略预览',
    officialUrl: `${HF_OFFICIAL_BASE}/ggml-tiny.bin`,
    mirrorUrl: `${HF_MIRROR_BASE}/ggml-tiny.bin`,
    sha256: 'be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21'
  },
  {
    id: 'base',
    label: 'base',
    fileName: 'ggml-base.bin',
    sizeBytes: 147951465,
    sizeLabel: '~142 MB',
    ramRequirement: '~1 GB',
    vramRequirement: '~1 GB',
    description: '入门级轻量模型，CPU 下运行流畅，适合清晰英文/日常语音',
    officialUrl: `${HF_OFFICIAL_BASE}/ggml-base.bin`,
    mirrorUrl: `${HF_MIRROR_BASE}/ggml-base.bin`,
    sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe'
  },
  {
    id: 'small',
    label: 'small',
    fileName: 'ggml-small.bin',
    sizeBytes: 487601967,
    sizeLabel: '~466 MB',
    ramRequirement: '~2 GB',
    vramRequirement: '~2 GB',
    description: '均衡型入门模型，中文识别可用，笔记本 CPU 友好',
    officialUrl: `${HF_OFFICIAL_BASE}/ggml-small.bin`,
    mirrorUrl: `${HF_MIRROR_BASE}/ggml-small.bin`,
    sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b'
  },
  {
    id: 'medium',
    label: 'medium',
    fileName: 'ggml-medium.bin',
    sizeBytes: 1533763059,
    sizeLabel: '~1.5 GB',
    ramRequirement: '~5 GB',
    vramRequirement: '~5 GB',
    description: '高准确率中大型模型，多语种与长视频稳定首选之一',
    officialUrl: `${HF_OFFICIAL_BASE}/ggml-medium.bin`,
    mirrorUrl: `${HF_MIRROR_BASE}/ggml-medium.bin`,
    sha256: '6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208'
  },
  {
    id: 'large-v3-turbo',
    label: 'large-v3-turbo',
    fileName: 'ggml-large-v3-turbo.bin',
    sizeBytes: 1624555275,
    sizeLabel: '~1.6 GB',
    ramRequirement: '~6 GB',
    vramRequirement: '~6 GB',
    recommended: true,
    description: '速度与准确率最佳平衡（接近 large-v3 精度、体积减半、速度大幅提升）',
    officialUrl: `${HF_OFFICIAL_BASE}/ggml-large-v3-turbo.bin`,
    mirrorUrl: `${HF_MIRROR_BASE}/ggml-large-v3-turbo.bin`,
    sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69'
  },
  {
    id: 'large-v3',
    label: 'large-v3',
    fileName: 'ggml-large-v3.bin',
    sizeBytes: 3095033483,
    sizeLabel: '~3.0 GB',
    ramRequirement: '~10 GB',
    vramRequirement: '~10 GB',
    description: '最高精度旗舰模型，适合多口音/专业术语/高算力 GPU 环境',
    officialUrl: `${HF_OFFICIAL_BASE}/ggml-large-v3.bin`,
    mirrorUrl: `${HF_MIRROR_BASE}/ggml-large-v3.bin`,
    sha256: '64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2'
  }
]

export const WHISPER_MODEL_MAP: Record<WhisperModelId, WhisperModelCatalogItem> = Object.fromEntries(
  WHISPER_MODEL_CATALOG.map((item) => [item.id, item])
) as Record<WhisperModelId, WhisperModelCatalogItem>

export interface DenoRuntimeCatalogAsset {
  platformKey: 'win-x64' | 'darwin-arm64'
  version: string
  fileName: string
  binaryName: 'deno.exe' | 'deno'
  sizeBytes: number
  officialUrl: string
  mirrorUrl: string
  sha256: string
}

export const DENO_RUNTIME_CATALOG: Record<'win-x64' | 'darwin-arm64', DenoRuntimeCatalogAsset> = {
  'win-x64': {
    platformKey: 'win-x64',
    version: 'v2.9.8',
    fileName: 'deno-x86_64-pc-windows-msvc.zip',
    binaryName: 'deno.exe',
    sizeBytes: 42917472,
    officialUrl:
      'https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-pc-windows-msvc.zip',
    mirrorUrl:
      'https://gh-proxy.org/https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-pc-windows-msvc.zip',
    sha256: 'cba84b26e0df5ae7f74fc66b86a95b866872a86292ebd84fa1e959927edd93bf'
  },
  'darwin-arm64': {
    platformKey: 'darwin-arm64',
    version: 'v2.9.8',
    fileName: 'deno-aarch64-apple-darwin.zip',
    binaryName: 'deno',
    sizeBytes: 38770795,
    officialUrl:
      'https://github.com/denoland/deno/releases/download/v2.9.8/deno-aarch64-apple-darwin.zip',
    mirrorUrl:
      'https://gh-proxy.org/https://github.com/denoland/deno/releases/download/v2.9.8/deno-aarch64-apple-darwin.zip',
    sha256: '9f0bf660393da2eaff044cdc7444cb08c73f235849b61d224d825a194ce7c98e'
  }
}

export interface WhisperVulkanAsset {
  id: 'vulkan-win-x64'
  officialUrl: string
  mirrorUrl: string
  sha256: string
}

export const WHISPER_VULKAN_WIN_X64: WhisperVulkanAsset = {
  id: 'vulkan-win-x64',
  officialUrl: `${APP_META.releasesUrl}/download/runtime-vulkan-v1/whisper-vulkan-win-x64.zip`,
  mirrorUrl: `https://gh-proxy.org/${APP_META.releasesUrl}/download/runtime-vulkan-v1/whisper-vulkan-win-x64.zip`,
  sha256: ''
}
