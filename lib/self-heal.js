/**
 * 账号池自愈：让「条目被清掉」这件事能自动/一键救回来（**所有受管渠道**）。
 *
 * ## 三层保底
 *
 * 1. **条目丢失、凭据还在**（最常见）：从审计的 `last-good.json` 取回
 *    `id / provider / nickname / credentialRef`，重新写回 `state.json`。
 *    凭据本来就在 `.credentials.yaml` 里，所以恢复后立刻可用，不需要重新登录。
 * 2. **条目 + 凭据引用都丢了**：从本机 `*.bak-*` 备份里把那一小段 ref 块搬回来
 *    （这是用户手动点按钮才执行的动作——它会把旧的密钥写回凭据文件）。
 * 3. **本机什么都没有**：给出明确指引「重新登录一次」，并说明这条链路不需要
 *    桌面端（登完就能用 `wbai` 直连）。
 *
 * ## 边界
 *
 * - 覆盖 `workbuddy` / `buddy` / `codearts` 三个受管渠道（v0.9.14 起）。
 *   之前只处理 workbuddy，导致 CodeArts/CodeBuddy 条目被清时同样无解。
 * - 所有写操作前都留时间戳备份，写失败不抛出到主流程。
 * - 日志与返回值只出现账号 id 与引用名，绝不出现 token 值。
 */

import { copyFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { credentialsPath, dshHome, statePath, readCredential, siteLabel } from './credentials.js'
import { addAccount } from './accounts.js'

/** 受管渠道：与 credentials.js 的 CHANNELS 对齐（这三家有账号池与凭据引用）。 */
export const SUPPORTED_PROVIDERS = ['workbuddy', 'buddy', 'codearts']
const TARGET_PROVIDER = 'workbuddy'
const PROVIDER_LABEL = { workbuddy: 'WorkBuddy', buddy: 'CodeBuddy', codearts: 'CodeArts' }

function stamp() {
  const now = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
}

function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

function readJson(file) {
  const text = readText(file)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function auditDir() {
  return join(dshHome(), 'dsh-codearts-audit')
}

function lastGoodPath() {
  return join(auditDir(), 'last-good.json')
}

/** 当前凭据文件里的 ref 名（只取 key，不解析值）。 */
export function credentialRefs(file = credentialsPath()) {
  const text = readText(file)
  if (text === null) return []
  const refs = []
  for (const match of text.matchAll(/^ {2}([A-Za-z0-9_-]+):/gm)) refs.push(match[1])
  return refs
}

/** 当前 state.json 里的账号条目（结构信息）。 */
export function currentAccounts() {
  const doc = readJson(statePath())
  const rows = Array.isArray(doc?.accounts) ? doc.accounts : []
  return rows.map(entry => ({
    id: typeof entry?.id === 'string' ? entry.id : String(entry?.id ?? ''),
    provider: typeof entry?.provider === 'string' ? entry.provider : '',
    nickname: typeof entry?.nickname === 'string' ? entry.nickname : undefined,
    credentialRef: typeof entry?.credentialRef === 'string' ? entry.credentialRef : '',
    enabled: entry?.enabled !== false,
  }))
}

/** 找出含指定 ref 的备份文件（新的排前面）。 */
function backupsWithRef(refName) {
  let names = []
  try {
    names = readdirSync(dshHome())
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!/^\.?credentials\.yaml\.(bak|bak-)/.test(name)) continue
    const file = join(dshHome(), name)
    const text = readText(file)
    if (text === null) continue
    if (!new RegExp(`^ {2}${refName}:`, 'm').test(text)) continue
    let mtime = 0
    try { mtime = statSync(file).mtimeMs } catch { /* 忽略 */ }
    out.push({ file, name, mtime })
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

/**
 * 诊断指定渠道的账号池，给出「能不能救、怎么救」。
 *
 * 同步只读，可以在状态接口里直接调用；不打上游、不读 token。
 */
export function diagnoseProvider(provider) {
  const label = PROVIDER_LABEL[provider] ?? provider
  const accounts = currentAccounts()
  // 国际版（workbuddy）与国内版（buddy）喂的是同一个模型池，诊断也必须合起来算：
  // 只看 workbuddy 会得出「池空」，而实际国内版账号还能出模型。
  const poolProviders = provider === 'workbuddy' ? ['workbuddy', 'buddy'] : [provider]
  const rows = accounts.filter(row => poolProviders.includes(row.provider))
  const refs = credentialRefs()
  const refSet = new Set(refs)

  const snapshot = readJson(lastGoodPath())
  const snapshotRows = (Array.isArray(snapshot?.state?.accounts) ? snapshot.state.accounts : [])
    .filter(row => row.provider === provider)

  const missing = snapshotRows.filter(row => !rows.some(cur => cur.id === row.id))
  const restorable = missing.filter(row => refSet.has(row.ref))
  const refMissing = missing.filter(row => !refSet.has(row.ref))

  const backups = refMissing
    .map(row => ({ ref: row.ref, candidates: backupsWithRef(row.ref) }))
    .filter(entry => entry.candidates.length > 0)

  const usable = rows.filter(row => row.enabled !== false && refSet.has(row.credentialRef)).length
  const disabled = rows.filter(row => row.enabled === false).length
  const reasons = []
  if (rows.length === 0) {
    reasons.push(snapshotRows.length > 0
      ? `账号池里没有 ${label} 条目，但审计快照记录过 ${snapshotRows.length} 条（说明是被清掉的）`
      : `账号池里没有 ${label} 条目（本机从未添加，或添加后又被清掉）`)
  } else if (usable === 0) {
    // 「全部停用」和「凭据对不上」是两回事，修法完全不同：
    // 前者点一下启用就好，后者才需要恢复凭据或重新登录。
    if (disabled === rows.length) {
      reasons.push(
        `${label} 的 ${rows.length} 条账号全部处于「已停用」状态——停用后这个渠道不会进模型选择器，`
        + '所以它的模型会整组消失。凭据并没有被删除，点该账号的「启用」即可恢复。',
      )
    } else {
      reasons.push(`账号池里有 ${rows.length} 条 ${label} 条目，但没有一条能对上凭据文件里的 ref（凭据可能已失效）`)
    }
  }

  // 站点分布：国内版与国际版是两个独立站点（模型、额度都不相通），
  // 两者同池，面板上要能看出"现在到底靠哪一侧在跑"。
  const siteNote = provider === 'workbuddy' && rows.length > 0
    ? (() => {
        const counts = { 国际版: 0, 国内版: 0, 未知: 0 }
        for (const row of rows) {
          const credential = readCredential(row.credentialRef)
          const site = siteLabel(credential?.domain)
          if (site === '国际版') counts.国际版 += 1
          else if (site === '国内版') counts.国内版 += 1
          else counts.未知 += 1
        }
        const parts = []
        if (counts.国际版 > 0) parts.push(`国际版 ${counts.国际版} 条`)
        if (counts.国内版 > 0) parts.push(`国内版 ${counts.国内版} 条`)
        if (counts.未知 > 0) parts.push(`站点未知 ${counts.未知} 条`)
        return `模型池按站点合池：${parts.join('、')}；停用一侧时另一侧仍可出模型，`
          + '切换站点后模型目录会自动重新读取。'
      })()
    : null

  return {
    provider,
    poolEmpty: usable === 0,
    total: rows.length,
    usable,
    sites: provider === 'workbuddy' && rows.length > 0
      ? rows.map(row => {
          const credential = readCredential(row.credentialRef)
          return {
            id: row.id,
            provider: row.provider,
            site: siteLabel(credential?.domain) || '',
            host: typeof credential?.domain === 'string' ? credential.domain : '',
            enabled: row.enabled !== false,
          }
        })
      : undefined,
    disabled,
    ...(siteNote === null ? {} : { siteNote }),
    reasons,
    snapshot: snapshotRows.length === 0
      ? null
      : {
          at: snapshot?.at ?? null,
          rows: snapshotRows.map(row => ({ id: row.id, ref: row.ref, nickname: row.nickname })),
        },
    missingFromSnapshot: missing.map(row => ({ id: row.id, ref: row.ref, nickname: row.nickname })),
    restorableFromSnapshot: restorable.map(row => ({ id: row.id, ref: row.ref, nickname: row.nickname })),
    refMissing: refMissing.map(row => ({ id: row.id, ref: row.ref, nickname: row.nickname })),
    backups: backups.map(entry => ({
      ref: entry.ref,
      files: entry.candidates.map(c => c.name),
    })),
    guidance: usable === 0
      ? '保底顺序：① 一键恢复账号条目（凭据还在时立刻可用）→ ② 从本机备份恢复凭据 → ③ 重新登录一次（不需要桌面端）。'
      : null,
  }
}

/** 兼容旧调用方：只诊断 WorkBuddy。 */
export function diagnoseWorkBuddy() {
  return diagnoseProvider(TARGET_PROVIDER)
}

/** 一次拿到所有受管渠道的诊断（设置页/日志用）。 */
export function diagnoseAll(providers = SUPPORTED_PROVIDERS) {
  const channels = {}
  for (const provider of providers) channels[provider] = diagnoseProvider(provider)
  return channels
}

/**
 * 用审计快照把「条目缺失但凭据仍在」的账号补回 state.json（默认覆盖全部受管渠道）。
 *
 * 这是最安全的一层：不碰凭据文件，只补结构。恢复后渠道即可用。
 */
export function healFromSnapshot({ logger, providers = SUPPORTED_PROVIDERS } = {}) {
  const restored = []
  const failed = []
  let needsBackup = false

  for (const provider of providers) {
    const diagnosis = diagnoseProvider(provider)
    if (diagnosis.refMissing.length > 0) needsBackup = true
    for (const row of diagnosis.restorableFromSnapshot) {
      try {
        addAccount({
          id: row.id,
          provider,
          nickname: row.nickname ?? row.id,
          credentialRef: row.ref,
          enabled: true,
        })
        restored.push(row.id)
      } catch (error) {
        failed.push({ id: row.id, provider, error: String(error?.message ?? error) })
      }
    }
  }

  if (restored.length > 0) {
    logger?.info?.(`dsh-codearts-checkin: [自愈] 已从审计快照恢复账号条目 ${restored.join(',')}（凭据本就存在，无需重新登录）`)
  } else {
    logger?.info?.('dsh-codearts-checkin: [自愈] 没有可从快照恢复的条目（凭据引用也不在了）')
  }
  for (const item of failed) {
    logger?.warn?.(`dsh-codearts-checkin: [自愈] 恢复 ${item.provider}/${item.id} 失败：${item.error}`)
  }

  return {
    restored,
    failed,
    needsBackup,
  }
}

/**
 * 从本机备份把 ref 块搬回凭据文件。
 *
 * 这一步会把旧密钥写回 `.credentials.yaml`，因此只能由用户在面板上显式点击触发；
 * 写之前先把当前文件备份成 `.bak-before-selfheal-<时间戳>`。
 */
export function restoreCredentialsFromBackup({ logger, refs, providers = SUPPORTED_PROVIDERS } = {}) {
  const target = Array.isArray(refs) && refs.length > 0 ? refs : null
  // 未指定 ref 时覆盖全部受管渠道：以前只看 workbuddy，CodeArts/CodeBuddy 的
  // 引用丢了就没有入口可救。
  const wanted = target ?? providers.flatMap(provider => diagnoseProvider(provider).refMissing.map(row => row.ref))
  if (wanted.length === 0) {
    return { restored: [], failed: [], message: '没有缺失的凭据引用，无需恢复' }
  }

  const file = credentialsPath()
  const text = readText(file)
  if (text === null) {
    return { restored: [], failed: wanted.map(ref => ({ ref, error: '凭据文件不可读' })), message: '凭据文件不可读' }
  }

  const backupFile = `${file}.bak-before-selfheal-${stamp()}`
  try {
    copyFileSync(file, backupFile)
  } catch (error) {
    return { restored: [], failed: wanted.map(ref => ({ ref, error: `备份失败：${String(error?.message ?? error)}` })), message: '写前备份失败，已中止' }
  }

  let next = text
  const restored = []
  const failed = []

  for (const ref of wanted) {
    const candidates = backupsWithRef(ref)
    if (candidates.length === 0) {
      failed.push({ ref, error: '没有含该引用的本机备份' })
      continue
    }
    // 新到旧依次尝试：第一个能抽出完整块的就用。
    let block = null
    let source = null
    for (const candidate of candidates) {
      const candidateText = readText(candidate.file)
      if (candidateText === null) continue
      block = extractRefBlock(candidateText, ref)
      if (block !== null) { source = candidate.name; break }
    }
    if (block === null) {
      failed.push({ ref, error: '备份文件里找不到完整的引用块' })
      continue
    }
    const inserted = insertRefBlock(next, block)
    if (inserted === next) {
      failed.push({ ref, error: '凭据文件里已存在该引用，无需恢复' })
      continue
    }
    next = inserted
    restored.push({ ref, from: source })
  }

  if (restored.length > 0) {
    try {
      writeFileSync(file, next, 'utf8')
      logger?.warn?.(`dsh-codearts-checkin: [自愈] 已从本机备份恢复凭据引用 ${restored.map(r => `${r.ref}←${r.from}`).join(',')}（原文件备份为 ${backupFile.split(/[\\/]/).pop()}）`)
    } catch (error) {
      return { restored: [], failed: [...failed, { ref: '-', error: `写入失败：${String(error?.message ?? error)}` }], message: '写入凭据文件失败' }
    }
  }

  return { restored, failed, backupFile }
}

/** 从 YAML 文本里抽出 `  REF: '...'` 这一段（到下一个同级 key 为止）。 */
function extractRefBlock(text, refName) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex(line => line.startsWith(`  ${refName}:`))
  if (start < 0) return null
  let end = start + 1
  while (end < lines.length) {
    const line = lines[end]
    if (/^ {2}[A-Za-z0-9_-]+:/.test(line)) break
    if (line !== '' && !/^ {2,}/.test(line)) break
    end += 1
  }
  const block = lines.slice(start, end).join('\n')
  return block.includes(':') ? block : null
}

/** 把 ref 块插回 `refs:` 段：优先插在 MAGPIE_GATEWAY_KEY 之前，否则接在该段末尾。 */
function insertRefBlock(text, block) {
  const lines = text.split(/\r?\n/)
  if (new RegExp(`^ {2}${block.match(/^ {2}([A-Za-z0-9_-]+):/)?.[1] ?? '__none__'}:`, 'm').test(text)) return text
  const marker = lines.findIndex(line => /^ {2}MAGPIE_GATEWAY_KEY:/.test(line))
  if (marker >= 0) {
    lines.splice(marker, 0, ...block.split('\n'))
    return lines.join('\n')
  }
  // 没有 marker：找 refs: 之后最后一个缩进 key 的下一行。
  const refsAt = lines.findIndex(line => /^refs:\s*$/.test(line))
  if (refsAt < 0) {
    return `${text.replace(/\s*$/, '')}\n${block}\n`
  }
  let insertAt = refsAt + 1
  for (let i = refsAt + 1; i < lines.length; i += 1) {
    if (lines[i] === '') continue
    if (/^ {2}[A-Za-z0-9_-]+:/.test(lines[i])) { insertAt = i + 1; continue }
    break
  }
  lines.splice(insertAt, 0, ...block.split('\n'))
  return lines.join('\n')
}

/** 审计目录里是否已经有完好快照（供状态接口展示）。 */
export function hasLastGoodSnapshot() {
  return existsSync(lastGoodPath())
}
