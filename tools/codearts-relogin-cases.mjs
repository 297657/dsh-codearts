/**
 * CodeArts 重新登录回归用例（被 codearts-relogin-test.mjs 调用）。
 *
 * 每个用例在独立子进程里运行，模块级状态互不污染。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const b64u = value => Buffer.from(JSON.stringify(value)).toString('base64url')
function fakeRefreshToken(accountId, name) {
  const profile = b64u({ account_id: accountId, account_name: name, principal_id: 'iam-test' })
  return `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u({ user_profile: profile })}.signature`
}

const ACCOUNT_ID = 'test-account-id-0001'
const OLD_REF = 'CODEARTS_ACCOUNT_11111111'
const NEW_AK = 'NEW_AK'

function oldCredential() {
  return {
    access_key_id: 'OLD_AK',
    secret_access_key: 'OLD_SK',
    security_token: 'OLD_ST',
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    refresh_token: fakeRefreshToken(ACCOUNT_ID, '旧昵称'),
  }
}

function newTokenResponse() {
  return {
    credentials: {
      access_key_id: NEW_AK,
      secret_access_key: 'NEW_SK',
      security_token: 'NEW_ST',
      expiration: new Date(Date.now() + 7200_000).toISOString(),
    },
    refresh_token: fakeRefreshToken(ACCOUNT_ID, '新昵称'),
  }
}

function makeContext(store, logs, options = {}) {
  const handlerRef = { current: null }
  const ctx = {
    logger: {
      info: message => logs.push(['info', String(message)]),
      warn: message => logs.push(['warn', String(message)]),
      error: message => logs.push(['error', String(message)]),
    },
    effect(fn) { fn?.(); return () => {} },
    inject(names, callback) {
      const scoped = {
        effect(fn) { fn?.(); return () => {} },
        credentials: {
          async set(ref, value) {
            if (options.failSetRef === ref) throw new Error('凭据服务写入失败')
            store.set(ref, value)
          },
          async unset(ref) { store.delete(ref) },
          async resolve(ref) {
            const value = store.get(ref)
            return value === undefined ? undefined : { value }
          },
        },
        llm: null,
        webServer: {
          register({ handler }) { handlerRef.current = handler; return () => {} },
        },
      }
      callback(scoped)
    },
  }
  return { ctx, handlerRef }
}

function fakeRes() {
  return {
    body: null,
    status: 0,
    writeHead(status) { this.status = status },
    end(text) { this.body = JSON.parse(text) },
  }
}

function fakeReq(body) {
  return {
    method: 'POST',
    url: '/api/codearts-checkin/accounts/add',
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
  }
}

async function waitFor(predicate, message) {
  for (let i = 0; i < 60; i += 1) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.fail(message)
}

async function startLogin(ctx, handlerRef) {
  const { apply, __noticesForTests } = await import(`../index.js?case=${Math.random().toString(36).slice(2)}`)
  apply(ctx)
  assert.ok(handlerRef.current, '路由应当挂载成功')
  const res = fakeRes()
  await handlerRef.current(fakeReq({ channel: 'codearts' }), res)
  assert.equal(res.status, 200)
  assert.match(res.body.loginUrl, /code_challenge_method=SHA-256/)
  return { res, notices: __noticesForTests }
}

async function finishLogin(loginUrl) {
  const callbackUrl = new URL(loginUrl)
  const port = Number(callbackUrl.searchParams.get('port'))
  const cb = await fetch(`http://127.0.0.1:${port}/oauth/callback?code=FAKE_AUTH_CODE`, { redirect: 'manual' })
  assert.equal(cb.status, 307)
  assert.match(cb.headers.get('location') ?? '', /login_succeed=true/)
}

function readState(home) {
  return JSON.parse(readFileSync(join(home, 'channel-pack', 'state.json'), 'utf8'))
}

export async function run(name) {
  const home = mkdtempSync(join(tmpdir(), `dsh-codearts-relogin-${name}-`))
  process.env.DSH_HOME = home
  process.env.DSH_CODEARTS_AUTO_CHECKIN_DELAY_MS = '3600000'
  mkdirSync(join(home, 'channel-pack'), { recursive: true })

  const store = new Map()
  const logs = []
  const old = oldCredential()

  const seedState = accounts => writeFileSync(
    join(home, 'channel-pack', 'state.json'),
    JSON.stringify({ accounts }, null, 2),
    'utf8',
  )
  const seedCredentialFile = () => writeFileSync(
    join(home, '.credentials.yaml'),
    `refs:\n  ${OLD_REF}: '${JSON.stringify(old)}'\n`,
    'utf8',
  )

  if (name === 'same-identity' || name === 'rollback-on-failure') {
    seedState([{
      id: 'codearts-11111111',
      provider: 'codearts',
      nickname: '旧昵称',
      enabled: true,
      credentialRef: OLD_REF,
      identityKey: ACCOUNT_ID,
      createdAt: Date.now() - 100_000,
    }])
    seedCredentialFile()
    store.set(OLD_REF, JSON.stringify(old))
  } else if (name === 'no-same-identity') {
    seedState([])
  } else if (name === 'mobile-service-only') {
    // 手机端：没有明文 YAML，凭据只在宿主服务里；老账号也没存 identityKey。
    seedState([{
      id: 'codearts-22222222',
      provider: 'codearts',
      nickname: '手机旧昵称',
      enabled: true,
      credentialRef: OLD_REF,
      createdAt: Date.now() - 100_000,
    }])
    store.set(OLD_REF, JSON.stringify(old))
  }

  const options = name === 'rollback-on-failure' ? { failSetRef: OLD_REF } : {}
  const { ctx, handlerRef } = makeContext(store, logs, options)
  const realFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input)
    if (url === 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens') {
      const body = new URLSearchParams(init?.body ?? '')
      assert.equal(body.get('grant_type'), 'authorization_code')
      return new Response(JSON.stringify(newTokenResponse()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return realFetch(input, init)
  }

  try {
    const { res, notices } = await startLogin(ctx, handlerRef)
    await finishLogin(res.body.loginUrl)

    if (name === 'same-identity') {
      await waitFor(
        () => readState(home).accounts.length === 1 && readState(home).accounts[0].nickname === '新昵称',
        '同身份重登应刷新原账号并清理占位',
      )
      const state = readState(home)
      assert.equal(state.accounts[0].id, 'codearts-11111111', '原账号 id 应保持不变')
      assert.equal(JSON.parse(store.get(OLD_REF)).access_key_id, NEW_AK, '新凭据应写回原凭据引用')
      assert.equal(store.size, 1, '不应残留新的凭据引用')
      assert.equal(existsSync(join(home, '.credentials.yaml')), true)
      const list = notices.list('codearts')
      assert.match(list[0].message, /已用这次登录的新凭据刷新它/)
      assert.equal(list[0].level, 'info')
      console.log('PASS  A 同身份重登：刷新原账号、不重复、不留占位')
    }

    if (name === 'no-same-identity') {
      await waitFor(
        () => readState(home).accounts.length === 1 && readState(home).accounts[0].pending === false,
        '池里无同身份账号时应新增一行',
      )
      const state = readState(home)
      assert.equal(state.accounts[0].nickname, '新昵称')
      assert.equal(state.accounts[0].identityKey, ACCOUNT_ID)
      assert.equal(state.accounts.length, 1)
      assert.equal(store.size, 1, '只应写入一份凭据')
      console.log('PASS  B 无同身份账号：正常新增一行')
    }

    if (name === 'mobile-service-only') {
      await waitFor(
        () => readState(home).accounts.length === 1 && readState(home).accounts[0].nickname === '新昵称',
        '手机端应通过宿主凭据服务识别同身份并刷新',
      )
      const state = readState(home)
      assert.equal(state.accounts[0].id, 'codearts-22222222', '原账号 id 应保持不变')
      assert.equal(state.accounts[0].identityKey, ACCOUNT_ID, '应回填此前缺失的 identityKey')
      assert.equal(JSON.parse(store.get(OLD_REF)).access_key_id, NEW_AK)
      assert.equal(existsSync(join(home, '.credentials.yaml')), false, '手机端不应生成明文凭据文件')
      console.log('PASS  C 手机端仅宿主凭据服务：判重命中并刷新原账号')
    }

    if (name === 'rollback-on-failure') {
      await waitFor(() => notices.list('codearts').some(row => /添加账号失败/.test(row.message)), '应给出失败提示')
      const state = readState(home)
      assert.equal(state.accounts.length, 1, '占位账号应被撤掉')
      assert.equal(state.accounts[0].id, 'codearts-11111111')
      assert.equal(state.accounts[0].nickname, '旧昵称', '账号记录不应被改写')
      assert.equal(JSON.parse(store.get(OLD_REF)).access_key_id, 'OLD_AK', '旧凭据应保持不变')
      console.log('PASS  D 回写失败：旧凭据保留、占位撤掉、提示失败')
    }
  } finally {
    globalThis.fetch = realFetch
    await new Promise(resolve => setTimeout(resolve, 300))
    rmSync(home, { recursive: true, force: true })
  }
}

/**
 * 场景 E：退出账号时凭据清除失败 → 账号条目必须恢复原样，不能留下孤儿凭据或凭空消失。
 */
export async function runRemoveRollback() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-codearts-remove-rollback-'))
  process.env.DSH_HOME = home
  process.env.DSH_CODEARTS_AUTO_CHECKIN_DELAY_MS = '3600000'
  mkdirSync(join(home, 'channel-pack'), { recursive: true })
  mkdirSync(join(home, 'dsh-codearts-audit'), { recursive: true })

  const old = oldCredential()
  const row = {
    id: 'codearts-33333333',
    provider: 'codearts',
    nickname: '退出回滚昵称',
    enabled: true,
    credentialRef: OLD_REF,
    identityKey: ACCOUNT_ID,
    createdAt: Date.now() - 100_000,
  }
  writeFileSync(join(home, 'channel-pack', 'state.json'), JSON.stringify({ accounts: [row] }, null, 2), 'utf8')
  writeFileSync(join(home, '.credentials.yaml'), `refs:\n  ${OLD_REF}: '${JSON.stringify(old)}'\n`, 'utf8')

  const store = new Map([[OLD_REF, JSON.stringify(old)]])
  const logs = []
  const handlerRef = { current: null }
  const ctx = {
    logger: {
      info: message => logs.push(['info', String(message)]),
      warn: message => logs.push(['warn', String(message)]),
      error: message => logs.push(['error', String(message)]),
    },
    effect(fn) { fn?.(); return () => {} },
    inject(names, callback) {
      callback({
        effect(fn) { fn?.(); return () => {} },
        credentials: {
          async set(ref, value) { store.set(ref, value) },
          async unset() { throw new Error('模拟：凭据服务拒绝删除') },
          async resolve(ref) {
            const value = store.get(ref)
            return value === undefined ? undefined : { value }
          },
        },
        llm: null,
        webServer: {
          register({ handler }) { handlerRef.current = handler; return () => {} },
        },
      })
    },
  }

  try {
    const { apply } = await import(`../index.js?case=${Math.random().toString(36).slice(2)}`)
    apply(ctx)
    assert.ok(handlerRef.current, '路由应当挂载成功')

    const res = fakeRes()
    await handlerRef.current({
      method: 'POST',
      url: '/api/codearts-checkin/accounts/remove',
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ channel: 'codearts', accountId: row.id })) },
    }, res)

    assert.equal(res.status, 500, '凭据清除失败应返回 500')
    assert.match(res.body.error, /清除凭据失败/)

    const state = JSON.parse(readFileSync(join(home, 'channel-pack', 'state.json'), 'utf8'))
    assert.equal(state.accounts.length, 1, '账号条目应被恢复')
    assert.equal(state.accounts[0].id, row.id)
    assert.equal(state.accounts[0].credentialRef, OLD_REF, '凭据引用应原样保留')
    assert.equal(state.accounts[0].nickname, row.nickname, '昵称应原样保留')
    assert.equal(JSON.parse(store.get(OLD_REF)).access_key_id, 'OLD_AK', '凭据内容不应被改动')
    console.log('PASS  E 退出账号回滚：凭据清除失败时账号条目恢复原样')
  } finally {
    await new Promise(resolve => setTimeout(resolve, 300))
    rmSync(home, { recursive: true, force: true })
  }
}
