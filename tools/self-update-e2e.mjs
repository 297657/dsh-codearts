/**
 * 端到端验证：真实 Release 资产走一遍下载 → 校验 → 解压 → 结构校验。
 * 不覆盖真实源码目录（applyStaged 指向临时副本）。
 */
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-codearts-e2e-'))

const { checkUpdate } = await import('file:///D:/dsh-codearts/lib/workbuddy-update-check.js')
const { acceptLocalPackage, applyStaged, downloadPackage, resolveSourceDir, stagePackage } = await import('file:///D:/dsh-codearts/lib/self-update.js')

const release = await checkUpdate({ force: true })
assert.equal(release.ok, true)
assert.equal(release.hasUpdate, false, '本机已是最新，不应提示更新')
assert.ok(release.assetUrl !== '', 'Release 必须带 dsh-codearts.zip 资产')
assert.ok(release.assetDigest !== '', '资产必须带官方 SHA-256 摘要')

const { buffer, source } = await downloadPackage({
  url: release.assetUrl,
  size: release.assetSize,
  digest: release.assetDigest,
})
console.log(`downloaded ${buffer.length} bytes via ${source}`)

const accepted = acceptLocalPackage(buffer, {
  version: release.latest,
  size: release.assetSize,
  digest: release.assetDigest,
})
assert.equal(accepted.version, release.latest)

const staged = stagePackage(accepted.file, release.latest)
assert.equal(staged.version, release.latest)
assert.ok(staged.root.includes('stage-'))
for (const must of ['index.js', 'client.js', 'lib/self-update.js', 'tools/install-phone.mjs']) {
  assert.ok((await import('node:fs')).existsSync(join(staged.root, must)), `解压后缺少 ${must}`)
}
console.log(`staged v${staged.version} ok`)

// 覆盖只打到临时副本上，不碰真实源码目录。
const realSource = resolveSourceDir()
const sandbox = mkdtempSync(join(tmpdir(), 'dsh-codearts-sandbox-'))
cpSync(realSource, sandbox, { recursive: true })
mkdirSync(join(sandbox, '.git'), { recursive: true })
const applied = applyStaged(staged.root, sandbox)
assert.equal(applied.version, release.latest)
assert.equal(JSON.parse(readFileSync(join(sandbox, 'package.json'), 'utf8')).version, release.latest)
console.log(`applied to sandbox v${applied.version}（真实源码目录未动）`)

rmSync(staged.stage, { recursive: true, force: true })
rmSync(sandbox, { recursive: true, force: true })
rmSync(process.env.DSH_HOME, { recursive: true, force: true })
console.log('E2E PASS：真实资产下载、校验、解压、覆盖到临时副本全部通过')
process.exit(0)
