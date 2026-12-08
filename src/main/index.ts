import { app, shell, BrowserWindow, ipcMain, Menu, type MenuItemConstructorOptions } from 'electron'
import { existsSync } from 'fs'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import crypto from 'crypto'
import { APP_META } from '../shared/app-meta'

// 导入拆分后的业务模块
import { setupIpcHandlers } from './modules/ipc'
import { setupDownloadHandlers } from './modules/download'
import { setupSubtitleParserHandlers } from './modules/subtitle-parser'
import { setupAnalysisHandlers } from './modules/analysis-pipeline'
import { setupHlsHandlers } from './modules/hls-sniffer'
import { cleanupStaleTempCookieFiles } from './modules/cookie'
import { ensureBinariesExecutable } from './modules/utils'
import { setupRuntimeHandlers } from './modules/runtime-manager'
import { getSystemUiLocale, getUiLocale, setUiLocale } from './modules/locale-store'
import { setupUpdaterHandlers } from './modules/updater'

// 全局 Polyfill (修复 crypto 兼容性)
const globalObj = globalThis as unknown as {
  crypto?: { getRandomValues?: (buffer: NodeJS.ArrayBufferView) => NodeJS.ArrayBufferView }
}
if (typeof globalObj.crypto !== 'object' || globalObj.crypto === null) {
  globalObj.crypto = {}
}
if (!globalObj.crypto.getRandomValues) {
  globalObj.crypto.getRandomValues = (buffer: NodeJS.ArrayBufferView): NodeJS.ArrayBufferView => {
    return crypto.randomFillSync(buffer)
  }
}

function registerMacApplicationMenu(): void {
  if (process.platform !== 'darwin') return

  const template: MenuItemConstructorOptions[] = [
    {
      label: APP_META.productName,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'close' }]
    }
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function createWindow(): void {
  const isMac = process.platform === 'darwin'

  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1060,
    minHeight: 660,
    show: false,
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 12, y: 7 }
        }
      : {
          frame: false
        }),
    backgroundColor: '#0a0c0b',
    autoHideMenuBar: true,
    ...(process.platform !== 'darwin' && existsSync(icon) ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true
    }
  })

  ipcMain.removeHandler('window-minimize')
  ipcMain.removeHandler('window-toggle-maximize')
  ipcMain.removeHandler('window-close')
  ipcMain.removeHandler('window-is-maximized')
  ipcMain.removeHandler('get-app-info')
  ipcMain.removeHandler('get-ui-locale')
  ipcMain.removeHandler('set-ui-locale')

  ipcMain.handle('window-minimize', () => {
    if (!mainWindow.isDestroyed()) mainWindow.minimize()
  })
  ipcMain.handle('window-toggle-maximize', () => {
    if (mainWindow.isDestroyed()) return false
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize()
      return false
    }
    mainWindow.maximize()
    return true
  })
  ipcMain.handle('window-close', () => {
    if (!mainWindow.isDestroyed()) mainWindow.close()
  })
  ipcMain.handle('window-is-maximized', () => {
    return !mainWindow.isDestroyed() && mainWindow.isMaximized()
  })
  ipcMain.handle('get-app-info', () => ({
    version: app.getVersion(),
    name: APP_META.productName,
    platform: process.platform,
    arch: process.arch,
    repoUrl: APP_META.homepage,
    releasesUrl: APP_META.releasesUrl,
    systemLocale: getSystemUiLocale(),
    uiLocale: getUiLocale()
  }))
  ipcMain.handle('get-ui-locale', () => getUiLocale())
  ipcMain.handle('set-ui-locale', (_event, locale: string) => setUiLocale(locale))

  mainWindow.on('maximize', () => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window-maximized-changed', true)
    }
  })
  mainWindow.on('unmaximize', () => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window-maximized-changed', false)
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  setupIpcHandlers(mainWindow)
  setupDownloadHandlers(mainWindow)
  setupSubtitleParserHandlers()
  setupAnalysisHandlers(mainWindow)
  setupRuntimeHandlers(mainWindow)
  setupHlsHandlers(mainWindow)
  setupUpdaterHandlers(mainWindow)
}

app.whenReady().then(() => {
  electronApp.setAppUserModelId(APP_META.appId)

  cleanupStaleTempCookieFiles()
  ensureBinariesExecutable()
  registerMacApplicationMenu()

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
