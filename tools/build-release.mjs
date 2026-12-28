#!/usr/bin/env node
/**
 * 打包并发布 dsh-codearts（v0.9.20）。
 *
 *   node tools/build-release.mjs             只打包：产出 dsh-codearts.zip + SHA256SUMS.txt
 *   node tools/build-release.mjs --publish   打包并创建/更新 GitHub Release，上传两个资产
 *
 * 产物：
 *   dsh-codearts.zip    插件源码（index.js / client.js / lib / tools / docs / package.json 等）
 *   SHA256SUMS.txt      zip 的 SHA-256，供人工核对
 *
 * 一键更新依赖 Release 资产的 size + digest 字段做双重校验，所以资产名固定为
 * `dsh-codearts.zip`，与 lib/workbuddy-update-check.js 的 ASSET_NAME 保持一致。
 *
 * 发布坐标只在这里写一次：297657/dsh-codearts。
 * 注意 releases/latest 按创建时间算，补发旧版本会让 latest 指到旧的那条上。
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(process.cwd())
const wantPublish = process.argv.includes('--publish')
const outDir = process.env.DSH_RELEASE_OUT
  ? resolve(process.env.DSH_RELEASE_OUT)
  : join(root, '..', '03-发布包')
const zipFile = join(outDir, 'dsh-codearts.zip')
const sumFile = join(outDir, 'SHA256SUMS.txt')

/** 不进发布包的东西：本机数据、依赖、版本库、历史产物。 */
const SKIP = new Set(['.git', 'node_modules', '.research', 'dsh-sync-out'])
const SKIP_SUFFIX = ['.log', '.zip', '.tgz', '.bak']

/** 只打插件运行与安装所需的文件；docs 与 tools 保留，手机端安装脚本在 tools 里。 */
const INCLUDE_TOP = new Set([
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'package.json',
  'README.md',
  'lib',
  'tools',
  'docs',
])

function copyTree(from, to) {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue
    if (SKIP_SUFFIX.some(suffix => entry.name.endsWith(suffix))) continue
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) copyTree(source, target)
    else {
      mkdirSync(resolve(target, '..'), { recursive: true })
      copyFileSync(source, target)
    }
  }
}

/** 用 Windows 自带 bsdtar 打真 zip；PowerShell 的 Compress-Archive 在 PS7 下有坑。 */
function tarBin() {
  const candidates = process.platform === 'win32'
    ? [join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), 'tar']
    : ['tar']
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' })
      return candidate
    } catch { /* 试下一个 */ }
  }
  throw new Error('找不到 tar.exe（bsdtar）—— 发版脚本需要它来打包')
}

function validateManifest(file, label) {
  const buffer = readFileSync(file)
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    throw new Error(`${label} 的 package.json 带 UTF-8 BOM，DSH 会拒绝加载`)
  }
  const manifest = JSON.parse(buffer.toString('utf8'))
  if (!manifest.version) throw new Error(`${label} 的 package.json 缺少 version`)
  return manifest
}

const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex')

// ── 打包 ─────────────────────────────────────────────────────────────────────
const manifest = validateManifest(join(root, 'package.json'), '源目录')
const stage = mkdtempSync(join(tmpdir(), 'dsh-codearts-release-'))
try {
  for (const name of readdirSync(root)) {
    if (!INCLUDE_TOP.has(name)) continue
    const source = join(root, name)
    const target = join(stage, name)
    if (statSync(source).isDirectory()) copyTree(source, target)
    else copyFileSync(source, target)
  }
  for (const must of ['index.js', 'client.js', 'package.json', 'lib/self-update.js', 'tools/install-phone.mjs']) {
    if (!existsSync(join(stage, must))) throw new Error(`发布包缺少 ${must}`)
  }
  const staged = validateManifest(join(stage, 'package.json'), '暂存目录')
  if (staged.version !== manifest.version) {
    throw new Error(`暂存目录版本 ${staged.version} 与源目录 ${manifest.version} 不一致`)
  }

  mkdirSync(outDir, { recursive: true })
  for (const file of [zipFile, sumFile]) {
    if (!existsSync(file)) continue
    renameSync(file, `${file}.bak-${Date.now()}`)
  }
  const tar = tarBin()
  execFileSync(tar, ['-a', '-c', '-f', zipFile, '-C', stage, '.'], { stdio: 'pipe' })
} finally {
  rmSync(stage, { recursive: true, force: true })
}

// ── 自检：解出来核对版本与条目 ───────────────────────────────────────────────
const verify = mkdtempSync(join(tmpdir(), 'dsh-codearts-verify-'))
try {
  const tar = tarBin()
  execFileSync(tar, ['-xf', zipFile, '-C', verify], { stdio: 'pipe' })
  const packed = validateManifest(join(verify, 'package.json'), 'zip 内')
  if (packed.version !== manifest.version) {
    throw new Error(`zip 内版本 ${packed.version} 与源目录 ${manifest.version} 不一致`)
  }
  for (const must of ['index.js', 'client.js', 'lib/self-update.js', 'tools/install-phone.mjs']) {
    if (!existsSync(join(verify, must))) throw new Error(`zip 里缺少 ${must}`)
  }
} finally {
  rmSync(verify, { recursive: true, force: true })
}

const digest = sha256(zipFile)
writeFileSync(sumFile, `${digest}  dsh-codearts.zip\n`, 'utf8')
console.log(`ZIP OK version=${manifest.version} size=${statSync(zipFile).size} bytes -> ${zipFile}`)
console.log(`SHA256 ${digest}`)

if (!wantPublish) {
  console.log('只打包：加 --publish 才会创建/更新 GitHub Release')
  process.exit(0)
}

// ── 发布 ─────────────────────────────────────────────────────────────────────
const REPO = '297657/dsh-codearts'
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''
if (!token) throw new Error('--publish 需要 GITHUB_TOKEN（或 GH_TOKEN）环境变量')

const tag = `v${manifest.version}`
const api = `https://api.github.com/repos/${REPO}`

async function gh(method, url, init = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `token ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'dsh-codearts-release',
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
    body: init.body,
  })
  const text = await response.text()
  let body = null
  try { body = text ? JSON.parse(text) : null } catch { body = text }
  if (!response.ok) throw new Error(`GitHub API ${response.status} ${method} ${url} :: ${String(text).slice(0, 300)}`)
  return body
}

// tag 必须先存在于远端，否则 create release 会 422。
try {
  console.log(`tag ${tag} -> ${execFileSync('git', ['rev-parse', tag], { cwd: root, encoding: 'utf8' }).trim()}`)
} catch {
  throw new Error(`本地没有 tag ${tag}，先 git tag -a ${tag} -m "..." 再发布`)
}

const bodyArg = process.argv.find(arg => arg.startsWith('--body='))
const bodyFile = bodyArg ? resolve(bodyArg.slice('--body='.length)) : ''
if (bodyFile && !existsSync(bodyFile)) throw new Error(`--body 指向的文件不存在：${bodyFile}`)
const bodyMd = bodyFile
  ? readFileSync(bodyFile, 'utf8')
  : [
    `## ${manifest.version}`,
    '',
    `本仓库（${REPO}）自动发布。资产：\`dsh-codearts.zip\`、\`SHA256SUMS.txt\`。`,
    '',
    '```',
    `${digest}  dsh-codearts.zip`,
    '```',
  ].join('\n')

const releases = await gh('GET', `${api}/releases?per_page=20`)
const existing = Array.isArray(releases) ? releases.find(row => row.tag_name === tag) : null
let release = existing
if (release) {
  // 已有 Release 只在显式给了 --body 时才动正文，避免冲掉手写的发版说明。
  if (bodyFile) {
    console.log(`已存在 Release ${tag}，按 --body 覆盖正文`)
    release = await gh('PATCH', `${api}/releases/${release.id}`, { body: JSON.stringify({ body: bodyMd }) })
  } else {
    console.log(`已存在 Release ${tag}，保留原正文（要改正文请加 --body=<文件>）`)
  }
} else {
  release = await gh('POST', `${api}/releases`, {
    body: JSON.stringify({ tag_name: tag, name: tag, body: bodyMd, draft: false, prerelease: false }),
  })
  console.log(`已创建 Release ${tag} id=${release.id}`)
}

const assets = [
  { file: sumFile, name: 'SHA256SUMS.txt', type: 'text/plain' },
  { file: zipFile, name: 'dsh-codearts.zip', type: 'application/zip' },
]
const currentAssets = await gh('GET', `${api}/releases/${release.id}/assets`)
for (const asset of assets) {
  const old = Array.isArray(currentAssets) ? currentAssets.find(row => row.name === asset.name) : null
  if (old) {
    await gh('DELETE', `${api}/releases/assets/${old.id}`)
    console.log(`删掉旧资产 ${asset.name}`)
  }
  const response = await fetch(
    `https://uploads.github.com/repos/${REPO}/releases/${release.id}/assets?name=${encodeURIComponent(asset.name)}`,
    {
      method: 'POST',
      headers: {
        authorization: `token ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'dsh-codearts-release',
        'content-type': asset.type,
      },
      body: readFileSync(asset.file),
    },
  )
  if (!response.ok) {
    throw new Error(`上传失败 ${asset.name} HTTP ${response.status} :: ${(await response.text()).slice(0, 300)}`)
  }
  const uploaded = await response.json()
  console.log(`上传 OK ${uploaded.name} ${uploaded.size} B`)
}

const latest = await gh('GET', `${api}/releases/latest`)
if (latest?.tag_name !== tag) {
  console.log(`⚠️  releases/latest 当前是 ${latest?.tag_name}，不是 ${tag}（GitHub 按创建时间算 latest）`)
} else {
  console.log(`latest = ${tag} ✔`)
}
console.log(`PUBLISH OK -> https://github.com/${REPO}/releases/tag/${tag}`)
