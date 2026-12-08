export type NetworkProxyMode = 'direct' | 'system' | 'custom'

export interface NetworkConfig {
  mode: NetworkProxyMode
  customUrl: string
}

export const APP_META = {
  productName: 'Downloader Pro',
  packageName: 'downloader-pro',
  appId: 'com.tx77.downloader-pro',
  executableName: 'DownloaderPro',
  sourceRepo: 'Tx77/downloader-pro-releases',
  releaseRepo: 'Tx77/downloader-pro-releases',
  homepage: 'https://github.com/Tx77/downloader-pro-releases',
  releasesUrl: 'https://github.com/Tx77/downloader-pro-releases/releases',
  updateFeedUrl: 'https://github.com/Tx77/downloader-pro-releases/releases/latest/download',
  issuesUrl: 'https://github.com/Tx77/downloader-pro-releases/issues',
  author: 'Tx77',
  license: 'MIT'
} as const
