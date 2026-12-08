import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()
const { APP_META } = await import('../src/shared/app-meta.ts')

const readText = (relPath) => readFileSync(join(ROOT, relPath), 'utf8')

test('metadata consistency across app-meta, package.json, builder, updater, and licenses', () => {
  const pkg = JSON.parse(readText('package.json'))
  const builderYml = readText('electron-builder.yml')
  const devUpdateYml = readText('dev-app-update.yml')
  const licenseTxt = readText('LICENSE')
  const thirdPartyTxt = readText('THIRD_PARTY_LICENSES.md')

  assert.equal(pkg.name, APP_META.packageName)
  assert.equal(pkg.author, APP_META.author)
  assert.equal(pkg.license, APP_META.license)
  assert.equal(pkg.homepage, APP_META.homepage)
  assert.equal(pkg.repository?.url, `${APP_META.homepage}.git`)
  assert.equal(pkg.bugs?.url, APP_META.issuesUrl)

  assert.match(builderYml, new RegExp(`^appId:\\s*${APP_META.appId.replace(/\./g, '\\.')}`, 'm'))
  assert.match(builderYml, new RegExp(`^productName:\\s*${APP_META.productName}`, 'm'))
  assert.match(builderYml, new RegExp(`executableName:\\s*${APP_META.executableName}`))
  const [releaseOwner, releaseRepo] = APP_META.releaseRepo.split('/')
  assert.match(builderYml, new RegExp(`owner:\\s*${releaseOwner}`))
  assert.match(builderYml, new RegExp(`repo:\\s*${releaseRepo}`))

  assert.match(devUpdateYml, new RegExp(`updaterCacheDirName:\\s*${APP_META.packageName}-updater`))
  assert.match(licenseTxt, /MIT License/)
  assert.match(licenseTxt, new RegExp(`Copyright \\(c\\) \\d{4} ${APP_META.author}`))
  assert.match(thirdPartyTxt, new RegExp(APP_META.productName))
  assert.match(thirdPartyTxt, /LGPL/i)
})

test('required Phase E storefront and community files exist and are non-empty', () => {
  const requiredFiles = [
    'README.md',
    'README.zh-CN.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'CHANGELOG.md',
    'LICENSE',
    'THIRD_PARTY_LICENSES.md',
    '.env.example',
    'docs/DEVELOPMENT.md',
    'build/First Launch Help.txt',
    '.github/ISSUE_TEMPLATE/bug_report.yml',
    '.github/ISSUE_TEMPLATE/feature_request.yml',
    '.github/PULL_REQUEST_TEMPLATE.md'
  ]

  for (const relPath of requiredFiles) {
    const absPath = join(ROOT, relPath)
    assert.ok(existsSync(absPath), `Missing required open-source file: ${relPath}`)
    assert.ok(statSync(absPath).size > 20, `Required file looks empty: ${relPath}`)
  }

  const readmeEn = readText('README.md')
  const readmeZh = readText('README.zh-CN.md')
  assert.match(readmeEn, /SmartScreen/)
  assert.match(readmeEn, /xattr -cr/)
  assert.match(readmeEn, new RegExp(APP_META.releaseRepo))
  assert.match(readmeZh, /SmartScreen/)
  assert.match(readmeZh, /xattr -cr/)
  assert.match(readmeZh, new RegExp(APP_META.releaseRepo))
})

test('red-line audit passes across all tracked and non-ignored files', () => {
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean)
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
    cwd: ROOT,
    encoding: 'utf8'
  })
    .split(/\r?\n/)
    .filter(Boolean)

  const allFiles = Array.from(new Set([...tracked, ...untracked]))

  const forbiddenPathRules = [
    { name: '.env file', re: /(^|\/)\.env($|\.)/, allow: (p) => p === '.env.example' },
    { name: 'local agent settings', re: /settings\.local\.json$/ },
    { name: 'legacy agent/hardware doc', re: /(^|\/)(CLAUDE|CODEX|HARDWARE)\.md$/ },
    { name: 'bundled runtime binaries', re: /^resources\/bin\// },
    {
      name: 'binary archives/executables',
      re: /\.(exe|dll|dylib|so|bin|zip|dmg|tar|xz|7z)$/i,
      allow: (p) => p === 'build/downloader-splash.exe'
    }
  ]

  for (const relPath of allFiles) {
    for (const rule of forbiddenPathRules) {
      if (rule.re.test(relPath) && !rule.allow?.(relPath)) {
        assert.fail(`Forbidden file tracked/unignored (${rule.name}): ${relPath}`)
      }
    }
  }

  const forbiddenStrings = [
    { label: 'hardcoded local proxy', re: new RegExp(['127\\.0\\.0\\.1', '6789'].join(':')) },
    { label: 'author home path', re: new RegExp(['C:', 'Users', 'Admin'].join('\\\\')) },
    { label: 'author workspace path', re: new RegExp(['D:', 'Code'].join('\\\\')) },
    { label: 'personal CPU model', re: new RegExp(['7950', 'X'].join('')) },
    { label: 'personal GPU model', re: new RegExp(['7900', 'XTX'].join('')) },
    { label: 'unrelated site reference', re: new RegExp(['51', 'cg'].join('')) },
    { label: 'sibling repo reference', re: new RegExp(['my', 'translator'].join('-')) },
    { label: 'legacy repo name', re: new RegExp(['my', 'downloader'].join('-')) },
    { label: 'OpenAI/DeepSeek key pattern', re: new RegExp(['sk', '[A-Za-z0-9]{20,}'].join('-')) },
    { label: 'GitHub token pattern', re: new RegExp(['ghp', '[A-Za-z0-9]{20,}'].join('_')) },
    { label: 'Google API key pattern', re: new RegExp(['AIza', '[A-Za-z0-9_-]{20,}'].join('')) }
  ]

  const internalOnlyDocs = new Set(['docs/OPEN_SOURCE_READINESS.md', 'tests/opensource-readiness.test.mjs'])
  const findings = []

  for (const relPath of allFiles) {
    if (internalOnlyDocs.has(relPath)) continue
    if (/\.(png|ico|icns|exe|woff2?)$/i.test(relPath)) continue
    const absPath = join(ROOT, relPath)
    if (!existsSync(absPath) || statSync(absPath).isDirectory()) continue

    const content = readFileSync(absPath, 'utf8')
    for (const { label, re } of forbiddenStrings) {
      if (re.test(content)) {
        findings.push(`${relPath} matched [${label}]`)
      }
    }
  }

  assert.deepEqual(findings, [], `Red-line string leaks found:\n${findings.join('\n')}`)
})
