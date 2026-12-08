import { readFileSync } from 'fs'
import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { APP_META } from './src/shared/app-meta'

const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as {
  version: string
}

const define = {
  __APP_VERSION__: JSON.stringify(pkg.version),
  __APP_NAME__: JSON.stringify(APP_META.productName)
}

export default defineConfig({
  main: {
    define
  },
  preload: {
    define
  },
  renderer: {
    define,
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [react()]
  }
})
