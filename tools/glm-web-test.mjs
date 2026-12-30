#!/usr/bin/env node
/**
 * 清言网页版渠道离线回归测试。
 *
 * 全部在临时 DSH_HOME 里跑，凭据都是 `fake-…` 占位串，不发起任何网络请求
 * （fetch 由本地桩函数替代），不读取真实 ~/.dsh 数据。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_CODEARTS_AUTO_CHECKIN_DELAY_MS = '-1'

// 隔离本机环境：绝不读取真实用户的清言客户端 cookie 或浏览器数据。
const EMPTY_APPDATA = mkdtempSync(join(tmpdir(), 'dsh-glmweb-appdata-'))
process.env.APPDATA = EMPTY_APPDATA
process.env.LOCALAPPDATA = EMPTY_APPDATA

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
let failures = 0

const FAKE_TOKEN = `fake.${'a'.repeat(60)}.token`
const FAKE_ACCESS = `fake-access.${'b'.repeat(60)}.token`
// 清言新开会话时站点自动下发的访客 refresh token（JWT 载荷 is_guest: true）。
const GUEST_TOKEN = `eyJhbGciOiJIUzI1NiJ9.${
  Buffer.from(JSON.stringify({ type: 'refresh', is_guest: true, exp: 1814082649 })).toString('base64url')
}.fakesig`

const test = async (name, fn) => {
  try {
    await fn()
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL  ${name}\n      ${error?.stack ?? error}`)
  }
}

const sandbox = (credentialYaml = '', tokenFile = '') => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-glmweb-test-'))
  mkdirSync(join(home, 'channel-pack'), { recursive: true })
  writeFileSync(join(home, '.credentials.yaml'), credentialYaml)
  if (tokenFile !== '') {
    mkdirSync(join(home, 'storages', 'glm-web'), { recursive: true })
    writeFileSync(join(home, 'storages', 'glm-web', 'token.txt'), tokenFile)
  }
  return home
}

const sseResponse = frames => new Response(
  new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`))
      controller.close()
    },
  }),
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
)

const fakeFetch = (calls, frames, options = {}) => async (url, init) => {
  calls.push({ url, init })
  const text = String(url)
  if (text.endsWith('/chatglm/user-api/user/refresh')) {
    return Response.json({ code: 0, result: { access_token: FAKE_ACCESS, refresh_token: FAKE_TOKEN } })
  }
  if (text.includes('/chatglm/agent-api/operation/detail?tag=available_models')) {
    return Response.json(options.catalog ?? {
      status: 0,
      result: {
        default: { agent: 'glm-5.3-flash' },
        models: [
          { display_name: 'GLM-5.3', selected_model: 'glm-5.3', chat_switch: true, description: '旗舰', reasoning_efforts: [{ effort: '', display_name: '快速' }, { effort: 'thinking', display_name: '深度' }] },
          { display_name: 'GLM-Flash', selected_model: 'glm-5.3-flash', chat_switch: true, display_tag: ['new'], reasoning_efforts: [{ effort: '', display_name: '快速' }, { effort: 'deep_thinking', display_name: '极致' }] },
        ],
      },
    })
  }
  if (text.includes('/chatglm/member-api/member/score_record')) {
    return Response.json(options.scoreRecord ?? { status: 0, result: { list: [] } })
  }
  if (text.includes('/chatglm/member-api/member/score_activity_open')) {
    return Response.json({ status: 0, result: { open: true } })
  }
  if (text.includes('/chatglm/member-api/member/daily_login_score')) {
    return Response.json(options.claimResult ?? { status: 0, result: { score: 200 } })
  }
  if (text.includes('/chatglm/user-api/user/info')) {
    return Response.json(options.userInfo ?? { status: 0, result: { is_guest: false, member_info: { left_score: '1234.5', score_rule: '免费用户，登录赠送200积分/天' } } })
  }
  if (text.endsWith('/chatglm/backend-api/assistant/stream')) {
    return sseResponse(frames)
  }
  if (text.endsWith('/chatglm/backend-api/assistant/conversation/delete')) {
    return Response.json({ ok: true })
  }
  throw new Error(`未预期的请求：${text}`)
}

const collect = async iterator => {
  const events = []
  for await (const event of iterator) events.push(event)
  return events
}

const DEFAULT_HOME = process.env.DSH_HOME
const setHome = home => { process.env.DSH_HOME = home }
const restoreHome = () => {
  if (DEFAULT_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = DEFAULT_HOME
}

const base = 'file:///D:/dsh-codearts/lib/glm-web.js'
const mod = await import(`${base}?case=${Math.random().toString(36).slice(2)}`)

await test('generateSign 校验位与签名公式符合前端约定', () => {
  const sign = mod.generateSign(1760000000000)
  assert.match(sign.sign, /^[0-9a-f]{32}$/)
  assert.equal(sign.timestamp.length, 13)
  assert.equal(sign.nonce.length, 32)
  const expected = createHash('md5').update(`${sign.timestamp}-${sign.nonce}-8a1317a7468aa3ad86e997d08f3f31cb`).digest('hex')
  assert.equal(sign.sign, expected)
  assert.notEqual(sign.timestamp, '1760000000000')
})

await test('凭据解析只认像令牌的值，占位说明行被忽略', async () => {
  const home = sandbox('', '<把凭据粘贴到这一行…>\n' + FAKE_TOKEN + '\n')
  try {
    setHome(home)
    assert.equal(mod.looksLikeCredential('<把凭据粘贴到这一行…>'), false)
    // 访客令牌格式像 JWT，但 is_guest === true，不算账号登录凭据
    assert.equal(mod.isGuestCredential(GUEST_TOKEN), true)
    assert.equal(mod.isGuestCredential(FAKE_TOKEN), false)
    assert.equal(mod.looksLikeCredential(GUEST_TOKEN), false)
    assert.equal(mod.credentialFromStorage(home), FAKE_TOKEN)
    assert.equal(await mod.resolveGlmWebToken({ home }), FAKE_TOKEN)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

await test('凭据服务优先于 .credentials.yaml 与 token.txt', async () => {
  const home = sandbox(`refs:\n  GLM_WEB_REFRESH_TOKEN: 'fake-refs.${'c'.repeat(60)}'\n`, FAKE_TOKEN)
  try {
    const service = { resolve: async ref => {
      assert.equal(ref, 'GLM_WEB_REFRESH_TOKEN')
      return { value: `fake-service.${'d'.repeat(60)}` }
    } }
    const got = await mod.resolveGlmWebToken({ credentialService: service, home })
    assert.equal(got, `fake-service.${'d'.repeat(60)}`)
    const refs = await mod.resolveGlmWebToken({ home })
    assert.equal(refs, `fake-refs.${'c'.repeat(60)}`)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

await test('saveGlmWebToken 拒绝非法值并支持保存/清除', () => {
  const home = sandbox()
  try {
    assert.throws(() => mod.saveGlmWebToken('placeholder', home), /不像有效令牌/)
    assert.equal(mod.saveGlmWebToken(FAKE_TOKEN, home), true)
    assert.equal(readFileSync(mod.tokenStoragePath(home), 'utf8').trim(), FAKE_TOKEN)
    assert.equal(mod.saveGlmWebToken('', home), true)
    assert.equal(mod.credentialFromStorage(home), undefined)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

await test('工具信封解析：方括号主格式 / 旧格式 / 截断抢救 / 去重', () => {
  const raw = `${mod.BRACKET_OPEN ?? '[function_calls]'}\n[call:echo]{"text":"hi"}[/call]\n[call:echo]{"text":"hi"}[/call]\n[/function_calls]`
  const calls = mod.parseToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'echo')
  assert.equal(calls[0].arguments, '{"text":"hi"}')
  assert.deepEqual(mod.parseToolCalls('<<<TOOL_CALLS>>>[{"name":"read","arguments":{"file_path":"example.txt"}}]<</TOOL_CALLS>>>')?.length, 1)
  const partial = mod.salvagePartialCall('[call:echo]{"text":"hi"}')
  assert.equal(partial?.[0]?.name, 'echo')
  assert.equal(mod.parseToolCalls('这只是普通正文'), null)
})

await test('工具说明书与历史转写包含真实工具名与回灌格式', () => {
  const tools = [{ name: 'read_file', description: '读文件', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } }]
  const instructions = mod.renderToolInstructions(tools)
  assert.match(instructions, /\[function_calls\]/)
  assert.match(instructions, /read_file/)
  assert.match(instructions, /\[TOOL_RESULT for 调用 id\]/)
  const transcript = mod.renderTranscript([
    { role: 'user', content: [{ type: 'text', text: '读一下 example.txt' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"file_path":"example.txt"}' }] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_1', content: [{ type: 'text', text: 'hello' }] }] },
  ])
  assert.match(transcript, /\[TOOL_RESULT for call_1\] \(read_file\)/)
  assert.match(transcript, /hello/)
})

await test('diffDelta 对严格前缀只吐增量，对同一内容重渲染不重复吐', () => {
  assert.equal(mod.diffDelta('你好', '你好，世界'), '，世界')
  assert.equal(mod.diffDelta('HELLO_FROM_FILE', 'HELLO\nFROM'), '')
  assert.equal(mod.diffDelta('', '首次'), '首次')
})

await test('适配器满足 DSH 契约（含同步 imageRequestPricing），模型清单与目录正确', async () => {
  const client = mod.createGlmWebClient({ fetchImpl: fakeFetch([], []) })
  const adapter = new mod.GlmWebAdapter({ client, getRefreshToken: async () => FAKE_TOKEN, logger: quiet })
  for (const method of ['providerInfo', 'providerRetryPolicy', 'imageRequestPricing', 'listModels', 'resolveModel', 'prepareCall', 'stream']) {
    assert.equal(typeof adapter[method], 'function', `缺少 ${method}`)
  }
  assert.equal(typeof adapter.imageRequestPricing(), 'object', 'imageRequestPricing 必须同步返回对象')
  assert.equal(adapter.providerInfo().id, 'glm-web')
  const models = await adapter.listModels('glm-web')
  assert.ok(models.length >= 6, '内置兜底清单应包含多个可选模型')
  assert.deepEqual(models.map(row => row.id), mod.GLM_WEB_MODELS.map(row => row.id))
  const resolved = await adapter.resolveModel('glm-web', 'glm-web/deep')
  assert.equal(resolved.context.contextWindow, 128_000)
  const agent = await adapter.resolveModel('glm-web', 'a'.repeat(24))
  assert.equal(agent.name, '清言网页 · 智能体')
  const prepared = await adapter.prepareCall('glm-web', 'glm-web/chat')
  assert.equal(typeof prepared.stream, 'function')
})

await test('线上动态模型目录：selected_model 与推理强度进入请求体', async () => {
  const calls = []
  const frames = [{ conversation_id: 'conv-2', status: 'finish', parts: [{ content: [{ type: 'text', text: 'pong' }] }] }]
  const fetchImpl = fakeFetch(calls, frames)
  const client = mod.createGlmWebClient({ fetchImpl, logger: quiet, minIntervalMs: 0 })
  const adapter = new mod.GlmWebAdapter({ client, logger: quiet, fetchImpl, getRefreshToken: async () => FAKE_TOKEN })
  const models = await adapter.listModels('glm-web')
  assert.equal(models[0].id, 'glm-web/glm-5.3-flash', '线上默认模型应排在最前')
  assert.ok(models.some(row => row.id === 'glm-web/glm-5.3'))
  assert.ok(models.some(row => row.id === 'glm-web/chat'), '兼容别名保留')
  assert.ok(calls.some(row => row.url.includes('/chatglm/agent-api/operation/detail?tag=available_models')))
  const resolved = await adapter.resolveModel('glm-web', 'glm-web/glm-5.3')
  assert.deepEqual(resolved.reasoning.efforts.map(e => e.id), ['off', 'medium'])
  assert.equal(resolved.reasoning.defaultEffort, 'medium', '默认档位与另两渠道对齐用「深度」，不再默认快速')
  // DSH 契约：effort.id 非空且唯一、name 非空、defaultEffort 在列表内
  for (const row of models) {
    const info = await adapter.resolveModel('glm-web', row.id)
    const ids = info.reasoning.efforts.map(e => e.id)
    assert.equal(new Set(ids).size, ids.length, `${row.id} 的 effort.id 重复`)
    assert.ok(ids.every(id => typeof id === 'string' && id !== ''), `${row.id} 存在空 effort.id`)
    assert.ok(info.reasoning.efforts.every(e => typeof e.name === 'string' && e.name !== ''), `${row.id} 存在空 effort.name`)
    assert.ok(ids.includes(info.reasoning.defaultEffort), `${row.id} defaultEffort 不在列表内`)
  }
  const events = await collect(adapter.stream({
    model: 'glm-web/glm-5.3',
    reasoningEffort: 'medium',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
  }))
  assert.equal(events.at(-1).reason.kind, 'stop')
  const streamCall = calls.find(row => row.url.endsWith('/chatglm/backend-api/assistant/stream'))
  const meta = JSON.parse(streamCall.init.body).meta_data
  assert.equal(meta.selected_model, 'glm-5.3')
  assert.equal(meta.reasoning_effort, 'thinking', 'DSH 的 medium 应映射到上游 thinking')
  assert.equal(mod.mapReasoningEffort({ reasoningEfforts: [{ effort: 'deep_thinking' }] }, 'high'), 'deep_thinking')
})

await test('JWT device_id 与 X-Device-Id 保持一致', () => {
  const claims = Buffer.from(JSON.stringify({ device_id: 'd4f911afdevice1234' })).toString('base64url')
  const token = `eyJhbGciOiJIUzI1NiJ9.${claims}.signature-part`
  assert.equal(mod.deviceIdOf(token), 'd4f911afdevice1234')
  assert.notEqual(mod.deviceIdOf(FAKE_TOKEN), '')
})

await test('签到只读状态：积分流水判定今日已签 + 积分余额', async () => {
  const now = Date.now()
  // 流水时间用真实 epoch 秒（utc8Day 内部再做 +8h 偏移，测试里不要二次偏移）。
  const todaySeconds = Math.floor(now / 1000)
  const calls = []
  const fetchImpl = fakeFetch(calls, [], {
    scoreRecord: { status: 0, result: { list: [{ title: '登录赠送', created_at: todaySeconds, score: 200 }] } },
  })
  const client = mod.createGlmWebClient({ fetchImpl, logger: quiet, minIntervalMs: 0 })
  const status = await mod.fetchGlmWebStatus(FAKE_TOKEN, { client })
  assert.equal(status.state, 'checked-in')
  assert.equal(status.amount, 200)
  assert.equal(status.credit.total, 1234.5)
  // 流水完整但对不上账（假数据里只给了一笔赠送）：只给剩余，不给估算的总/已用
  assert.equal(status.credit.amount, undefined)
  assert.equal(status.credit.used, undefined)
  assert.equal(calls.length, 3, '刷新 + 积分流水 + 用户信息（无领取请求）')
  assert.equal(calls.some(row => row.url.includes('daily_login_score')), false)
  assert.ok(calls.some(row => row.url.includes('score_record?page=1&page_size=50')), '流水按 50 条分页拉取')
  const empty = mod.parseScoreRecord({ status: 0, result: { list: [{ title: '登录赠送', created_at: todaySeconds - 86400, score: 200 }] } }, now)
  assert.equal(empty.checkedIn, false)
})

await test('积分流水回放：总/已用/即将过期/来源构成与真实余额对账', () => {
  const now = Date.now()
  const sec = ms => Math.floor(ms / 1000)
  // 时间线（epoch 秒）：
  //   t0 昨天活动赠 100（不过期）+ 登录赠 200（t2 时刻过期）
  //   t1 今天上午消耗 43.2（先扣最先过期的登录赠 → 该赠剩 156.8）
  //   t2 登录赠到期 →「积分过期 -156.8」（只扣当时还剩的部分）
  //   t3 今天登录赠 200（明天过期）→ 7 天窗口内
  const t0 = sec(now) - 86400
  const t1 = sec(now) - 3600
  const t2 = sec(now) - 1800
  const t3 = sec(now) - 600
  const left = 300 // 活动赠 100 + 今天登录赠 200
  const ledger = mod.parseScoreLedger([
    { title: '2026年终活动基础积分', created_at: t0, score: '100.00', expired_at: 0 },
    { title: '登录赠送', created_at: t0, score: '200.00', expired_at: t2 },
    { title: '【Agent任务】读取网址并作总结', created_at: t1, score: '-43.20', expired_at: 0 },
    { title: '积分过期', created_at: t2, score: '-156.80', expired_at: 0 },
    { title: '登录赠送', created_at: t3, score: '200.00', expired_at: t3 + 86400 },
  ], left, now)
  assert.equal(ledger.complete, true)
  assert.equal(ledger.reconciled, true, 'granted-used-expired 必须等于剩余积分')
  assert.equal(ledger.granted, 500)
  assert.equal(ledger.used, 43.2)
  assert.equal(ledger.expired, 156.8)
  assert.equal(ledger.expiring, 200, '今天登录赠明天到期，落在 7 天窗口内')
  assert.equal(ledger.remaining, left)
  const names = Object.fromEntries(ledger.packages.map(row => [row.name, row]))
  assert.equal(names['登录赠送']?.remaining, 200)
  assert.equal(names['2026年终活动基础积分']?.remaining, 100, '消耗只扣最先过期的登录赠，活动赠原封不动')
})

await test('积分流水截断（has_more）时宁缺毋滥：只给剩余，不给估算值', async () => {
  const now = Date.now()
  const calls = []
  let page = 0
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    const text = String(url)
    if (text.endsWith('/chatglm/user-api/user/refresh')) {
      return Response.json({ code: 0, result: { access_token: FAKE_ACCESS, refresh_token: FAKE_TOKEN } })
    }
    if (text.includes('/chatglm/member-api/member/score_record')) {
      page += 1
      return Response.json({
        status: 0,
        result: {
          // 每页都有下一页：拉满 SCORE_MAX_PAGES 后按截断处理
          list: [{ title: '登录赠送', created_at: Math.floor(now / 1000) - page * 86400, score: 200, expired_at: Math.floor(now / 1000) - page * 86400 + 86400 }],
          has_more: true,
        },
      })
    }
    if (text.includes('/chatglm/user-api/user/info')) {
      return Response.json({ status: 0, result: { is_guest: false, member_info: { left_score: '99999.99', score_rule: '' } } })
    }
    throw new Error(`未预期的请求：${text}`)
  }
  const client = mod.createGlmWebClient({ fetchImpl, logger: quiet, minIntervalMs: 0 })
  const status = await mod.fetchGlmWebStatus(FAKE_TOKEN, { client })
  assert.equal(status.state, 'claimable', '第一页流水里今天的登录赠送已是昨天的时间戳')
  assert.equal(status.credit.total, 99999.99)
  assert.equal(status.credit.amount, undefined, '截断的流水不给「总」')
  assert.equal(status.credit.used, undefined, '截断的流水不给「已用」')
  assert.equal(status.credit.packages, undefined, '截断的流水不给来源构成')
  assert.ok(calls.filter(row => String(row.url).includes('score_record')).length >= 8, '至少拉满 8 页才认定截断')
})

await test('签到领取：status=10001 幂等、成功到账、访客跳过', async () => {
  const calls = []
  const fetchImpl = fakeFetch(calls, [], { claimResult: { status: 0, result: { score: 200 } } })
  const client = mod.createGlmWebClient({ fetchImpl, logger: quiet, minIntervalMs: 0 })
  const got = await mod.claimGlmWeb(FAKE_TOKEN, { client })
  assert.equal(got.kind, 'claimed')
  assert.equal(got.credit, 200)

  const calls2 = []
  const again = await mod.claimGlmWeb(FAKE_TOKEN, {
    client: mod.createGlmWebClient({ fetchImpl: fakeFetch(calls2, [], { claimResult: { status: 10001 } }), logger: quiet, minIntervalMs: 0 }),
  })
  assert.equal(again.kind, 'already-claimed')
  const guest = await mod.fetchGlmWebStatus(FAKE_TOKEN, {
    client: mod.createGlmWebClient({ fetchImpl: fakeFetch([], [], { userInfo: { status: 0, result: { is_guest: true } } }), logger: quiet, minIntervalMs: 0 }),
  })
  assert.equal(guest.state, 'inactive')
  assert.equal(guest.guest, true)
})

await test('端到端流式：刷新 token → 工具信封 → tool-call 事件 → 会话回收', async () => {
  const calls = []
  const frames = [{
    conversation_id: 'conv-fake-123',
    status: 'finish',
    parts: [{ content: [{ type: 'text', text: '[function_calls]\n[call:echo]{"text":"hi"}[/call]\n[/function_calls]' }] }],
  }]
  const client = mod.createGlmWebClient({ fetchImpl: fakeFetch(calls, frames), logger: quiet, minIntervalMs: 0 })
  const adapter = new mod.GlmWebAdapter({ client, getRefreshToken: async () => FAKE_TOKEN, logger: quiet })
  const events = await collect(adapter.stream({
    model: 'glm-web/chat',
    messages: [{ role: 'user', content: [{ type: 'text', text: '调用 echo' }] }],
    tools: [{ name: 'echo', description: '回声', parameters: { type: 'object', properties: { text: { type: 'string' } } } }],
  }))
  const toolCall = events.find(row => row.type === 'tool-call-delta')
  assert.equal(toolCall?.name, 'echo')
  assert.equal(toolCall?.argumentsDelta, '{"text":"hi"}')
  assert.equal(events.at(-1).type, 'finish')
  assert.equal(events.at(-1).reason.kind, 'tool-calls')
  assert.ok(calls.some(row => row.url.endsWith('/chatglm/user-api/user/refresh')))
  assert.ok(calls.some(row => row.url.endsWith('/chatglm/backend-api/assistant/stream')))
})

await test('本机工具两轮闭环：DSH 调用事件 → role=tool 结果回灌 → 最终答复', async () => {
  const calls = []
  const responseFrames = [
    [{ conversation_id: 'conv-tool-1', status: 'finish', parts: [{ content: [{ type: 'text', text: '[function_calls]\n[call:read]{"file_path":"D:/fixture.txt"}[/call]\n[/function_calls]' }] }] }],
    [{ conversation_id: 'conv-tool-2', status: 'finish', parts: [{ content: [{ type: 'text', text: '文件内容是：上下文已保留。' }] }] }],
  ]
  const fetchImpl = fakeFetch(calls, [])
  let requestIndex = 0
  const sequencedFetch = async (url, init) => {
    if (String(url).endsWith('/chatglm/backend-api/assistant/stream')) {
      return fakeFetch(calls, responseFrames[requestIndex++])(url, init)
    }
    return fetchImpl(url, init)
  }
  const client = mod.createGlmWebClient({ fetchImpl: sequencedFetch, logger: quiet, minIntervalMs: 0 })
  const adapter = new mod.GlmWebAdapter({ client, getRefreshToken: async () => FAKE_TOKEN, logger: quiet })
  const tools = [{ name: 'read', description: '读取文件', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } }]
  const first = await collect(adapter.stream({
    model: 'glm-web/glm-5.3', tools, sessionId: 'tool-session',
    messages: [{ role: 'user', content: [{ type: 'text', text: '读取 fixture.txt' }] }],
  }))
  const toolCall = first.find(row => row.type === 'block-end' && row.block?.type === 'tool-call')?.block
  assert.equal(toolCall?.name, 'read')
  assert.equal(toolCall?.arguments, '{"file_path":"D:/fixture.txt"}')
  assert.equal(first.at(-1).reason.kind, 'tool-calls', '首轮必须让 DSH 接手执行本机工具')
  const second = await collect(adapter.stream({
    model: 'glm-web/glm-5.3', tools, sessionId: 'tool-session',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '读取 fixture.txt' }] },
      { role: 'assistant', content: [toolCall] },
      { role: 'tool', toolCallId: toolCall.id, content: [{ type: 'text', text: '上下文已保留。' }] },
    ],
  }))
  assert.equal(second.filter(row => row.type === 'text-delta').map(row => row.text).join(''), '文件内容是：上下文已保留。')
  assert.equal(second.at(-1).reason.kind, 'stop')
  const upstreamBodies = calls.filter(row => String(row.url).endsWith('/chatglm/backend-api/assistant/stream'))
  assert.equal(upstreamBodies.length, 2)
  const secondPrompt = JSON.parse(upstreamBodies[1].init.body).messages[0].content[0].text
  assert.match(secondPrompt, /\[TOOL_RESULT for call_/)
  assert.match(secondPrompt, /\(read\)/)
  assert.match(secondPrompt, /上下文已保留。/)
})

await test('清言增量 SSE 不重复：if_increase_push 逐帧累加、结束快照只替换不拼接', async () => {
  // 实测抓包形态：if_increase_push=true 的帧是增量片段，结束帧（false + part.status=finish）才是完整快照。
  const calls = []
  const frames = [
    { conversation_id: 'conv-inc', status: 'init', meta_data: { if_increase_push: false }, parts: [] },
    { conversation_id: 'conv-inc', status: 'init', meta_data: { if_increase_push: true }, parts: [{ logic_id: 'p1', status: 'init', content: [{ type: 'text', text: '现在' }] }] },
    { conversation_id: 'conv-inc', status: 'init', meta_data: { if_increase_push: true }, parts: [{ logic_id: 'p1', status: 'init', content: [{ type: 'text', text: '是 10:30。' }] }] },
    { conversation_id: 'conv-inc', status: 'init', meta_data: { if_increase_push: false }, parts: [{ logic_id: 'p1', status: 'finish', content: [{ type: 'text', text: '现在是 10:30。' }] }] },
    { conversation_id: 'conv-inc', status: 'finish', meta_data: { if_increase_push: false }, parts: [{ logic_id: 'p1', status: 'finish', content: [{ type: 'text', text: '现在是 10:30。' }] }] },
  ]
  const client = mod.createGlmWebClient({ fetchImpl: fakeFetch(calls, frames), logger: quiet, minIntervalMs: 0 })
  let answer = ''
  for await (const ev of client.chat({
    credential: FAKE_TOKEN, assistantId: 'a', selectedModel: 'glm-5.3-flash', prompt: 'hi',
  })) {
    if (ev.kind === 'text') answer += ev.delta
  }
  assert.equal(answer, '现在是 10:30。', '结束快照既不能丢也不能被重复拼到正文后面')
})

await test('清言多段 logic_id 增量按出现顺序拼接，思考与正文互不串段', async () => {
  const calls = []
  const frames = [
    { conversation_id: 'conv-multi', status: 'init', meta_data: { if_increase_push: true }, parts: [{ logic_id: 't', status: 'init', content: [{ type: 'think', think: '思考' }] }] },
    { conversation_id: 'conv-multi', status: 'init', meta_data: { if_increase_push: false }, parts: [{ logic_id: 't', status: 'finish', content: [{ type: 'think', think: '思考完成' }] }] },
    { conversation_id: 'conv-multi', status: 'init', meta_data: { if_increase_push: true }, parts: [{ logic_id: 'a', status: 'init', content: [{ type: 'text', text: 'A1' }] }] },
    { conversation_id: 'conv-multi', status: 'init', meta_data: { if_increase_push: true }, parts: [{ logic_id: 'a', status: 'init', content: [{ type: 'text', text: 'A2' }] }] },
    { conversation_id: 'conv-multi', status: 'finish', meta_data: { if_increase_push: false }, parts: [
      { logic_id: 't', status: 'finish', content: [{ type: 'think', think: '思考完成' }] },
      { logic_id: 'a', status: 'finish', content: [{ type: 'text', text: 'A1A2' }] },
    ] },
  ]
  const client = mod.createGlmWebClient({ fetchImpl: fakeFetch(calls, frames), logger: quiet, minIntervalMs: 0 })
  let answer = ''
  let thought = ''
  for await (const ev of client.chat({
    credential: FAKE_TOKEN, assistantId: 'a', selectedModel: 'glm-5.3-flash', prompt: 'hi',
  })) {
    if (ev.kind === 'text') answer += ev.delta
    if (ev.kind === 'reasoning') thought += ev.delta
  }
  assert.equal(answer, 'A1A2')
  assert.equal(thought, '思考完成')
})

await test('清言思考内容走 reasoning-delta 事件，不被装配器当成正文', async () => {
  const calls = []
  const frames = [
    { conversation_id: 'conv-think', status: 'init', meta_data: { if_increase_push: true }, parts: [{ logic_id: 't', status: 'init', content: [{ type: 'think', think: '想' }] }] },
    { conversation_id: 'conv-think', status: 'finish', meta_data: { if_increase_push: false }, parts: [
      { logic_id: 't', status: 'finish', content: [{ type: 'think', think: '想完了' }] },
      { logic_id: 'a', status: 'finish', content: [{ type: 'text', text: '答案' }] },
    ] },
  ]
  const fetchImpl = fakeFetch(calls, frames)
  const client = mod.createGlmWebClient({ fetchImpl, logger: quiet, minIntervalMs: 0 })
  const adapter = new mod.GlmWebAdapter({ client, getRefreshToken: async () => FAKE_TOKEN, logger: quiet })
  const events = await collect(adapter.stream({
    model: 'glm-web/chat',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }))
  const reasoningIndex = events.find(e => e.type === 'block-start' && e.blockType === 'reasoning')?.index
  assert.equal(typeof reasoningIndex, 'number')
  assert.ok(events.some(e => e.type === 'reasoning-delta' && e.index === reasoningIndex))
  assert.equal(events.some(e => e.type === 'text-delta' && e.index === reasoningIndex), false, '正文增量不能挂在 reasoning 块的 index 上')
})

await test('纯文本回答不触发额外重试（tools 非空也只调一次上游）', async () => {
  const calls = []
  const frames = [
    { conversation_id: 'conv-plain', status: 'finish', meta_data: { if_increase_push: true }, parts: [{ logic_id: 'a', status: 'finish', content: [{ type: 'text', text: '2' }] }] },
  ]
  const client = mod.createGlmWebClient({ fetchImpl: fakeFetch(calls, frames), logger: quiet, minIntervalMs: 0 })
  const adapter = new mod.GlmWebAdapter({ client, getRefreshToken: async () => FAKE_TOKEN, logger: quiet })
  const events = await collect(adapter.stream({
    model: 'glm-web/chat',
    messages: [{ role: 'user', content: [{ type: 'text', text: '1+1?' }] }],
    tools: [{ name: 'pwsh', description: '执行命令', parameters: { type: 'object', properties: { command: { type: 'string' } } } }],
  }))
  const streamCalls = calls.filter(row => String(row.url).endsWith('/chatglm/backend-api/assistant/stream'))
  assert.equal(streamCalls.length, 1, '普通回答不应再白调一次模型')
  assert.equal(events.filter(e => e.type === 'text-delta').map(e => e.text).join(''), '2')
})

await test('未配置登录态时给出明确错误，不发任何请求', async () => {
  const calls = []
  const client = mod.createGlmWebClient({ fetchImpl: fakeFetch(calls, []), logger: quiet })
  const adapter = new mod.GlmWebAdapter({ client, getRefreshToken: async () => undefined, logger: quiet })
  const events = await collect(adapter.stream({ model: 'glm-web/chat', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }))
  assert.equal(events.at(-1).reason.failure.code, 'MISSING_CREDENTIAL')
  assert.equal(calls.length, 0)
})

// apply() 级集成：provider 注册 + 签到面板 + 路由不回显凭据
const ORIGINAL_FETCH = globalThis.fetch
const useFakeGlobalFetch = (calls, options = {}) => {
  globalThis.fetch = fakeFetch(calls, [], options)
}
const restoreGlobalFetch = () => { globalThis.fetch = ORIGINAL_FETCH }

const runApply = async (home, registered, handlers, disposers) => {
  setHome(home)
  const collectEffect = fn => {
    const dispose = fn?.()
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  const ctx = {
    logger: quiet,
    effect: collectEffect,
    get() { return undefined },
    inject(deps, fn) {
      if (deps.includes('credentials')) {
        // 内存版凭据服务：桌面端是 ctx.credentials，手机端只有这套服务；
        // 测试里用同一接口验证「凭据只进服务、路由不回显」的契约。
        const mem = new Map()
        return fn({
          credentials: {
            resolve: async ref => (mem.has(ref) ? { value: mem.get(ref) } : undefined),
            set: async (ref, value) => { mem.set(ref, String(value)) },
            unset: async ref => { mem.delete(ref) },
          },
          effect: collectEffect,
        })
      }
      if (deps.includes('llm')) return fn({ llm: { registerAdapter(ids, adapter) { registered.push({ ids, adapter }); return () => {} } }, effect: collectEffect })
      if (deps.includes('webServer')) return fn({ webServer: { register: item => { handlers.set(item.path, item.handler); return () => {} } }, effect: collectEffect })
      return undefined
    },
  }
  const mod = await import(`file:///D:/dsh-codearts/index.js?case=${Math.random().toString(36).slice(2)}`)
  mod.apply(ctx)
  await new Promise(resolve => setTimeout(resolve, 200))
  return mod
}

const callRoute = (handler, method, route, body, headers = {}) => new Promise((resolve, reject) => {
  let status = 0
  let responseHeaders = {}
  const chunks = []
  const req = { method, url: `/api/codearts-checkin${route}`, headers }
  if (body !== undefined) req[Symbol.asyncIterator] = async function* () { yield Buffer.from(JSON.stringify(body)) }
  const res = {
    writeHead(code, head) { status = code; responseHeaders = head ?? {} },
    end(text) {
      chunks.push(text)
      const raw = chunks.join('')
      let json = {}
      try { json = raw === '' ? {} : JSON.parse(raw) } catch { json = { raw } }
      resolve({ status, headers: responseHeaders, json })
    },
  }
  Promise.resolve(handler(req, res)).catch(reject)
})

await test('apply() 注册动态模型渠道、接入签到面板，且路由不回显凭据', async () => {
  const home = sandbox(`refs:\n  GLM_WEB_REFRESH_TOKEN: '${FAKE_TOKEN}'\n`)
  const registered = []
  const handlers = new Map()
  const disposers = []
  const calls = []
  try {
    useFakeGlobalFetch(calls)
    const app = await runApply(home, registered, handlers, disposers)
    app.__glmWebLoginForTests.disableBrowser()
    const glm = registered.find(row => row.ids[0] === 'glm-web')
    assert.ok(glm, '未注册 glm-web 适配器')
    assert.equal(glm.adapter.providerInfo().name, '智谱清言 网页版（积分）')
    assert.equal(typeof glm.adapter.imageRequestPricing(), 'object')
    const catalog = await glm.adapter.catalog({ refresh: true })
    assert.equal(catalog.source, 'upstream', '适配器应读到线上动态模型目录')
    assert.equal(catalog.models[0].id, 'glm-web/glm-5.3-flash', '线上默认模型应排在最前')
    const models = await glm.adapter.listModels('glm-web')
    assert.equal(models[0].id, 'glm-web/glm-5.3-flash')
    const handler = handlers.get('/api/codearts-checkin')
    assert.ok(handler, '未挂载 /api/codearts-checkin')

    const state = await callRoute(handler, 'GET', '/glm-web')
    assert.equal(state.status, 200)
    assert.equal(state.json.configured, true)
    assert.equal(state.json.provider, 'glm-web')
    assert.equal(state.json.catalogSource, 'upstream')
    assert.ok(state.json.models.some(row => row.id === 'glm-web/glm-5.3'))
    assert.equal(JSON.stringify(state.json).includes(FAKE_TOKEN), false, '状态路由不得回显凭据')

    // 签到面板：/status 含智谱清言虚拟账号；/claim 触发幂等领取
    const status = await callRoute(handler, 'GET', '/status?refresh=1')
    const channel = status.json.channels.find(row => row.id === 'glm-web')
    assert.ok(channel, '/status 应包含智谱清言渠道')
    assert.equal(channel.accounts.length, 1)
    assert.equal(channel.accounts[0].state, 'claimable')
    assert.equal(channel.accounts[0].credit.total, 1234.5)
    const claimed = await callRoute(handler, 'POST', '/claim', { only: 'glm-web' })
    assert.equal(claimed.json.summary.claimed, 1)
    assert.equal(claimed.json.results[0].channel, 'glm-web')
    assert.equal(JSON.stringify(claimed.json).includes(FAKE_TOKEN), false)

    const checkin = await callRoute(handler, 'POST', '/glm-web/checkin')
    assert.equal(checkin.json.kind, 'claimed')

    // 设置页「添加账号」：没有本机客户端登录态、也拉不起专用浏览器时，
    // 像 buddy/codearts 一样返回 loginUrl 交给前端 window.open。
    const add = await callRoute(handler, 'POST', '/accounts/add', { channel: 'glm-web' })
    assert.equal(add.status, 200)
    assert.equal(add.json.ok, true)
    assert.equal(add.json.mode, 'browser-url')
    assert.equal(add.json.mobile, false)
    assert.equal(add.json.loginUrl, 'https://chatglm.cn')
    assert.match(add.json.message, /未找到可用的 Edge \/ Chrome 浏览器/)
    assert.equal(JSON.stringify(add.json).includes(FAKE_TOKEN), false)

    // 手机端（含手机浏览器远程连电脑）：不启动专用桌面浏览器，返回 browser-url + mobile 标记。
    const mobileAdd = await callRoute(handler, 'POST', '/accounts/add', { channel: 'glm-web' }, {
      host: '127.0.0.1:9983',
      'user-agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36',
    })
    assert.equal(mobileAdd.status, 200)
    assert.equal(mobileAdd.json.mode, 'browser-url')
    assert.equal(mobileAdd.json.mobile, true)
    assert.equal(mobileAdd.json.loginUrl, 'https://chatglm.cn')
    assert.match(mobileAdd.json.message, /未找到可用的 Edge \/ Chrome 浏览器/)
    assert.equal(JSON.stringify(mobileAdd.json).includes(FAKE_TOKEN), false)

    const cleared = await callRoute(handler, 'POST', '/glm-web/token', { token: '' })
    assert.equal(cleared.json.ok, true)
    // 传空串只清旧版单账号镜像；账号池里的账号仍在（要用「退出账号」逐个删）。
    const afterClear = await callRoute(handler, 'GET', '/status?refresh=1')
    assert.equal(afterClear.json.channels.find(row => row.id === 'glm-web').accounts.length, 1)
    assert.equal(existsSync(`${home}/storages/glm-web/token.txt`) ? readFileSync(`${home}/storages/glm-web/token.txt`, 'utf8').trim() : '', '')
  } finally {
    restoreGlobalFetch()
    for (const dispose of disposers.splice(0)) { try { dispose() } catch { /* 已释放 */ } }
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

await test('未配置清言登录态时签到面板显示 inactive 且不发上游请求', async () => {
  const home = sandbox()
  const registered = []
  const handlers = new Map()
  const disposers = []
  const calls = []
  try {
    useFakeGlobalFetch(calls)
    await runApply(home, registered, handlers, disposers)
    const handler = handlers.get('/api/codearts-checkin')
    const status = await callRoute(handler, 'GET', '/status?refresh=1')
    const channel = status.json.channels.find(item => item.id === 'glm-web')
    assert.ok(channel, '/status 应包含智谱清言渠道')
    // 多账号模型：没有任何登录态时渠道下就是 0 条账号（不再是虚拟占位账号）。
    assert.equal(channel.accounts.length, 0)
    const claim = await callRoute(handler, 'POST', '/claim', { only: 'glm-web' })
    assert.equal(claim.json.summary.claimed, 0)
    assert.equal(calls.some(item => String(item.url).includes('chatglm.cn')), false)
  } finally {
    restoreGlobalFetch()
    for (const dispose of disposers.splice(0)) { try { dispose() } catch { /* 已释放 */ } }
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

await test('设置页添加/清除清言登录态：账号池闭环、多账号共存且不回显凭据', async () => {
  const home = sandbox()
  const registered = []
  const handlers = new Map()
  const disposers = []
  const calls = []
  // 第二个账号：不同 uid 的合法 refresh token，验证多账号共存与逐个退出。
  const SECOND_TOKEN = `eyJhbGciOiJIUzI1NiJ9.${
    Buffer.from(JSON.stringify({ type: 'refresh', uid: 'uid-second', exp: 1814082649 })).toString('base64url')
  }.sig2`
  try {
    useFakeGlobalFetch(calls)
    const app = await runApply(home, registered, handlers, disposers)
    app.__glmWebLoginForTests.disableBrowser()
    const handler = handlers.get('/api/codearts-checkin')
    const add = await callRoute(handler, 'POST', '/accounts/add', { channel: 'glm-web' })
    assert.equal(add.status, 200)
    assert.equal(add.json.mode, 'browser-url')
    const saved = await callRoute(handler, 'POST', '/glm-web/token', { token: FAKE_TOKEN })
    assert.equal(saved.json.ok, true)
    assert.equal(saved.json.configured, true)
    assert.ok(saved.json.accountId, '手动粘贴应落成账号池条目并返回 accountId')
    assert.equal(readFileSync(`${home}/storages/glm-web/token.txt`, 'utf8').trim(), FAKE_TOKEN)
    const status = await callRoute(handler, 'GET', '/status?refresh=1')
    const channel = status.json.channels.find(row => row.id === 'glm-web')
    assert.equal(channel.accounts.length, 1)
    assert.equal(channel.accounts[0].state, 'claimable')

    // 多账号：第二个账号（不同身份）追加成第二条，互不覆盖。
    const second = await callRoute(handler, 'POST', '/glm-web/token', { token: SECOND_TOKEN })
    assert.equal(second.json.ok, true)
    assert.notEqual(second.json.accountId, saved.json.accountId)
    const twoRows = await callRoute(handler, 'GET', '/status?refresh=1')
    const two = twoRows.json.channels.find(row => row.id === 'glm-web')
    assert.equal(two.accounts.length, 2)
    assert.equal(JSON.stringify(twoRows.json).includes(FAKE_TOKEN), false)
    assert.equal(JSON.stringify(twoRows.json).includes(SECOND_TOKEN), false)

    // 首选切换与启停是渠道通用路由，清言账号同样可用。
    const preferred = await callRoute(handler, 'POST', '/accounts/prefer', { channel: 'glm-web', accountId: second.json.accountId })
    assert.equal(preferred.json.ok, true)
    const disabled = await callRoute(handler, 'POST', '/accounts/toggle', { channel: 'glm-web', accountId: second.json.accountId, enabled: false })
    assert.equal(disabled.json.ok, true)
    const afterToggle = await callRoute(handler, 'GET', '/status?refresh=1')
    assert.equal(afterToggle.json.channels.find(row => row.id === 'glm-web').accounts.filter(row => row.enabled !== false).length, 1)

    const badRemove = await callRoute(handler, 'POST', '/accounts/remove', { channel: 'glm-web', accountId: 'not-exist' })
    assert.equal(badRemove.status, 404)
    const removed = await callRoute(handler, 'POST', '/accounts/remove', { channel: 'glm-web', accountId: second.json.accountId })
    assert.equal(removed.status, 200)
    assert.equal(removed.json.ok, true)
    assert.equal(JSON.stringify(removed.json).includes(SECOND_TOKEN), false)
    // 还剩一条账号：旧版镜像保留最近一次写入的登录态（第二个账号的）
    assert.equal(readFileSync(`${home}/storages/glm-web/token.txt`, 'utf8').trim(), SECOND_TOKEN)
    const removed2 = await callRoute(handler, 'POST', '/accounts/remove', { channel: 'glm-web', accountId: saved.json.accountId })
    assert.equal(removed2.json.ok, true)
    assert.equal(JSON.stringify(removed2.json).includes(FAKE_TOKEN), false)
    // 最后一条退出：旧版单账号镜像一并清掉
    assert.equal(existsSync(`${home}/storages/glm-web/token.txt`) ? readFileSync(`${home}/storages/glm-web/token.txt`, 'utf8').trim() : '', '')
    const afterRemove = await callRoute(handler, 'GET', '/status?refresh=1')
    assert.equal(afterRemove.json.channels.find(row => row.id === 'glm-web').accounts.length, 0)
  } finally {
    restoreGlobalFetch()
    for (const dispose of disposers.splice(0)) { try { dispose() } catch { /* 已释放 */ } }
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

await test('浏览器登录辅助扩展只读取 chatglm.cn 并回传本机回调', async () => {
  const login = await import('file:///D:/dsh-codearts/lib/glm-web-login.js')
  const cb = 'http://127.0.0.1:9983/api/codearts-checkin/glm-web/login/callback'
  const state = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4'
  const files = login.loginExtensionFiles(cb, state)
  assert.equal(files.manifest.manifest_version, 3)
  assert.deepEqual(files.manifest.host_permissions, ['https://chatglm.cn/*', 'http://127.0.0.1/*', 'http://localhost/*'])
  assert.equal(files.manifest.content_scripts[0].matches[0], 'https://chatglm.cn/*')
  assert.match(files.background, /chatglm_refresh_token/)
  assert.match(files.background, /chrome\.cookies\.onChanged/)
  assert.match(files.background, /chrome\.cookies\.getAll/)
  assert.match(files.background, /config\.json/)
  assert.match(files.background, /data\.ok === true/)
  assert.match(files.content, /glm-web-scan/)
  assert.ok(files.background.includes(cb))
  assert.ok(files.background.includes(state))
  const home = sandbox()
  try {
    const dir = join(home, 'storages', 'glm-web', 'login-extension')
    await login.writeLoginExtension(dir, cb, state)
    assert.ok(readFileSync(join(dir, 'manifest.json'), 'utf8').includes('chatglm.cn'))
    assert.ok(readFileSync(join(dir, 'background.js'), 'utf8').includes(state))
    const cfg = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
    assert.equal(cfg.callbackUrl, cb)
    assert.equal(cfg.state, state)
    // 再次写入新 state 时 config.json 跟着更新：旧浏览器进程也能读到最新 state。
    const next = 'b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5'
    await login.writeLoginExtension(dir, cb, next)
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).state, next)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

await test('浏览器登录回调：一次性 state + CORS + 保存登录态且不回显', async () => {
  const home = sandbox()
  const registered = []
  const handlers = new Map()
  const disposers = []
  const calls = []
  const host = '127.0.0.1:9983'
  try {
    useFakeGlobalFetch(calls)
    const { __glmWebLoginForTests } = await runApply(home, registered, handlers, disposers)
    const handler = handlers.get('/api/codearts-checkin')
    const state = 'f1e2d3c4b5a6f1e2d3c4b5a6f1e2d3c4'
    __glmWebLoginForTests.begin(state)

    const preflight = await callRoute(handler, 'OPTIONS', '/glm-web/login/callback', undefined, { host })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers['Access-Control-Allow-Origin'], `http://${host}`)

    // 扩展 service worker 的 Origin 是 chrome-extension://<id>，必须原样回显才能过 CORS。
    const extPreflight = await callRoute(handler, 'OPTIONS', '/glm-web/login/callback', undefined, {
      host, origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
    })
    assert.equal(extPreflight.headers['Access-Control-Allow-Origin'], 'chrome-extension://abcdefghijklmnopabcdefghijklmnop')
    assert.equal(extPreflight.headers['Access-Control-Allow-Private-Network'], 'true')
    assert.equal(extPreflight.headers.Vary, 'Origin')
    const sitePreflight = await callRoute(handler, 'OPTIONS', '/glm-web/login/callback', undefined, {
      host, origin: 'https://chatglm.cn',
    })
    assert.equal(sitePreflight.headers['Access-Control-Allow-Origin'], 'https://chatglm.cn')
    // 其它外站 Origin 不回显。
    const evilPreflight = await callRoute(handler, 'OPTIONS', '/glm-web/login/callback', undefined, {
      host, origin: 'https://evil.example',
    })
    assert.equal(evilPreflight.headers['Access-Control-Allow-Origin'], `http://${host}`)

    const badState = await callRoute(handler, 'POST', '/glm-web/login/callback', { token: FAKE_TOKEN, state: 'wrong' }, { host })
    assert.equal(badState.json.ok, false)
    assert.equal(existsSync(`${home}/storages/glm-web/token.txt`) ? readFileSync(`${home}/storages/glm-web/token.txt`, 'utf8').trim() : '', '')

    const guestReject = await callRoute(handler, 'POST', '/glm-web/login/callback', { token: GUEST_TOKEN, state }, { host })
    assert.equal(guestReject.json.ok, false)
    assert.equal(guestReject.json.guest, true)
    assert.equal(existsSync(`${home}/storages/glm-web/token.txt`) ? readFileSync(`${home}/storages/glm-web/token.txt`, 'utf8').trim() : '', '')
    // 访客令牌被拒后登录会话不能作废：浏览器窗口继续等真实登录
    assert.equal((await callRoute(handler, 'GET', '/glm-web/login/status')).json.active, true)

    const ok = await callRoute(handler, 'POST', '/glm-web/login/callback', { token: FAKE_TOKEN, state }, { host })
    assert.equal(ok.json.ok, true)
    assert.equal(ok.json.configured, true)
    assert.equal(JSON.stringify(ok.json).includes(FAKE_TOKEN), false)
    assert.equal(readFileSync(`${home}/storages/glm-web/token.txt`, 'utf8').trim(), FAKE_TOKEN)

    // 同一个 state 不能 reused
    const replay = await callRoute(handler, 'POST', '/glm-web/login/callback', { token: FAKE_TOKEN, state }, { host })
    assert.equal(replay.json.ok, false)
    const status = await callRoute(handler, 'GET', '/glm-web/login/status')
    assert.equal(status.json.active, false)
    assert.equal(status.json.configured, true)
  } finally {
    restoreGlobalFetch()
    for (const dispose of disposers.splice(0)) { try { dispose() } catch { /* 已释放 */ } }
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

const makeCookieDb = async (appDataDir, rows) => {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = join(appDataDir, 'chatglm', 'Network')
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'Cookies'))
  db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, expires_utc INTEGER)')
  const insert = db.prepare('INSERT INTO cookies (host_key,name,value,encrypted_value,expires_utc) VALUES (?,?,?,?,?)')
  for (const row of rows) insert.run(row.host_key, row.name, row.value ?? '', row.encrypted_value ?? null, 0)
  db.close()
}

const withAppData = async (dir, fn) => {
  const prev = { a: process.env.APPDATA, l: process.env.LOCALAPPDATA }
  process.env.APPDATA = dir
  process.env.LOCALAPPDATA = dir
  try { return await fn() } finally {
    process.env.APPDATA = prev.a
    process.env.LOCALAPPDATA = prev.l
  }
}

await test('浏览器探测兼容 Windows 的 ProgramFiles(x86) 环境变量名', async () => {
  const login = await import('file:///D:/dsh-codearts/lib/glm-web-login.js')
  const norm = list => list.map(p => p.replace(/\\/g, '/'))
  const candidates = norm(login.browserCandidates({
    platform: 'win32',
    env: { 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
  }))
  assert.equal(candidates[0], 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
  // 即使宿主清了环境变量，系统默认安装位置仍在候选里
  const bare = norm(login.browserCandidates({ platform: 'win32', env: {} }))
  assert.ok(bare.includes('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'))
})

await test('登录浏览器参数：独立 profile、不靠命令行加载扩展，遗留 profile 可清理', async () => {
  const login = await import('file:///D:/dsh-codearts/lib/glm-web-login.js')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-glmweb-profile-'))
  try {
    const a = login.createLoginProfileDir(dir)
    const b = login.createLoginProfileDir(dir)
    assert.notEqual(a.dir, b.dir, '两次登录必须用不同 profile，避免单实例锁互抢导致闪退')
    const args = login.loginBrowserArgs({ profileDir: a.dir, port: 9222 })
    assert.ok(args.some(arg => arg.includes(`--user-data-dir=${a.dir}`)))
    assert.ok(args.includes('--remote-debugging-port=9222'))
    // Chrome 137+ / 新版 Edge 已移除命令行加载扩展：旧参数会让窗口启动异常
    assert.equal(args.some(arg => /^--load-extension=|^--disable-extensions-except=|^--enable-unsafe-extension-debugging/.test(arg)), false)
    assert.equal(args[args.length - 1], 'https://chatglm.cn', 'URL 必须在最后')
    // 旧版固定 profile 与已退出的旧 profile 目录都要清掉，保留当前目录
    await mkdirSync(join(dir, 'storages', 'glm-web', 'login-profile'), { recursive: true })
    await mkdirSync(join(dir, 'storages', 'glm-web', 'login-profile-old'), { recursive: true })
    await mkdirSync(a.dir, { recursive: true })
    login.cleanupLoginProfiles(a.base, a.dir)
    assert.equal(existsSync(join(a.base, 'login-profile')), false)
    assert.equal(existsSync(join(a.base, 'login-profile-old')), false)
    assert.equal(existsSync(a.dir), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await test('读取本机清言客户端 cookie 库：明文 refresh_token 可导入，加密 v10 忽略', async () => {
  const login = await import('file:///D:/dsh-codearts/lib/glm-web-login.js')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-glmweb-client-'))
  const encDir = mkdtempSync(join(tmpdir(), 'dsh-glmweb-client-enc-'))
  const accessDir = mkdtempSync(join(tmpdir(), 'dsh-glmweb-client-access-'))
  try {
    await makeCookieDb(dir, [
      { host_key: '.chatglm.cn', name: 'chatglm_token', value: `access.${'c'.repeat(50)}.x` },
      { host_key: '.chatglm.cn', name: 'chatglm_refresh_token', value: FAKE_TOKEN },
      { host_key: '.example.com', name: 'chatglm_refresh_token', value: `other.${'d'.repeat(50)}.x` },
    ])
    const hit = await login.readChatglmDesktopToken({
      paths: login.chatglmClientCookiePaths({ platform: 'win32', env: { APPDATA: dir, LOCALAPPDATA: dir } }),
    })
    assert.equal(hit.found, true)
    assert.equal(hit.token, FAKE_TOKEN)
    assert.equal(hit.locked, false)
    assert.equal(JSON.stringify(hit).includes('other.'), false)

    // 只有 v10 加密值（DPAPI/AES）时不硬解，返回可解释的原因
    await makeCookieDb(encDir, [
      { host_key: '.chatglm.cn', name: 'chatglm_refresh_token', value: '', encrypted_value: Buffer.from('v10' + 'x'.repeat(40)) },
    ])
    const enc = await login.readChatglmDesktopToken({
      paths: login.chatglmClientCookiePaths({ platform: 'win32', env: { APPDATA: encDir, LOCALAPPDATA: encDir } }),
    })
    assert.equal(enc.token, undefined)
    assert.equal(enc.found, false)
    assert.match(enc.reason, /未在本机找到/)

    // 只有访问令牌没有 refresh_token：不冒充 refresh_token 保存
    await makeCookieDb(accessDir, [
      { host_key: '.chatglm.cn', name: 'chatglm_token', value: FAKE_TOKEN },
    ])
    const onlyAccess = await login.readChatglmDesktopToken({
      paths: login.chatglmClientCookiePaths({ platform: 'win32', env: { APPDATA: accessDir, LOCALAPPDATA: accessDir } }),
    })
    assert.equal(onlyAccess.token, undefined)
    assert.match(onlyAccess.reason, /缺少 chatglm_refresh_token/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(encDir, { recursive: true, force: true })
    rmSync(accessDir, { recursive: true, force: true })
  }
})

await test('访客令牌不算登录：CDP 轮询与客户端 cookie 都跳过访客 refresh token', async () => {
  const login = await import('file:///D:/dsh-codearts/lib/glm-web-login.js')
  const cdpFor = cookies => ({ send: async method => { assert.equal(method, 'Storage.getCookies'); return { cookies } } })
  const guestCookie = { name: 'chatglm_refresh_token', domain: '.chatglm.cn', value: GUEST_TOKEN }
  const realCookie = { name: 'chatglm_refresh_token', domain: '.chatglm.cn', value: FAKE_TOKEN }
  // 刚打开登录页只有访客令牌：不能立刻回调并关掉浏览器（否则表现为「浏览器闪退」）
  assert.equal(await login.readCdpRefreshToken(cdpFor([guestCookie])), '')
  assert.equal(await login.readCdpRefreshToken(cdpFor([guestCookie, realCookie])), FAKE_TOKEN)

  const dir = mkdtempSync(join(tmpdir(), 'dsh-glmweb-guest-'))
  try {
    await makeCookieDb(dir, [
      { host_key: '.chatglm.cn', name: 'chatglm_refresh_token', value: GUEST_TOKEN },
    ])
    const hit = await login.readChatglmDesktopToken({
      paths: login.chatglmClientCookiePaths({ platform: 'win32', env: { APPDATA: dir, LOCALAPPDATA: dir } }),
    })
    assert.equal(hit.found, false)
    assert.equal(hit.token, undefined)
    assert.match(hit.reason, /访客/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('设备装了清言客户端时，「添加账号」直接导入登录态且不回显', async () => {
  const home = sandbox()
  const appData = mkdtempSync(join(tmpdir(), 'dsh-glmweb-appdata-case-'))
  const registered = []
  const handlers = new Map()
  const disposers = []
  const calls = []
  try {
    await makeCookieDb(appData, [
      { host_key: '.chatglm.cn', name: 'chatglm_refresh_token', value: FAKE_TOKEN },
    ])
    const app = await runApply(home, registered, handlers, disposers)
    app.__glmWebLoginForTests.disableBrowser()
    useFakeGlobalFetch(calls, {
      userInfo: {
        status: 0,
        result: {
          nickname: 'momo清言',
          phone: '138****5678',
          avatar: 'https://new-front.chatglm.cn/user_avatar/a.jpg',
          is_guest: false,
          member_info: { left_score: '1234.5', score_rule: '免费用户，登录赠送200积分/天' },
        },
      },
    })
    const handler = handlers.get('/api/codearts-checkin')
    await withAppData(appData, async () => {
      const add = await callRoute(handler, 'POST', '/accounts/add', { channel: 'glm-web' })
      assert.equal(add.status, 200)
      assert.equal(add.json.ok, true)
      assert.equal(add.json.mode, 'imported')
      assert.equal(add.json.source, 'chatglm-desktop')
      assert.equal(add.json.account?.name, 'momo清言')
      assert.equal(add.json.account?.phone, '138****5678')
      assert.equal(JSON.stringify(add.json).includes(FAKE_TOKEN), false)
      assert.equal(readFileSync(`${home}/storages/glm-web/token.txt`, 'utf8').trim(), FAKE_TOKEN)
      // 账号资料单独缓存在本机，设置页刷新后仍知道「当前登录的是哪个账号」。
      assert.match(readFileSync(`${home}/storages/glm-web/profile.json`, 'utf8'), /momo清言/)
      const state = await callRoute(handler, 'GET', '/glm-web')
      assert.equal(state.json.configured, true)
      assert.equal(state.json.account?.name, 'momo清言')
      assert.equal(JSON.stringify(state.json).includes(FAKE_TOKEN), false)

      // 账号卡片：状态里有真实昵称与资料，不再是笼统的「智谱清言」
      const status = await callRoute(handler, 'GET', '/status?refresh=1')
      const glmChannel = (status.json?.channels ?? []).find(row => row.id === 'glm-web')
      const row = glmChannel?.accounts?.[0]
      assert.equal(row?.nickname, 'momo清言')
      assert.equal(row?.profile?.phone, '138****5678')

      // 显式用浏览器登录：跳过静默导入，走浏览器路径（测试环境禁用了浏览器 → browser-url）
      await callRoute(handler, 'POST', '/glm-web/token', { token: '' })
      const forced = await callRoute(handler, 'POST', '/accounts/add', { channel: 'glm-web', mode: 'browser' })
      assert.equal(forced.json.mode, 'browser-url')
      assert.equal(forced.json.ok, true)
      assert.equal(existsSync(`${home}/storages/glm-web/token.txt`) ? readFileSync(`${home}/storages/glm-web/token.txt`, 'utf8').trim() : '', '')

      // 清掉 token 后设置页不再显示旧账号资料
      assert.equal(existsSync(`${home}/storages/glm-web/profile.json`), false)

      // 独立导入路由：清掉 token 后再导一次
      await callRoute(handler, 'POST', '/glm-web/token', { token: '' })
      const imported = await callRoute(handler, 'POST', '/glm-web/import')
      assert.equal(imported.json.ok, true)
      assert.equal(imported.json.configured, true)
      assert.equal(imported.json.account?.name, 'momo清言')
      assert.equal(JSON.stringify(imported.json).includes(FAKE_TOKEN), false)

      // 没有客户端 cookie（换个空 APPDATA）时，/import 给出可解释原因
      const emptyDir = mkdtempSync(join(tmpdir(), 'dsh-glmweb-appdata-empty-'))
      try {
        await withAppData(emptyDir, async () => {
          const miss = await callRoute(handler, 'POST', '/glm-web/import')
          assert.equal(miss.json.ok, false)
          assert.match(miss.json.message, /未在本机找到清言客户端登录态/)
        })
      } finally { rmSync(emptyDir, { recursive: true, force: true }) }
    })
  } finally {
    restoreGlobalFetch()
    for (const dispose of disposers.splice(0)) { try { dispose() } catch { /* 已释放 */ } }
    restoreHome()
    rmSync(home, { recursive: true, force: true })
    rmSync(appData, { recursive: true, force: true })
  }
})

// ── v0.9.21 增补：工具调用解析陷阱 + 微信扫码登录 ──────────────────────────

await test('工具调用解析：Windows 路径转义陷阱与模型自纠错混排', () => {
  const BS = String.fromCharCode(92)
  const mk = inner => inner.split('@B@').join(BS)
  // 1. 单反斜杠路径（\U 非法转义）
  const single = JSON.parse(parseFirst(mk('[call:edit_file]{"file_path":"C:@B@Users@B@test@B@hello.txt","content":"hi"}[/call]')).arguments)
  assert.equal(single.file_path, mk('C:@B@Users@B@test@B@hello.txt'), '单反斜杠路径必须还原成真实反斜杠')
  // 2. \t 合法转义陷阱：\tmp\test 不能被吃成 TAB+est
  const trap = JSON.parse(parseFirst(mk('[call:edit_file]{"file_path":"D:@B@tmp@B@test@B@out.txt","content":"x"}[/call]')).arguments)
  assert.equal(trap.file_path, mk('D:@B@tmp@B@test@B@out.txt'), '合法转义 \\t 在路径上下文里也不能吞字符')
  // 3. 模型自纠错混排：残缺尝试 + 完整重发 → 只产出一条参数完整的调用
  const mixed = mod.parseToolCalls(mk(
    '[call:edit_file]{"file_path":"C:@B@Users@B@test@B@hello.txt","content":"x"}[/[function_calls]\n'
    + '[call:edit_file]{"file_path":"C:@B@Users@B@test@B@hello.txt","content":"x"}[/call]'))
  assert.equal(mixed.length, 1, `自纠错混排应去重成 1 条，实际 ${mixed.length}`)
  assert.equal(JSON.parse(mixed[0].arguments).content, 'x')
  assert.notEqual(JSON.parse(mixed[0].arguments).file_path, undefined, '混排解析不得产出空参数')
  // 4. 已正确转义的 JSON 不被二次破坏（路径 \\ 保持一对、内容 \n 仍是真换行）
  const legit = JSON.parse(parseFirst(mk('[call:edit_file]{"file_path":"C:@B@@B@Users@B@@B@a.txt","content":"line@B@nline2"}[/call]')).arguments)
  assert.equal(legit.file_path, mk('C:@B@Users@B@a.txt'), '已转义的路径解析后就是单反斜杠真实路径')
  assert.equal(legit.content, 'line\nline2', '合法 \\n 转义应解析为真实换行')

  function parseFirst(raw) {
    const calls = mod.parseToolCalls(raw)
    assert.ok(Array.isArray(calls) && calls.length >= 1, `应解析出调用：${raw.slice(0, 60)}…`)
    return calls[0]
  }
})

await test('微信扫码登录：二维码生成、状态轮询映射与 code 换 token', async () => {
  const uuid = 'test-uuid-123'
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    const text = String(url)
    if (text.startsWith('https://open.weixin.qq.com/connect/qrconnect')) {
      return new Response(`<html><script src="...uuid=${uuid}&"></script></html>`, { status: 200 })
    }
    if (text.startsWith('https://open.weixin.qq.com/connect/qrcode/')) {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/jpeg' } })
    }
    if (text.startsWith('https://lp.open.weixin.qq.com/connect/l/qrconnect')) {
      return new Response("window.wx_errcode=408;window.wx_code='';", { status: 200 })
    }
    throw new Error(`未预期的请求：${text}`)
  }
  // 1. 生成：uuid 提取 + 二维码 data URL
  const session = await mod.startWechatQrLogin({ fetchImpl, state: 'glmqr-state-x' })
  assert.equal(session.uuid, uuid)
  assert.equal(session.state, 'glmqr-state-x')
  assert.match(session.qrDataUrl, /^data:image\/jpeg;base64,/)
  assert.ok(calls.some(row => row.url.includes('appid=wx7b19c27985d99d60')), '必须用清言的微信 appid')
  assert.ok(calls.some(row => row.url.includes(encodeURIComponent('https://chatglm.cn/WeChatLoginTransit'))), 'redirect_uri 指向清言中转页')
  // 2. 轮询：等待态
  const waiting = await mod.pollWechatQrLogin({ uuid, fetchImpl, timeoutMs: 1000 })
  assert.equal(waiting.status, 'waiting')
  // 3. 轮询：过期态
  const expiredFetch = async url => new Response("window.wx_errcode=402;window.wx_code='';", { status: 200 })
  assert.equal((await mod.pollWechatQrLogin({ uuid, fetchImpl: expiredFetch, timeoutMs: 1000 })).status, 'expired')
  // 4. 轮询：已扫码态
  const scannedFetch = async url => new Response("window.wx_errcode=404;window.wx_code='';", { status: 200 })
  assert.equal((await mod.pollWechatQrLogin({ uuid, fetchImpl: scannedFetch, timeoutMs: 1000 })).status, 'scanned')
  // 5. 轮询：确认 → code 换 token（校验 auth_code_login 请求体）
  const REFRESH = `fake-refresh.${'x'.repeat(50)}`
  const ACCESS = `fake-access.${'y'.repeat(50)}`
  const confirmFetch = async (url, init) => {
    calls.push({ url: String(url), init })
    const text = String(url)
    if (text.startsWith('https://lp.open.weixin.qq.com/')) {
      return new Response(`window.wx_errcode=405;window.wx_code='wxcode123';`, { status: 200 })
    }
    if (text.endsWith('/chatglm/user-api/user/auth_code_login')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      assert.equal(body.login_code, 'wxcode123', '必须把微信确认后的 code 作为 login_code 提交')
      return Response.json({ status: 0, result: { access_token: ACCESS, refresh_token: REFRESH } })
    }
    if (text.endsWith('/chatglm/user-api/user/info')) {
      return Response.json({ status: 0, result: { nickname: '微信扫码号', is_guest: false, member_info: { left_score: '100' } } })
    }
    throw new Error(`未预期的请求：${text}`)
  }
  const success = await mod.pollWechatQrLogin({ uuid, fetchImpl: confirmFetch, timeoutMs: 1000 })
  assert.equal(success.status, 'success')
  assert.equal(success.refreshToken, REFRESH)
  assert.equal(success.account?.name, '微信扫码号')
})

await test('微信扫码登录：访客凭据被拒绝、路由会话过期不炸', async () => {
  // 访客 refresh_token 不算登录态
  const guestFetch = async (url, init) => {
    const text = String(url)
    if (text.startsWith('https://lp.open.weixin.qq.com/')) {
      return new Response("window.wx_errcode=405;window.wx_code='wxguest';", { status: 200 })
    }
    if (text.endsWith('/chatglm/user-api/user/auth_code_login')) {
      return Response.json({ status: 0, result: { access_token: GUEST_TOKEN, refresh_token: GUEST_TOKEN } })
    }
    throw new Error(`未预期的请求：${text}`)
  }
  await assert.rejects(
    () => mod.pollWechatQrLogin({ uuid: 'u', fetchImpl: guestFetch, timeoutMs: 1000 }),
    /访客登录态|无效的登录态/,
  )
  // 路由：不存在的 sessionId → 过期提示（不炸、不触碰上游）
  if (typeof callRoute === 'function' && typeof getHandler === 'function') {
    const handler = getHandler()
    const miss = await callRoute(handler, 'GET', '/glm-web/wechat-qr/status?sessionId=nonexistent')
    assert.equal(miss.json.status, 'expired')
  }
})

await test('工具说明书预算：60k 字符下大工具集不再被截断', () => {
  const tools = Array.from({ length: 30 }, (_, i) => ({
    name: `tool_${i}`,
    description: '一个描述较长的工具，用于模拟 DSH 全套工具集的 schema 体量。'.repeat(6),
    parameters: { type: 'object', properties: { file_path: { type: 'string', description: '文件绝对路径' } }, required: ['file_path'] },
  }))
  const instructions = mod.renderToolInstructions(tools, { budgetChars: 60_000 })
  for (const tool of tools) {
    assert.ok(instructions.includes(`tool_${tools.indexOf(tool)}`) || instructions.includes(tool.name), `${tool.name} 不应被截断`)
  }
  const tiny = mod.renderToolInstructions(tools, { budgetChars: 3000 })
  assert.match(tiny, /因长度限制未展开/, '超预算时仍如实标注截断')
})

// 延迟 100ms 让 stdout 完整 flush，避免管道下丢输出。

await test('工作流误路由修复与残缺信封零泄漏（真实事故回归）', async () => {
  const bs = String.fromCharCode(92)
  // 截图同款：两个 [call:workflow] 连发，内部双引号未转义、路径单反斜杠、首段无 [/call] 直接接 [function_calls]
  const q1 = String.fromCharCode(39)
  const scriptPart = 'const ls = await tools.pwsh({ description: "搜索 codearts 相关文件", command: "Get-ChildItem -Path ' + q1 + 'D:'
    + bs + 'deepseek_harness' + bs + 'resources' + bs + 'app.asar' + bs + 'dsh' + q1 + ' -Recurse' + q1 + ' });' + '\nreturn ls;'
  const seg1 = '{"meta":{"name":"dsh-codearts-locate"},"script":"' + scriptPart + '[function_calls]\n'
  const seg2 = '{"meta":{"name":"dsh-codearts-locate"},"script":"' + scriptPart + '"}'
  const calls = mod.parseToolCalls('[function_calls]\n[call:workflow]' + seg1 + '[call:workflow]' + seg2 + '[/call]')
  assert.ok(Array.isArray(calls) && calls.length >= 1)
  const script = JSON.parse(calls[0].arguments).script
  assert.ok(script.includes('Get-ChildItem') && script.includes('deepseek_harness'))
  assert.ok(!script.includes('\t') && !script.includes('\r'), '路径不能被吃成制表符/回车')

  // 说明书：列表里有 workflow + pwsh 时不再给「用 tools.pwsh 包进 workflow」的错误指引
  const tools = [
    { name: 'pwsh', description: '执行命令', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
    { name: 'workflow', description: 'Run a JavaScript workflow script that orchestrates subagents', parameters: { type: 'object', properties: { script: { type: 'string' } }, required: ['script'] } },
  ]
  const guide = mod.renderToolInstructions(tools, { budgetChars: 60_000 })
  assert.ok(!guide.includes('你唯一能直接调用的工具是 workflow'))
  assert.ok(!guide.includes('await tools.<工具名>'))

  // 适配器：无法修复的工具信封绝不 emitText 到正文，自动纠错重试成功
  const spec = { id: 'glm-web/chat', assistantId: '65940acff94777010aa6b796', selectedModel: 'glm-5.3-flash', chatMode: '', reasoningEfforts: [{ effort: 'medium', upstream: 'thinking', display_name: '深度' }] }
  const runStream = async passes => {
    let idx = 0
    const adapter = new mod.GlmWebAdapter({
      client: { async *chat() { for (const e of passes[Math.min(idx++, passes.length - 1)]) yield e } },
      getRefreshToken: async () => FAKE_TOKEN,
      logger: quiet,
    })
    adapter.findSpec = async () => spec
    const out = []
    for await (const ev of adapter.stream({ model: 'glm-web/chat', messages: [{ role: 'user', content: '列目录' }], tools })) out.push(ev)
    return out
  }
  const okRun = await runStream([
    [{ kind: 'text', delta: '[function_calls]\n[call:pwsh]@@@@@@' }],
    [{ kind: 'text', delta: '[function_calls]\n[call:pwsh]{"command":"dir"}[/call]\n[/function_calls]' }],
  ])
  const text1 = okRun.filter(e => e.type === 'text-delta').map(e => e.text).join('')
  assert.ok(!text1.includes('[function_calls]') && !text1.includes('[call:'))
  assert.equal(okRun.filter(e => e.type === 'tool-call-delta').length, 1)

  // 重试仍失败：给干净中文兜底，不泄漏任何协议标记
  const badRun = await runStream([[{ kind: 'text', delta: '[function_calls]\n[call:pwsh]@@@@@@' }]])
  const text2 = badRun.filter(e => e.type === 'text-delta').map(e => e.text).join('')
  assert.ok(text2.length > 0 && !text2.includes('[function_calls]') && !text2.includes('[call:') && !text2.includes('@@@@'))

  // 裸 [call:...]（无 [function_calls] 外壳）也进工具模式，同批两条不互相截断
  const bareRun = await runStream([[{ kind: 'text', delta: '[call:pwsh]{"command":"ls"}[/call]\n[call:pwsh]{"command":"pwd"}[/call]' }]])
  assert.equal(bareRun.filter(e => e.type === 'tool-call-delta').length, 2)
  assert.equal(bareRun.filter(e => e.type === 'text-delta').map(e => e.text).join(''), '')
})

await test('Agent / 任务模式：端点路由、请求体字段、增量与快照归并、积分消耗解析', async () => {
  const seen = []
  const makeFetch = frames => async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) })
    return sseResponse(frames)
  }
  // engine_agent：增量片段 + finish 快照 + tool_calls 片段 + right_left
  const engineFrames = [
    { conversation_id: 'conv-eng', status: 'init', meta_data: { if_increase_push: false }, parts: [{ logic_id: 'ws1', model: 'workspace', meta_data: { engine: { node: 'up_workspace' } }, status: 'init', content: [] }] },
    { conversation_id: 'conv-eng', status: 'init', meta_data: { if_increase_push: true }, parts: [{ logic_id: 'a1', model: 'moe_52', meta_data: { engine: { node: 'agent' } }, status: 'init', content: [{ type: 'tool_calls', tool_calls: { id: 'tc1', name: 'Bash' } }] }] },
    { conversation_id: 'conv-eng', status: 'init', meta_data: { if_increase_push: true }, parts: [{ logic_id: 'a1', model: 'moe_52', meta_data: { engine: { node: 'agent' } }, status: 'init', content: [{ type: 'tool_calls', tool_calls: { id: 'tc1', name: 'Bash', arguments: '{"command":"ec' } }] }] },
    { conversation_id: 'conv-eng', status: 'init', meta_data: { if_increase_push: true }, parts: [{ logic_id: 'a1', model: 'moe_52', meta_data: { engine: { node: 'agent' } }, status: 'init', content: [{ type: 'tool_calls', tool_calls: { id: 'tc1', arguments: 'ho hi"}' } }] }] },
    { conversation_id: 'conv-eng', status: 'init', meta_data: { if_increase_push: false }, parts: [{ logic_id: 'a1', model: 'moe_52', status: 'finish', content: [{ type: 'tool_calls', tool_calls: { id: 'tc1', name: 'Bash', arguments: '{"command":"echo hi"}' } }] }] },
    { conversation_id: 'conv-eng', status: 'init', meta_data: { if_increase_push: true }, parts: [{ logic_id: 't2', model: 'moe_52', status: 'init', content: [{ type: 'think', think: '先' }] }] },
    { conversation_id: 'conv-eng', status: 'init', meta_data: { if_increase_push: true }, parts: [{ logic_id: 't2', model: 'moe_52', status: 'init', content: [{ type: 'think', think: '思考' }] }] },
    { conversation_id: 'conv-eng', status: 'init', meta_data: { if_increase_push: true }, parts: [{ logic_id: 'x1', model: 'moe_52', status: 'init', content: [{ type: 'text', text: '完成' }] }] },
    { conversation_id: 'conv-eng', status: 'init', meta_data: { if_increase_push: true }, parts: [{ logic_id: 'x1', model: 'moe_52', status: 'init', content: [{ type: 'text', text: '结果' }] }] },
    { conversation_id: 'conv-eng', status: 'finish', meta_data: { if_increase_push: false, right_left: { engine_agent: 2 } }, parts: [{ logic_id: 'x1', model: 'moe_52', status: 'finish', content: [{ type: 'text', text: '完成结果' }] }] },
  ]
  let doneInfo
  let outText = ''
  let outReasoning = ''
  for await (const ev of mod.streamAgentChat({
    accessToken: FAKE_TOKEN, chatMode: 'engine_agent', selectedModel: 'glm-5.3-flash', reasoningEffort: 'thinking',
    prompt: '跑命令', deviceId: 'dev-1', fetchImpl: makeFetch(engineFrames),
  })) {
    if (ev.kind === 'text') outText += ev.delta
    if (ev.kind === 'reasoning') outReasoning += ev.delta
    if (ev.kind === 'done') doneInfo = ev
  }
  assert.ok(seen[0].url.endsWith('/chatglm/mainchat-api/engine/stream'))
  assert.equal(seen[0].body.device_id, 'dev-1')
  assert.equal(seen[0].body.work_permission, 'default')
  assert.equal(seen[0].body.meta_data.chat_mode, 'engine_agent')
  assert.equal(outText, '完成结果', '文本不应因结束快照重复拼接')
  assert.equal(outReasoning, '先思考', 'think 增量累加')
  assert.equal(doneInfo.creditUsed, 2)
  assert.equal(doneInfo.toolCalls.length, 1)
  assert.equal(doneInfo.toolCalls[0].name, 'Bash')
  assert.equal(doneInfo.toolCalls[0].arguments, '{"command":"echo hi"}')
  assert.equal(doneInfo.conversationId, 'conv-eng')

  // chat_agent 走轻量任务端点
  const taskFrames = [{ conversation_id: 'c2', status: 'finish', meta_data: { if_increase_push: false }, parts: [{ logic_id: 'k', status: 'finish', content: [{ type: 'text', text: 'ok' }] }] }]
  await collect(mod.streamAgentChat({ accessToken: FAKE_TOKEN, chatMode: 'chat_agent', prompt: 'hi', fetchImpl: makeFetch(taskFrames) }))
  assert.ok(seen[1].url.endsWith('/chatglm/agent-api/chat/stream'))
  assert.equal(seen[1].body.meta_data.chat_mode, 'chat_agent')
  assert.equal(seen[1].body.device_id, undefined, 'chat_agent 不带 device_id')
})

await test('清言免费聊天与 Agent 均从 DSH 消息恢复跨轮上下文', async () => {
  const calls = []
  const adapter = new mod.GlmWebAdapter({
    client: {
      async *chat(opts) {
        calls.push({ mode: 'chat', ...opts })
        yield { kind: 'text', delta: '蓝鲸-742' }
        yield { kind: 'done', conversationId: 'free-new', finished: true }
      },
      async *agentChat(opts) {
        calls.push({ mode: 'agent', ...opts })
        yield { kind: 'text', delta: '蓝鲸-742' }
        yield { kind: 'done', conversationId: 'agent-new', finished: true }
      },
    },
    getRefreshToken: async () => FAKE_TOKEN,
    logger: quiet,
  })
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '我的暗号是蓝鲸-742，请记住。' }] },
    { role: 'assistant', content: [{ type: 'text', text: '记住了。' }] },
    { role: 'user', content: [{ type: 'text', text: '我的暗号是什么？' }] },
  ]
  for (const [model, mode] of [['glm-web/chat', 'chat'], ['glm-web/agent', 'agent']]) {
    await collect(adapter.stream({ model, messages, sessionId: 'same-dsh-session' }))
    const call = calls.find(row => row.mode === mode)
    assert.ok(call.prompt.includes('蓝鲸-742') && call.prompt.includes('记住了。'))
    assert.ok(call.prompt.indexOf('蓝鲸-742') < call.prompt.lastIndexOf('我的暗号是什么？'))
    assert.equal(call.conversationId, undefined, '历史由 DSH 重发，不绑定临时网页 conversation_id')
  }
  assert.equal(calls.length, 2)
})

await test('适配器 Agent 分支：走 agentChat 不触碰本机工具，输出文本与积分提示', async () => {
  const calls = []
  const adapter = new mod.GlmWebAdapter({
    client: {
      async *chat() { throw new Error('不应调用免费网页 chat') },
      async *agentChat(opts) {
        calls.push(opts)
        yield { kind: 'reasoning', delta: '想' }
        yield { kind: 'text', delta: '云端已完成' }
        yield { kind: 'done', conversationId: 'c', finished: true, creditUsed: 2 }
      },
    },
    getRefreshToken: async () => FAKE_TOKEN,
    logger: quiet,
  })
  adapter.findSpec = async () => mod.GLM_WEB_MODELS.find(m => m.id === 'glm-web/agent')
  const events = await collect(adapter.stream({
    model: 'glm-web/agent',
    system: '你是助手',
    sessionId: 'dsh-session-1',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '记住暗号：蓝鲸-742' }] },
      { role: 'assistant', content: [{ type: 'text', text: '已记住暗号。' }] },
      { role: 'user', content: [{ type: 'text', text: '暗号是什么？' }] },
    ],
    tools: [{ name: 'pwsh', description: '本机命令' }],
  }))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].chatMode, 'engine_agent')
  assert.match(calls[0].prompt, /蓝鲸-742/, '上一轮用户内容必须随本轮请求发送')
  assert.match(calls[0].prompt, /已记住暗号。/, '上一轮助手回答也必须保留')
  assert.match(calls[0].prompt, /暗号是什么？/, '本轮提问必须放在完整历史末尾')
  assert.ok(calls[0].prompt.indexOf('蓝鲸-742') < calls[0].prompt.indexOf('暗号是什么？'))
  assert.equal(events.some(e => e.type === 'tool-call-delta'), false, '云端工具不应发给本机执行')
  const text = events.filter(e => e.type === 'text-delta').map(e => e.text).join('')
  assert.ok(text.includes('云端已完成') && text.includes('2'))
  assert.ok(events.some(e => e.type === 'reasoning-delta' && e.text === '想'))
  assert.equal(events.at(-1).reason.kind, 'stop')
})

await test('工具历史压缩与工具名白名单、轮次上限提示', () => {
  const longResult = 'X'.repeat(10_000)
  const messages = []
  for (let i = 0; i < 10; i += 1) {
    messages.push({ role: 'tool', toolCallId: `c${i}`, content: [{ type: 'text', text: longResult }] })
  }
  const transcript = mod.renderTranscript(messages, { toolResultLimit: 1_000, keepRecentTools: 2 })
  assert.ok(transcript.includes('较早的工具结果已压缩省略'), '较早的工具结果应被压缩')
  assert.ok(transcript.length < 30_000, `压缩后长度 ${transcript.length} 应远小于原始 ${messages.length * longResult.length}`)

  const guide = mod.renderToolInstructions([{ name: 'web_search', description: '搜索', parameters: { type: 'object', properties: { query: { type: 'string' } } } }])
  assert.ok(guide.includes('可调用工具名白名单') && guide.includes('web_search'))
})

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
setTimeout(() => process.exit(failures === 0 ? 0 : 1), 100)