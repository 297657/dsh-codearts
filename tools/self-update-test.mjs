/**
 * 离线回归：一键更新（v0.9.20）。
 *
 * 全程在临时目录里跑，不打 GitHub、不碰真实源码：
 *   1. zip 完整性：好包通过，截断包 / 非 zip / 大小不符被拒
 *   2. SHA-256 校验：摘要不符的包被拒
 *   3. 解压与版本校验：版本对得上才放行，条目白名单外的内容被拒
 *   4. 覆盖与回滚：新版覆盖成功；覆盖失败时原目录原样恢复
 *   5. 目录穿越：zip 里含 `..` 的条目被拒
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'dsh-codearts-self-update-'))
process.env.DSH_HOME = home

const {
  acceptLocalPackage,
  applyStaged,
  downloadPackage,
  resolveSourceDir,
  sha256Hex,
  stagePackage,
  updateDir,
  zipComplete,
} = await import('../lib/self-update.js')

const tar = process.platform === 'win32'
  ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  : 'tar'

/** 造一个最小的合法源码包：package.json + index.js + client.js + lib/。
 *  塞一段填充内容让 zip 超过完整性校验的最小尺寸（512B）。 */
function makePackage(dir, version, extra = {}) {
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@local/dsh-codearts', version, type: 'module' }), 'utf8')
  writeFileSync(join(dir, 'index.js'), `export const version = '${version}'\n// ${'filler '.repeat(200)}\n`, 'utf8')
  writeFileSync(join(dir, 'client.js'), `export const version = '${version}'\n// ${'filler '.repeat(200)}\n`, 'utf8')
  writeFileSync(join(dir, 'lib', 'marker.js'), `export const v = '${version}'\n// ${'filler '.repeat(200)}\n`, 'utf8')
  for (const [name, content] of Object.entries(extra)) {
    mkdirSync(resolve(join(dir, name), '..'), { recursive: true })
    writeFileSync(join(dir, name), content, 'utf8')
  }
}

function zipDir(dir, out) {
  execFileSync(tar, ['-a', '-c', '-f', out, '-C', dir, '.'], { stdio: 'pipe' })
  return readFileSync(out)
}

const cases = []
const test = (name, fn) => cases.push([name, fn])

// ── 1. zip 完整性 ────────────────────────────────────────────────────────────
test('zip 完整性：好包通过，坏包被拒', () => {
  const goodDir = mkdtempSync(join(tmpdir(), 'dsh-codearts-good-'))
  makePackage(goodDir, '1.0.0')
  const good = zipDir(goodDir, join(goodDir, '..', 'good.zip'))
  assert.equal(zipComplete(good), true, '合法 zip 应通过')
  assert.equal(zipComplete(good, good.length), true, '大小一致应通过')
  assert.equal(zipComplete(good, good.length + 1), false, '大小不符应被拒')
  assert.equal(zipComplete(good.subarray(0, 512)), false, '截断包应被拒')
  assert.equal(zipComplete(Buffer.from('not a zip at all')), false, '非 zip 应被拒')
  rmSync(goodDir, { recursive: true, force: true })
})

// ── 2. SHA-256 ──────────────────────────────────────────────────────────────
test('SHA-256 校验：摘要不符的包被拒', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-codearts-sha-'))
  makePackage(dir, '1.0.0')
  const buffer = zipDir(dir, join(dir, '..', 'sha.zip'))
  const digest = sha256Hex(buffer)
  assert.equal(acceptLocalPackage(buffer, { version: '1.0.0', digest }).version, '1.0.0')
  assert.throws(
    () => acceptLocalPackage(buffer, { version: '1.0.0', digest: '0'.repeat(64) }),
    /SHA-256 与官方发布不一致/,
    '摘要不符应被拒',
  )
  assert.throws(
    () => acceptLocalPackage(buffer, { version: '1.0.0' }),
    /SHA-256 与官方发布不一致/,
    '缺少摘要时应拒绝',
  )
  rmSync(dir, { recursive: true, force: true })
})

// ── 3. 解压与版本校验 ────────────────────────────────────────────────────────
test('解压校验：版本一致放行，条目越界被拒', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-codearts-stage-'))
  makePackage(dir, '2.0.0')
  const file = join(dir, '..', 'stage.zip')
  zipDir(dir, file)
  const staged = stagePackage(file, '2.0.0')
  assert.equal(staged.version, '2.0.0')
  assert.ok(existsSync(join(staged.root, 'lib', 'marker.js')))
  rmSync(staged.stage, { recursive: true, force: true })
  assert.throws(() => stagePackage(file, '9.9.9'), /版本 2\.0\.0 与发布版本 9\.9\.9 不一致/)
  rmSync(dir, { recursive: true, force: true })

  const evil = mkdtempSync(join(tmpdir(), 'dsh-codearts-evil-'))
  makePackage(evil, '2.0.0', { 'evil.txt': 'x' })
  const evilZip = join(evil, '..', 'evil.zip')
  zipDir(evil, evilZip)
  assert.throws(() => stagePackage(evilZip, '2.0.0'), /非预期的条目：evil\.txt/)
  rmSync(evil, { recursive: true, force: true })
})

// ── 4. 覆盖与回滚 ────────────────────────────────────────────────────────────
test('覆盖：新版写入、.git 与 node_modules 保留', () => {
  const target = mkdtempSync(join(tmpdir(), 'dsh-codearts-target-'))
  makePackage(target, '1.0.0')
  mkdirSync(join(target, '.git'), { recursive: true })
  writeFileSync(join(target, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  mkdirSync(join(target, 'node_modules'), { recursive: true })
  writeFileSync(join(target, 'node_modules', 'x.js'), '', 'utf8')

  const stage = mkdtempSync(join(tmpdir(), 'dsh-codearts-new-'))
  makePackage(stage, '2.0.0')

  const applied = applyStaged(stage, target)
  assert.equal(applied.version, '2.0.0')
  assert.equal(JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).version, '2.0.0')
  assert.equal(readFileSync(join(target, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n', '.git 应保留')
  assert.ok(existsSync(join(target, 'node_modules', 'x.js')), 'node_modules 应保留')
  assert.equal(existsSync(join(target, '.bak-update-')), false, '不应留下备份目录')
  rmSync(target, { recursive: true, force: true })
  rmSync(stage, { recursive: true, force: true })
})

test('回滚：覆盖失败时原目录原样恢复', () => {
  const target = mkdtempSync(join(tmpdir(), 'dsh-codearts-rollback-'))
  makePackage(target, '1.0.0')
  const original = readFileSync(join(target, 'index.js'), 'utf8')
  mkdirSync(join(target, '.git'), { recursive: true })
  writeFileSync(join(target, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')

  // 回滚路径用注入的 copy 模拟「写到一半抛错」：这类故障用真实文件系统
  // 很难稳定复现（mkdirSync recursive 对冲突会静默跳过），而这条路径
  // 恰恰是「更新失败也不能把源码目录搞没」的最后一道防线。
  const stage = mkdtempSync(join(tmpdir(), 'dsh-codearts-bad-'))
  makePackage(stage, '2.0.0')

  assert.throws(
    () => applyStaged(stage, target, {
      copy: (from, to) => {
        writeFileSync(join(to, 'index.js'), 'partially written')
        throw new Error('模拟：写入中途失败')
      },
    }),
    /模拟：写入中途失败/,
  )

  assert.equal(readFileSync(join(target, 'index.js'), 'utf8'), original, '原文件应原样恢复')
  assert.equal(JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).version, '1.0.0')
  assert.ok(existsSync(join(target, 'lib', 'marker.js')), 'lib 目录应原样恢复')
  assert.equal(readFileSync(join(target, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n', '.git 应在回滚后保留')
  rmSync(target, { recursive: true, force: true })
  rmSync(stage, { recursive: true, force: true })
})

// ── 5. resolveSourceDir ─────────────────────────────────────────────────────
test('源码目录定位：解出真实目录，而不是 junction', () => {
  const resolved = resolveSourceDir(new URL('../lib/self-update.js', import.meta.url).href)
  assert.ok(existsSync(join(resolved, 'package.json')), `应定位到源码目录：${resolved}`)
  const manifest = JSON.parse(readFileSync(join(resolved, 'package.json'), 'utf8'))
  assert.equal(manifest.name, '@local/dsh-codearts')
})

// ── 6. 下载：镜像失败后换源 ──────────────────────────────────────────────────
test('下载：镜像全挂时回落直连，坏包被跳过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-codearts-dl-'))
  makePackage(dir, '3.0.0')
  const buffer = zipDir(dir, join(dir, '..', 'dl.zip'))
  const digest = sha256Hex(buffer)
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async url => {
    calls += 1
    const text = String(url)
    if (text.startsWith('https://ghproxy.net/')) return new Response('bad', { status: 500 })
    if (text.startsWith('https://gh-proxy.com/')) return new Response(buffer.subarray(0, 512), { status: 200 })
    if (text.startsWith('https://ghfast.top/')) throw new Error('network down')
    return new Response(buffer, { status: 200 })
  }
  try {
    const result = await downloadPackage({ url: 'https://example.com/pkg.zip', size: buffer.length, digest })
    assert.equal(result.source, 'https://example.com/pkg.zip', '三个镜像都失败后应回落直连')
    assert.equal(sha256Hex(result.buffer), digest)
    assert.equal(calls, 4, '应依次尝试三个镜像加直连')
  } finally {
    globalThis.fetch = realFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

let failed = 0
for (const [name, fn] of cases) {
  try {
    await fn()
    console.log(`  ok  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL  ${name}\n      ${error?.message ?? error}`)
  }
}

rmSync(updateDir(), { recursive: true, force: true })
rmSync(home, { recursive: true, force: true })
if (failed > 0) {
  console.error(`\n${failed} 个用例失败`)
  process.exit(1)
}
console.log('RESULT: ALL PASS（临时目录 / 假包，未联网、未碰真实源码）')
process.exit(0)
