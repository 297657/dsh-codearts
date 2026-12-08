/**
 * 账号池审计：让「账号条目什么时候、少了哪一条」有据可查。
 *
 * ## 为什么需要它
 *
 * 2026-12-07 / 12-08 两次出现 PC 端 WorkBuddy 模型整个消失，根因都是
 * `channel-pack/state.json` 与 `.credentials.yaml` 里的 `workbuddy` 条目被清掉。
 * 但插件当时只打一行 `logger.info('...跳过 wbai 池渠道')` 就静默返回——
 * 用户看到的是空列表，日志里没有任何异常，事后无法判断是「本来就没登录」
 * 还是「登录过又被谁删了」。
 *
 * 本模块只做三件事，全部只读 + 旁路记录，不影响任何主流程：
 * 1. 启动时采样，与上次落盘的快照对比 —— 抓 DSH 停机期间发生的变更；
 * 2. 运行中轮询两个文件 —— 抓 DSH 运行期间被外部进程改写的瞬间；
 * 3. 把「谁在什么时间少了什么」追加到 `~/.dsh/dsh-codearts-audit/audit-YYYY-MM-DD.jsonl`，
 *    控制台同步打一条带 `[审计]` 前缀的告警，方便直接在 DSH 日志里搜。
 *
 * ## 安全边界
 *
 * 只记录账号 id / provider / enabled / credentialRef（引用名，非密钥）
 * 与凭据文件里的**顶层 key 名**。access_token、refresh_token 等值一律不读进
 * 日志，也不写进快照。快照只存结构，不能用来还原凭据。
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unwatchFile,
  watchFile,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { credentialsPath, dshHome, statePath } from './credentials.js'

const SAMPLE_INTERVAL_MS = 2000
const DEBOUNCE_MS = 400

function auditDir() {
  return join(dshHome(), 'dsh-codearts-audit')
}

/** 审计流水文件路径（按本地日期分片，便于按天 grep）。 */
export function auditLogPath(date = new Date()) {
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  return join(auditDir(), `audit-${day}.jsonl`)
}

function snapshotPath() {
  return join(auditDir(), 'snapshot.json')
}

function lastGoodPath() {
  return join(auditDir(), 'last-good.json')
}

function ensureDir() {
  try {
    mkdirSync(auditDir(), { recursive: true })
  } catch { /* 目录建不出来就只打控制台，不阻断 */ }
}

/**
 * 采样当前账号池与凭据文件结构。
 *
 * 任何异常都退化成「该部分不可读」，而不是抛出——审计模块绝不能让插件挂掉。
 */
export function sampleAccounts() {
  const result = {
    at: Date.now(),
    state: { ok: false, mtime: 0, size: 0, accounts: [], error: null },
    credentials: { ok: false, mtime: 0, size: 0, refs: [], error: null },
  }

  try {
    const file = statePath()
    const stat = statSync(file)
    result.state.mtime = Math.round(stat.mtimeMs)
    result.state.size = stat.size
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    const rows = Array.isArray(doc?.accounts) ? doc.accounts : []
    result.state.accounts = rows.map(entry => ({
      id: typeof entry?.id === 'string' ? entry.id : String(entry?.id ?? ''),
      provider: typeof entry?.provider === 'string' ? entry.provider : '',
      enabled: entry?.enabled !== false,
      ref: typeof entry?.credentialRef === 'string' ? entry.credentialRef : '',
    }))
    result.state.ok = true
  } catch (error) {
    result.state.error = error?.code ?? String(error?.message ?? error)
  }

  try {
    const file = credentialsPath()
    const stat = statSync(file)
    result.credentials.mtime = Math.round(stat.mtimeMs)
    result.credentials.size = stat.size
    const text = readFileSync(file, 'utf8')
    // 凭据文件形如「refs:\n  KEY: '<json>'」；这里只取 key 名，绝不解析值。
    const refs = []
    for (const match of text.matchAll(/^ {2}([A-Za-z0-9_-]+):/gm)) refs.push(match[1])
    result.credentials.refs = refs
    result.credentials.ok = true
  } catch (error) {
    result.credentials.error = error?.code ?? String(error?.message ?? error)
  }

  return result
}

function accountKey(entry) {
  return `${entry.provider}/${entry.ref || entry.id}`
}

/** 对比两次采样，给出新增 / 消失 / 状态翻转。 */
export function diffSamples(prev, cur) {
  const beforeAccounts = new Map((prev?.state?.accounts ?? []).map(row => [accountKey(row), row]))
  const afterAccounts = new Map((cur?.state?.accounts ?? []).map(row => [accountKey(row), row]))

  const removed = []
  for (const [key, row] of beforeAccounts) if (!afterAccounts.has(key)) removed.push(row)

  const added = []
  for (const [key, row] of afterAccounts) if (!beforeAccounts.has(key)) added.push(row)

  const toggled = []
  for (const [key, row] of afterAccounts) {
    const old = beforeAccounts.get(key)
    if (old !== undefined && old.enabled !== row.enabled) toggled.push({ key, from: old.enabled, to: row.enabled })
  }

  const beforeRefs = new Set(prev?.credentials?.refs ?? [])
  const afterRefs = new Set(cur?.credentials?.refs ?? [])
  const refsRemoved = [...beforeRefs].filter(ref => !afterRefs.has(ref))
  const refsAdded = [...afterRefs].filter(ref => !beforeRefs.has(ref))

  // 凭据文件从「可读」变成「不可读」也要单独报：可能是被清空/写坏。
  const stateBroken = prev?.state?.ok === true && cur?.state?.ok === false
  const credentialsBroken = prev?.credentials?.ok === true && cur?.credentials?.ok === false

  const changed = removed.length > 0 || added.length > 0 || toggled.length > 0
    || refsRemoved.length > 0 || refsAdded.length > 0 || stateBroken || credentialsBroken

  return { removed, added, toggled, refsRemoved, refsAdded, stateBroken, credentialsBroken, changed }
}

function describeSample(sample) {
  const rows = sample?.state?.accounts ?? []
  const byProvider = new Map()
  for (const row of rows) byProvider.set(row.provider || '?', (byProvider.get(row.provider || '?') ?? 0) + 1)
  const parts = [...byProvider].map(([provider, count]) => `${provider}:${count}`)
  return `accounts=${rows.length}(${parts.join(',') || '空'}) refs=${(sample?.credentials?.refs ?? []).length}`
}

function summarizeRows(rows, limit = 6) {
  return rows.slice(0, limit).map(row => `${row.provider}/${row.id}${row.ref ? `→${row.ref}` : ''}`).join(', ')
}

/**
 * 本插件自己的写入（加账号 / 退账号 / 启停）也会触发文件变化。
 * 提前登记一个短时窗口，让审计把它记成「预期内变更」，避免自己吓自己。
 * 仍然会落盘一条记录，只是不升级成 warn。
 */
let expectedChange = null

export function noteExpectedChange(reason, ttlMs = 8000) {
  expectedChange = { reason, until: Date.now() + ttlMs }
}

function takeExpectedReason() {
  if (expectedChange === null) return null
  if (expectedChange.until < Date.now()) {
    expectedChange = null
    return null
  }
  const reason = expectedChange.reason
  expectedChange = null
  return reason
}

/** 列出磁盘上现成的备份，供告警里直接给出下一步。 */function backupCandidates(limit = 5) {
  const dirs = [dshHome(), join(dshHome(), 'channel-pack')]
  const found = []
  for (const dir of dirs) {
    try {
      for (const name of readdirSync(dir)) {
        if (/\.bak[-.]/.test(name) || /\.bak-/.test(name)) found.push(join(dir, name))
      }
    } catch { /* 目录不存在就跳过 */ }
  }
  return found.sort().slice(-limit)
}

function writeJson(file, value) {
  ensureDir()
  const text = JSON.stringify(value, null, 2)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
  } catch {
    // rename 失败（例如文件被占用）就退回直接覆盖：快照坏了不影响功能。
    try { writeFileSync(file, text, 'utf8') } catch { /* 忽略 */ }
    try { rmSync(tmp, { force: true }) } catch { /* 忽略 */ }
  }
}

function appendLine(record) {
  ensureDir()
  try {
    appendFileSync(auditLogPath(), `${JSON.stringify(record)}\n`, 'utf8')
  } catch { /* 写不进去只影响取证，不影响功能 */ }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 启动审计：采样 → 与上次快照对比 → 落盘 → 开始轮询。
 *
 * @param {{logger?: object, intervalMs?: number}} options
 * @returns {{close: () => void, sample: () => object, lastGoodPath: string, logPath: string}}
 */
export function startAccountAudit({ logger, intervalMs = SAMPLE_INTERVAL_MS, onLoss } = {}) {
  const say = (level, message) => {
    try {
      const fn = logger?.[level] ?? logger?.info ?? logger?.log
      fn?.call(logger, message)
    } catch { /* 日志失败不影响审计 */ }
  }

  let last = sampleAccounts()
  let debounce = null
  let closed = false

  // 首屏基线：用户下次翻日志时，至少能看到「启动时账号池长什么样」。
  say('info', `dsh-codearts-checkin: [审计] 账号池基线 ${describeSample(last)}，流水 ${auditLogPath()}`)
  appendLine({ ts: new Date().toISOString(), event: 'startup', sample: last })

  // 与上次运行留下的快照对比：抓「DSH 没开的时候被谁删了」。
  const previous = readJson(snapshotPath())
  if (previous !== null) {
    const diff = diffSamples(previous, last)
    if (diff.changed) {
      report(diff, previous, last, 'startup-diff')
    }
  }
  writeJson(snapshotPath(), last)
  if (hasWorkBuddy(last)) writeJson(lastGoodPath(), last)

  function hasWorkBuddy(sample) {
    return (sample?.state?.accounts ?? []).some(row => row.provider === 'workbuddy')
  }

  function report(diff, prev, cur, event) {
    const expectedReason = takeExpectedReason()
    const lostWorkBuddy = diff.removed.some(row => row.provider === 'workbuddy')
    const lostWorkBuddyRef = diff.refsRemoved.some(ref => ref.startsWith('WORKBUDDY'))
    // 本插件自己发起的变更（用户主动退出账号等）不算异常；外部进程改动一律算。
    const serious = expectedReason === null
      && (lostWorkBuddy || lostWorkBuddyRef || diff.stateBroken || diff.credentialsBroken)

    const facts = []
    if (diff.removed.length > 0) facts.push(`账号条目消失 ${diff.removed.length} 条：${summarizeRows(diff.removed)}`)
    if (diff.refsRemoved.length > 0) facts.push(`凭据引用消失：${diff.refsRemoved.slice(0, 6).join(',')}`)
    if (diff.added.length > 0) facts.push(`新增 ${diff.added.length} 条：${summarizeRows(diff.added)}`)
    if (diff.refsAdded.length > 0) facts.push(`新增引用：${diff.refsAdded.slice(0, 6).join(',')}`)
    if (diff.toggled.length > 0) facts.push(`启用状态变化 ${diff.toggled.length} 条`)
    if (diff.stateBroken) facts.push(`state.json 变为不可读（${cur?.state?.error ?? '未知'}）`)
    if (diff.credentialsBroken) facts.push(`.credentials.yaml 变为不可读（${cur?.credentials?.error ?? '未知'}）`)
    if (facts.length === 0) return

    const record = {
      ts: new Date().toISOString(),
      event,
      pid: process.pid,
      serious,
      facts,
      before: describeSample(prev),
      after: describeSample(cur),
      removed: diff.removed.map(row => ({ id: row.id, provider: row.provider, ref: row.ref })),
      added: diff.added.map(row => ({ id: row.id, provider: row.provider, ref: row.ref })),
      refsRemoved: diff.refsRemoved,
      stateMtime: cur?.state?.mtime,
      credentialsMtime: cur?.credentials?.mtime,
      expectedReason: expectedReason ?? undefined,
      backups: serious ? backupCandidates() : undefined,
    }
    appendLine(record)

    const detail = `[审计] ${event}：${facts.join('；')}（${record.before} → ${record.after}）`
    if (serious) {
      say('warn', detail)
      if (lastGoodPathIfExists() !== null) {
        say('warn', `dsh-codearts-checkin: [审计] 可参考上次完好快照 ${lastGoodPathIfExists()}；本机备份：${(record.backups ?? []).join(' | ') || '无'}`)
      }
      // 交给上层决定怎么救（自愈逻辑放 index.js，避免审计模块反向依赖账号池）。
      try {
        onLoss?.(record)
      } catch { /* 自愈失败不影响审计 */ }
    } else {
      const suffix = expectedReason === null ? '' : `（本插件操作：${expectedReason}）`
      say('info', `dsh-codearts-checkin: ${detail}${suffix}`)
    }
  }

  function lastGoodPathIfExists() {
    try {
      return existsSync(lastGoodPath()) ? lastGoodPath() : null
    } catch {
      return null
    }
  }

  function onChange() {
    if (closed) return
    if (debounce !== null) clearTimeout(debounce)
    debounce = setTimeout(() => {
      debounce = null
      const current = sampleAccounts()
      const diff = diffSamples(last, current)
      if (!diff.changed) {
        // mtime 变了但内容结构没变（例如只改了时间戳字段）——记一条轻量的触碰记录，
        // 对定位「谁在动这个文件」有用，但不升级成告警。
        if (current.state.mtime !== last.state.mtime || current.credentials.mtime !== last.credentials.mtime) {
          appendLine({
            ts: new Date().toISOString(),
            event: 'touch',
            stateMtime: current.state.mtime,
            credentialsMtime: current.credentials.mtime,
            sample: describeSample(current),
          })
        }
        last = current
        return
      }
      report(diff, last, current, 'runtime-change')
      last = current
      writeJson(snapshotPath(), current)
      if (hasWorkBuddy(current)) writeJson(lastGoodPath(), current)
    }, DEBOUNCE_MS)
  }

  try {
    watchFile(statePath(), { interval: intervalMs, persistent: false }, onChange)
    watchFile(credentialsPath(), { interval: intervalMs, persistent: false }, onChange)
  } catch { /* 轮询注册失败就只剩启动采样 */ }

  return {
    close() {
      closed = true
      if (debounce !== null) clearTimeout(debounce)
      try { unwatchFile(statePath(), onChange) } catch { /* 忽略 */ }
      try { unwatchFile(credentialsPath(), onChange) } catch { /* 忽略 */ }
    },
    sample: sampleAccounts,
    lastGoodPath: lastGoodPath(),
    logPath: auditLogPath(),
  }
}
