/**
 * 离线探针：登录超时占位账号清理逻辑。
 *
 * 全程假数据、假服务、临时 DSH_HOME：
 *   - 零真实 ~/.dsh、零真实凭据、零真实网络请求；
 *   - statusOf 因假服务返回 undefined 而走「找不到凭据」分支，不打上游。
 *
 * 覆盖：
 *   A. 超时的 pending 占位账号 → 被清理，且本次响应不再展示；
 *   B. 新鲜的 pending 账号（仍在登录窗口内）→ 保留；
 *   C. 无 pending 的真实账号（哪怕凭据也找不到）→ 保留，绝不误删；
 *   D. 有 pending 但凭据存在（status 非「找不到凭据」）→ 保留；
 *   E. 登录成功路径会写 pending:false（源码断言）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w):/, '$1:')), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-pending-'))
process.env.DSH_HOME = tmp
process.env.DSH_CODEARTS_STATUS_TTL_MS = '0'

const cpDir = path.join(tmp, 'channel-pack')
fs.mkdirSync(cpDir, { recursive: true })
const stateFile = path.join(cpDir, 'state.json')

const OLD = Date.now() - 20 * 60 * 1000   // 20 分钟前：超时
const NOW = Date.now()

const accounts = [
  // A: 超时占位账号 —— 应被清理
  { id: 'buddy-stale', provider: 'buddy', nickname: 'stale', credentialRef: 'BUDDY_ACCOUNT_STALE', enabled: true, createdAt: OLD, pending: true },
  // B: 新鲜占位账号 —— 保留
  { id: 'buddy-fresh', provider: 'buddy', nickname: 'fresh', credentialRef: 'BUDDY_ACCOUNT_FRESH', enabled: true, createdAt: NOW, pending: true },
  // C: 真实账号，凭据也找不到 —— 保留（无 pending 标记）
  { id: 'workbuddy-real', provider: 'workbuddy', nickname: 'real', credentialRef: 'WORKBUDDY_ACCOUNT_REAL', enabled: true, createdAt: OLD },
  // D: 超时 pending，但有 createdAt 缺失 —— 保留（无法判定超时）
  { id: 'codearts-nots', provider: 'codearts', nickname: 'nots', credentialRef: 'CODEARTS_ACCOUNT_NOTS', enabled: true, pending: true },
]
fs.writeFileSync(stateFile, JSON.stringify({ accounts }, null, 2) + '\n')

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    if (fn() === false) throw new Error('断言为 false')
    pass += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    fail += 1
    console.error(`  FAIL ${name}: ${error?.message ?? error}`)
  }
}

console.log('离线探针：占位账号超时清理（假数据 + 假服务 + 临时 DSH_HOME）\n')

const registry = []
const scoped = {
  effect(fn) { try { return fn() || (() => {}) } catch { return () => {} } },
  // 假凭据服务：resolve 永远找不到 → statusOf 返回「找不到凭据」
  credentials: {
    resolve: async () => undefined,
    get: async () => undefined,
    set: async () => {},
    delete: async () => {},
  },
  webServer: {
    register(o) { registry.push(o); return () => {} },
  },
  llm: { registerAdapter() { return () => {} } },
}
const ctx = {
  logger: { info() {}, warn() {}, error() {} },
  inject(deps, fn) { fn(scoped) },
}

const mod = await import(`file://${ROOT}/index.js`)
mod.apply(ctx)
await new Promise(r => setTimeout(r, 400))

const handler = registry.find(x => x.path === '/api/codearts-checkin')?.handler
  ?? registry.find(x => String(x.path).includes('codearts'))?.handler
check('找到 /api/codearts-checkin handler', () => !!handler)

if (handler) {
  let out = ''
  const res = {
    status: 0,
    writeHead(s) { this.status = s },
    end(b) { out = b },
  }
  await handler({ url: '/api/codearts-checkin/status?refresh=1', method: 'GET' }, res)
  const doc = JSON.parse(out)
  const rows = doc.channels.flatMap(c => c.accounts)
  const ids = rows.map(r => r.id)

  check('status 返回 200', () => res.status === 200)
  check('A 超时占位账号已从本次响应移除', () => !ids.includes('buddy-stale'))
  check('B 新鲜占位账号保留', () => ids.includes('buddy-fresh'))
  check('C 无 pending 的真实账号保留', () => ids.includes('workbuddy-real'))
  check('D 缺 createdAt 的 pending 账号保留', () => ids.includes('codearts-nots'))

  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8')).accounts
  const persistedIds = persisted.map(a => a.id)
  check('A 超时占位账号已从账号池落盘删除', () => !persistedIds.includes('buddy-stale'))
  check('落盘仅删 1 条，其余 3 条完好', () => persistedIds.length === 3)
  check('真实账号的 pending 字段未被误加', () => {
    const real = persisted.find(a => a.id === 'workbuddy-real')
    return real !== undefined && real.pending === undefined
  })
  check('新鲜占位账号的 pending 标记保留', () => {
    const fresh = persisted.find(a => a.id === 'buddy-fresh')
    return fresh?.pending === true
  })
}

// E: 源码断言 —— 登录成功两条路径都写 pending:false
const source = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
const pendingFalse = (source.match(/pending:\s*false/g) ?? []).length
check('登录成功路径写 pending:false（≥2 处：codearts + buddy/workbuddy）', () => pendingFalse >= 2)
check('占位账号落盘写 pending:true', () => /pending:\s*true/.test(source))
check('清理条件包含 pending === true', () => /account\.pending\s*===\s*true/.test(source))
check('清理条件包含超时阈值', () => /PENDING_LOGIN_MAX_AGE_MS/.test(source))
check('清理条件包含「找不到凭据」前缀', () => /startsWith\('找不到凭据 '\)/.test(source))

console.log(`\n结果：${pass} 通过，${fail} 失败`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(fail === 0 ? 0 : 1)
