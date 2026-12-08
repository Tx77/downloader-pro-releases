import { execFileSync } from 'child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'
import os from 'os'

const __dirname = dirname(fileURLToPath(import.meta.url))
const rootDir = resolve(__dirname, '..')
const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'))
const version = String(pkg.version || '1.0.0').trim()

if (process.platform !== 'win32') {
  console.log('[build:splash] Non-Windows host detected, skipping WPF splash build.')
  process.exit(0)
}

function findCscExe() {
  const candidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe'
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

const csc = findCscExe()
if (!csc) {
  console.warn('[build:splash] .NET Framework csc.exe not found; keeping existing downloader-splash.exe if present.')
  process.exit(0)
}

const wpfDir = join(csc, '..', 'WPF')
const csPath = join(rootDir, 'build', 'downloader-splash.cs')
const outExe = join(rootDir, 'build', 'downloader-splash.exe')
const iconPath = join(rootDir, 'build', 'icon.png')
const icoPath = join(rootDir, 'build', 'icon.ico')
const tmpAssemblyInfo = join(os.tmpdir(), `downloader-splash-info-${process.pid}.cs`)

try {
  const numericVersion = version.replace(/[^0-9.]/g, '') || '1.0.0'
  const parts = numericVersion.split('.').slice(0, 4)
  while (parts.length < 4) parts.push('0')
  const assemblyVersion = parts.join('.')

  writeFileSync(
    tmpAssemblyInfo,
    [
      'using System.Reflection;',
      `[assembly: AssemblyVersion("${assemblyVersion}")]`,
      `[assembly: AssemblyFileVersion("${assemblyVersion}")]`,
      `[assembly: AssemblyInformationalVersion("${version}")]`
    ].join('\n'),
    'utf8'
  )

  const args = [
    '/nologo',
    '/target:winexe',
    `/out:${outExe}`,
    `/win32icon:${icoPath}`,
    '/r:System.dll',
    '/r:System.Core.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll',
    '/r:System.Xaml.dll',
    `/r:${join(wpfDir, 'PresentationCore.dll')}`,
    `/r:${join(wpfDir, 'PresentationFramework.dll')}`,
    `/r:${join(wpfDir, 'WindowsBase.dll')}`,
    `/resource:${iconPath},downloader-icon.png`,
    csPath,
    tmpAssemblyInfo
  ]

  execFileSync(csc, args, { stdio: 'inherit' })
  console.log(`[build:splash] Built ${outExe} (v${version})`)
} finally {
  try {
    rmSync(tmpAssemblyInfo, { force: true })
  } catch {
    /* ignore */
  }
}
