/**
 * WorkBuddy 模型渠道的「直连」传输（手机 DSH Go 用，不依赖 Windows 桌面端）。
 *
 * ## 为什么会有这个文件
 *
 * 原实现 `workbuddy-llm.js` 只走 wbipc 命名管道 + 桌面端 `wb.request/http.fetch`。
 * 手机上没有 WorkBuddy 桌面端、没有命名管道，那条路彻底不可用。逆向 WorkBuddy
 * 客户端（app.asar）后确认：`/v2/chat/completions` 的「渠道校验（11128 request
 * illegal）」校验的是**一组可在任意 Node 环境复现的静态网关头 + 随机 UUID**，
 * 而不是绑定 Windows 的设备硬件标识。凭据里的 access_token / user_id /
 * enterprise_id / domain 足以构造出全部身份头。因此手机上可以直接用 fetch
 * 调通，不需要桌面端代理。
 *
 * 证据（WorkBuddy 客户端 app.asar，混淆后片段）：
 * - `applyGatewayHeaders`：x-requested-with / X-Agent-Intent=craft /
 *   X-Agent-Purpose=conversation / x-codebuddy-request=1 / X-IDE-Type/Name /
 *   X-IDE-Version / X-Private-Data / X-Conversation-* / X-Request-ID / traceparent …
 * - `buildVlmGatewayHeaders`：X-User-Id / X-Enterprise-Id / X-Tenant-Id /
 *   X-Domain / X-Product / User-Agent …
 * - `resolveBackendAuthFromHost`（wbipc 注入头）：authorization: Bearer <token> +
 *   x-user-id + x-enterprise-id + x-tenant-id。
 *
 * 实测（2026-11-16）：补齐这些头后，对话接口的 11128「request illegal」消失，
 * 说明通道校验通过；继续报的错是请求格式（首条须为 system）与账号风控，均与
 * 平台无关——手机和桌面直连会遇到同样的服务端策略，可用性和官方客户端一致。
 *
 * ## 设计
 *
 * 与 `WbipcClient` 暴露相同的接口（connect / recover / chat / getModels /
 * getAccount / isConnected / disconnect），让 `WorkBuddyAdapter` 与 runtime 无需
 * 区分传输方式。唯一的额外构造参数是 `resolveCredential`：一个 async 函数，
 * 返回当前要用的 WorkBuddy 凭据对象（走宿主 ctx.credentials，跨平台）。
 *
 * ⚠️ 凭据只用于构造请求头，绝不写日志、绝不回传给浏览器。
 *
 * ## v0.9.7 对齐参考实现（dsh-get-it-for-free，2026-11-28 结论）
 * 上游会按「像不像官方客户端」给请求加权：会话级稳定的 X-Conversation-ID +
 * 轮级/每请求 ID 三层，以及共享同一 traceId 的 traceparent/B3/X-Trace-ID。
 * 缺这些头时直连更容易被视为异常活动而触发 11140 账号受限。
 * 注意边界：这些头**救不回已经被上游撤销/限制的会话**，只降低健康账号被误判的概率。
 */

import { randomUUID, randomBytes } from 'node:crypto'
import { fetchModelRows, mapModelRow } from './model-catalog.js'

const DEFAULT_TIMEOUT_MS = 30_000
const CHAT_TIMEOUT_MS = 300_000

function str(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 会话 ID 缓存：同一凭据 30 分钟空闲内复用一个 X-Conversation-ID。
 * 每次请求都换新会话 ID 是「不像官方客户端」的明显特征（参考项目 11-28 实测）。
 * 只留 token 尾部作内存键，不写盘、不进日志。
 */
const CONVERSATION_IDLE_MS = 30 * 60 * 1000
const conversations = new Map()

function conversationIdFor(credential) {
  const token = str(credential?.access_token)
  const key = token === '' ? 'anonymous' : token.slice(-24)
  const now = Date.now()
  let row = conversations.get(key)
  if (row === undefined || now - row.at >= CONVERSATION_IDLE_MS) {
    row = { id: randomUUID(), at: now }
    conversations.set(key, row)
  } else {
    row.at = now
  }
  if (conversations.size > 64) {
    for (const [storedKey, value] of conversations) {
      if (now - value.at >= CONVERSATION_IDLE_MS) conversations.delete(storedKey)
    }
  }
  return row.id
}

/** 每次请求一套 trace：三个头共享同一个 traceId（官方客户端形状）。 */
function traceHeaders() {
  const traceId = randomBytes(16).toString('hex')
  const spanId = randomBytes(8).toString('hex')
  return {
    traceparent: `00-${traceId}-${spanId}-01`,
    b3: `${traceId}-${spanId}-1`,
    'X-Trace-ID': traceId,
  }
}

/**
 * 构造 WorkBuddy 网关请求头。
 *
 * 三组来源合并：
 *  1. 凭据身份头（Bearer / user / enterprise / domain）——来自凭据本身；
 *  2. 产品头（X-IDE-* / X-Product / UA）——静态值，随客户端版本；
 *  3. 会话头（X-Conversation-* / X-Request-ID / x-codebuddy-request=1 等）——
 *     每次请求现生成，正是这组让「渠道校验」放行。
 */
export function gatewayHeaders(credential, { endpoint } = {}) {
  const domain = str(credential.domain) || (endpoint ? new URL(endpoint).host : 'www.workbuddy.ai')
  const version = str(credential.clientVersion) || '5.5.2'
  // 国际站与国内站的 UA 中段不同（WorkBuddy AI / WorkBuddy），跟错域名也是异常特征。
  const productName = /\.(?:ai|com)(?::|$)/i.test(domain) ? 'WorkBuddy AI' : 'WorkBuddy'
  // 国内版（CodeBuddy，`.cn`）走的是同一套网关，但产品身份必须是 CodeBuddy：
  // 拿 WorkBuddy 的身份头打国内站会被当成异常客户端（11128 / 11140）。
  const isCodeBuddy = domain.toLowerCase().includes('codebuddy')
  const ideName = isCodeBuddy ? 'CodeBuddy' : 'WorkBuddy'
  const headers = {
    Authorization: `Bearer ${str(credential.access_token)}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'x-requested-with': 'XMLHttpRequest',
    // 会话级稳定 / 轮级与每请求全新：三层 ID 生命周期不能混用
    'X-Conversation-ID': conversationIdFor(credential),
    'X-Conversation-Request-ID': randomUUID(),
    'X-Conversation-Message-ID': randomUUID(),
    'X-Request-ID': randomUUID(),
    // 对话路径按参考项目 send() 用产品名；CLI 只用于凭据刷新那组接口
    'X-IDE-Type': ideName,
    'X-IDE-Name': ideName,
    'X-IDE-Version': version,
    'X-Agent-Intent': 'craft',
    'X-Agent-Purpose': 'conversation',
    'X-Agent-Type': 'main',
    'x-codebuddy-request': '1',
    'X-Private-Data': 'true',
    'X-Product': 'SaaS',
    'X-Domain': domain,
    'User-Agent': isCodeBuddy
      ? `CodeBuddyIDE/1.106.1`
      : `WorkBuddy/${version} ${productName}/${version} CLI/${version}`,
    ...traceHeaders(),
  }
  const userId = str(credential.user_id)
  if (userId !== '') headers['X-User-Id'] = userId
  const enterpriseId = str(credential.enterprise_id)
  if (enterpriseId !== '') {
    headers['X-Enterprise-Id'] = enterpriseId
    headers['X-Tenant-Id'] = enterpriseId
  }
  return headers
}

/** fetch 响应 → 与 WbipcClient.httpFetch 相同的形状。 */
async function toResult(response, timeoutMs) {
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON（如 SSE / HTML）保留原文 */ }
  const headers = {}
  response.headers.forEach((value, key) => {
    // 只保留白名单头，与 wbipc 的 jz 集合一致
    if (['content-type', 'content-length', 'etag', 'last-modified', 'retry-after', 'location', 'x-request-id'].includes(key.toLowerCase())) {
      headers[key.toLowerCase()] = value
    }
  })
  return { status: response.status, headers, body: text, json }
}

export class DirectClient {
  /**
   * @param {object} options
   * @param {() => Promise<object|undefined>} options.resolveCredential 取当前凭据
   * @param {string} [options.endpoint] 固定网关域名；不传则跟随凭据 domain
   * @param {object} [options.logger]
   */
  constructor({ resolveCredential, endpoint, logger = console } = {}) {
    this.resolveCredential = resolveCredential
    this.endpoint = endpoint
    this.logger = logger
    this.connected = false
    /**
     * v0.9.9 账号池：一次会话可绑定固定凭据（pickAccount 选出的账号），
     * 没绑定就走原路径 resolveCredential()——旧调用方行为完全不变。
     */
    this.pinnedCredential = null
  }

  /** 绑定本次会话/请求使用的凭据（传 null 解绑，回落到 resolveCredential）。 */
  useCredential(credential) {
    this.pinnedCredential = credential ?? null
  }

  async currentCredential() {
    if (this.pinnedCredential !== null) return this.pinnedCredential
    return this.resolveCredential()
  }

  async connect() {
    // 直连没有握手：能取到凭据即视为就绪
    const credential = await this.currentCredential()
    if (!credential || str(credential.access_token) === '') {
      throw Object.assign(new Error('WorkBuddy 未登录：请先在本设备添加 WorkBuddy 账号'), { code: 'MISSING_CREDENTIAL' })
    }
    this.connected = true
    return true
  }

  async recover() {
    this.connected = false
    return this.connect()
  }

  isConnected() { return this.connected }

  disconnect() { this.connected = false }

  get baseUrl() {
    return this.endpoint ?? 'https://www.workbuddy.ai'
  }

  async httpFetch(method, path, { headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const credential = await this.currentCredential()
    if (!credential || str(credential.access_token) === '') {
      throw Object.assign(new Error('WorkBuddy 未登录：请先在本设备添加 WorkBuddy 账号'), { code: 'MISSING_CREDENTIAL' })
    }
    const domain = str(credential.domain) || (this.endpoint ? new URL(this.endpoint).host : 'www.workbuddy.ai')
    const base = this.endpoint ?? `https://${domain}`
    const url = `${base.replace(/\/+$/, '')}${path}`
    const allHeaders = { ...gatewayHeaders(credential, { endpoint: base }), ...headers }
    // 流式接口要 text/event-stream，网关头默认是 application/json
    if (String(headers.accept ?? '').includes('text/event-stream')) allHeaders.Accept = 'text/event-stream'
    const response = await fetch(url, {
      method,
      headers: allHeaders,
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    })
    this.connected = true
    return toResult(response, timeoutMs)
  }

  async getAccount() {
    const r = await this.httpFetch('GET', '/v2/plugin/login/account')
    return r.json?.data ?? null
  }

  async getModels() {
    const rows = await fetchModelRows((method, path, options) => this.httpFetch(method, path, options))
    return rows.map(mapModelRow)
  }

  async chat(body) {
    return this.httpFetch('POST', '/v2/chat/completions', {
      headers: { accept: 'text/event-stream', 'content-type': 'application/json' },
      body: { ...body, stream: true },
      timeoutMs: CHAT_TIMEOUT_MS,
    })
  }
}
