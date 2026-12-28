/**
 * 一键更新（v0.9.20）：与 dsh-boot-suite 同款的自更新，按本插件的安装形态裁剪。
 *
 * 本插件是 `link:` 目录安装：profile 的 node_modules/@local/dsh-codearts 是指向源码目录的
 * junction，手机端由 tools/install-phone.mjs 装到 <DSH_HOME>/plugins-local/dsh-codearts。
 * 所以「更新」= 把新版源码覆盖进源码目录，不需要外部更新器，重启引擎即可生效。
 *
 * 流程：下载（镜像优先 → 直连）→ 校验（zip 完整性 + 官方 size + SHA-256）
 *      → 备份旧源码 → 覆盖 → 提示重启。任何一步失败都不动原目录。
 *
 * 安全约束：
 * - 只写源码目录，不碰账号池、凭据、审计日志；
 * - zip 里的条目必须落在目标目录内（防 `..` 目录穿越）；
 * - 校验不过的包当场丢弃，不留半成品。
 */

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 下载超时：每个来源单独计时，失败立刻换下一个。 */
const FETCH_TIMEOUT_MS = 25_000
const MAX_PACKAGE_BYTES = 64 * 1024 * 1024
/** 国内常能直连的镜像，顺序尝试，最后才直连 GitHub。 */
const MIRRORS = ['https://ghproxy.net/', 'https://gh-proxy.com/', 'https://ghfast.top/']
/** 只允许覆盖这些条目，防止恶意包往源码目录塞无关文件。 */
const ALLOWED_TOP = new Set([
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'package.json',
  'README.md',
  'lib',
  'tools',
  'docs',
])

export const updateDir = () => join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'codearts-updates')

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * zip 完整性：PK 头 + 尾部中央目录结束记录（EOCD）；给了期望大小再精确比对。
 * 只看 PK 头会把镜像截断的半包当成好包，解压时才报「找不到中央目录」。
 */
export function zipComplete(buffer, expectedSize = 0) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 512) return false
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) return false
  if (expectedSize > 0 && buffer.length !== expectedSize) return false
  const floor = Math.max(0, buffer.length - 65557)
  for (let i = buffer.length - 22; i >= floor; i -= 1) {
    if (buffer[i] === 0x50 && buffer[i + 1] === 0x4b && buffer[i + 2] === 0x05 && buffer[i + 3] === 0x06) return true
  }
  return false
}

function fetchBinary(url) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  return fetch(url, { signal: controller.signal, headers: { 'user-agent': 'dsh-codearts-update' } })
    .then(response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.arrayBuffer()
    })
    .then(arrayBuffer => Buffer.from(arrayBuffer))
    .finally(() => clearTimeout(timer))
}

/**
 * 依次尝试镜像与直连；每个来源单独校验，坏包直接换下一个。
 * @returns {Promise<{buffer: Buffer, source: string}>}
 */
export async function downloadPackage({ url, size = 0, digest = '' }) {
  const tries = [...MIRRORS.map(prefix => prefix + url), url]
  let lastError = null
  for (const source of tries) {
    let candidate
    try {
      candidate = await fetchBinary(source)
    } catch (error) {
      lastError = error
      continue
    }
    if (candidate.length > MAX_PACKAGE_BYTES) {
      lastError = new Error('安装包超过大小上限')
      continue
    }
    if (!zipComplete(candidate, size)) {
      lastError = new Error('安装包不完整（zip 校验失败）')
      continue
    }
    if (digest !== '' && sha256Hex(candidate) !== digest) {
      lastError = new Error('安装包 SHA-256 与官方发布不一致')
      continue
    }
    return { buffer: candidate, source }
  }
  throw new Error(`下载失败：${lastError?.message ?? '网络中断'}。可点「打开下载页」手动下载后再用「选择安装包」`)
}

/** 校验本地选中的包；通过后落到更新目录并返回落盘路径。 */
export function acceptLocalPackage(buffer, { version, size = 0, digest = '' }) {
  if (!/^[0-9][0-9A-Za-z.+-]{0,39}$/.test(String(version ?? ''))) throw new Error('版本号不合法')
  if (buffer.length > MAX_PACKAGE_BYTES) throw new Error('安装包超过大小上限')
  if (!zipComplete(buffer, size)) throw new Error('安装包不完整或已损坏（zip 校验失败）')
  if (digest === '' || sha256Hex(buffer) !== digest) throw new Error('安装包 SHA-256 与官方发布不一致')
  mkdirSync(updateDir(), { recursive: true })
  const file = join(updateDir(), `${version}.zip`)
  writeFileSync(file, buffer)
  return { version, file, size: buffer.length }
}

/** 解压到暂存目录，校验 package.json 版本与条目白名单，返回暂存根目录。 */
export function stagePackage(zipFile, expectedVersion) {
  const stage = join(updateDir(), `stage-${process.pid}-${Date.now()}`)
  mkdirSync(stage, { recursive: true })
  try {
    // 与 make-sync.mjs 同款：Windows 自带 bsdtar 生成的是真 zip，这里也用它解。
    const tar = process.platform === 'win32'
      ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar'
    execFileSync(tar, ['-xf', zipFile, '-C', stage], { stdio: 'pipe' })
  } catch (error) {
    rmSync(stage, { recursive: true, force: true })
    throw new Error(`解压失败：${error?.message ?? error}`)
  }

  // GitHub 的源码 zip 外面套一层目录；自己打的包没有。两种都认。
  let root = stage
  const entries = readdirSync(stage, { withFileTypes: true })
  const only = entries.length === 1 && entries[0].isDirectory() ? entries[0].name : ''
  if (only !== '' && !existsSync(join(stage, 'package.json'))) root = join(stage, only)

  const manifestPath = join(root, 'package.json')
  if (!existsSync(manifestPath)) {
    rmSync(stage, { recursive: true, force: true })
    throw new Error('安装包里没有 package.json')
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (String(manifest.version) !== String(expectedVersion)) {
    rmSync(stage, { recursive: true, force: true })
    throw new Error(`安装包版本 ${manifest.version} 与发布版本 ${expectedVersion} 不一致`)
  }
  for (const name of readdirSync(root)) {
    if (!ALLOWED_TOP.has(name)) {
      rmSync(stage, { recursive: true, force: true })
      throw new Error(`安装包含有非预期的条目：${name}`)
    }
  }
  // 结构校验：入口文件必须是普通文件。目录里若把 index.js 换成目录，
  // 覆盖后插件会直接加载失败，这种包必须在落盘前拦下。
  for (const name of ['index.js', 'client.js', 'package.json']) {
    const full = join(root, name)
    if (!statSync(full).isFile()) {
      rmSync(stage, { recursive: true, force: true })
      throw new Error(`安装包结构异常：${name} 不是普通文件`)
    }
  }
  return { stage, root, version: manifest.version }
}

function copyDir(from, to) {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) {
      // 新版里是目录、目标位置却是文件：mkdirSync(recursive) 会静默跳过，
      // 然后把内容写进文件内部，更新后插件直接加载不了。必须显式拦下。
      if (existsSync(target) && !statSync(target).isDirectory()) {
        throw new Error(`无法覆盖 ${relative(to, target)}：新版本是目录，现有内容是文件`)
      }
      copyDir(source, target)
      continue
    }
    // 反过来：新版是文件、目标位置是目录，writeFileSync 会抛 EISDIR。
    // 同样显式拦下，错误信息里带上下文，便于排查是哪个包有问题。
    if (existsSync(target) && statSync(target).isDirectory()) {
      throw new Error(`无法覆盖 ${relative(to, target)}：新版本是文件，现有内容是目录`)
    }
    const rel = relative(to, target)
    if (rel.startsWith('..') || rel.includes(`..${sep}`)) throw new Error(`非法路径：${rel}`)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, readFileSync(source))
  }
}

/**
 * 把暂存好的新版覆盖进源码目录。旧内容先整体挪到 .bak-update-<时间>，任何一步失败都还原。
 * `.git` / `node_modules` / 本机数据一律不动。
 *
 * `copy` 可注入：离线测试用它模拟「写到一半抛错」，验证回滚真的能把
 * 原目录连 .git 一起还原（这类故障用真实文件系统很难稳定复现）。
 */
export function applyStaged(stage, targetDir, { copy = copyDir } = {}) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const backup = `${targetDir}.bak-update-${stamp}`
  const keep = ['.git', 'node_modules']
  renameSync(targetDir, backup)
  // 失败时按「把保留项挪回备份 → 删新目录 → 备份改回原名」还原。
  // 保留项必须先挪回备份再删新目录，否则 rmSync 会把它们连带删掉。
  const rollback = () => {
    for (const name of keep) {
      const from = join(targetDir, name)
      if (existsSync(from)) renameSync(from, join(backup, name))
    }
    rmSync(targetDir, { recursive: true, force: true })
    renameSync(backup, targetDir)
  }
  try {
    mkdirSync(targetDir, { recursive: true })
    for (const name of keep) {
      const from = join(backup, name)
      if (existsSync(from)) renameSync(from, join(targetDir, name))
    }
    copy(stage, targetDir)
  } catch (error) {
    rollback()
    throw error
  }
  rmSync(backup, { recursive: true, force: true })
  return { version: JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8')).version }
}

/**
 * 定位本插件的源码目录：本文件在 <源码>/lib/ 下，上一级就是源码目录。
 * realpathSync 解开 profile 里的 junction，拿到的才是真正的源码位置。
 */
export function resolveSourceDir(moduleUrl = import.meta.url) {
  const libDir = dirname(fileURLToPath(moduleUrl))
  let real = libDir
  try {
    real = dirname(realpathSync(libDir))
  } catch {
    real = dirname(libDir)
  }
  return real
}

/** 递归收集文件相对路径，供校验与日志使用。 */
export function listFiles(dir, base = dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) listFiles(full, base, acc)
    else acc.push(relative(base, full).split(sep).join('/'))
  }
  return acc
}

/** 更新目录里历史包只留最近三个，避免越积越多。 */
export function pruneUpdates(keep = 3) {
  const dir = updateDir()
  if (!existsSync(dir)) return
  const zips = readdirSync(dir)
    .filter(name => name.endsWith('.zip'))
    .map(name => ({ name, at: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
  for (const row of zips.slice(keep)) rmSync(join(dir, row.name), { force: true })
}
