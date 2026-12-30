/**
 * 智谱清言（chatglm.cn）网页版模型渠道 —— 编入 @local/dsh-codearts。
 *
 * 让本插件多一个可直接调用的 provider `glm-web`：用清言网页版登录态消耗
 * 网页版积分跑 DSH 的 agent（含工具调用），不消耗开放平台 API 额度。
 *
 * 协议事实（端点、签名算法、请求体字段、SSE 帧结构、模型目录、签到积分）来自公开社区实现：
 *   - xiaoY233/GLM-Free-API、uicaster/GLM-WebApi、xiaoY233/Chat2API
 *   - Lequait/dsh-glm-web（MIT，本文件适配器集成参考）
 *   - pyichiban/chatglm2api（PROTOCOL.md：available_models / selected_model / reasoning_effort）
 *   - hnscdg/mst-tira-checkin-usage（签到与积分流水：daily_login_score / score_record / user-info）
 *   - L0NE-6/ChatGLM-Daily（签到幂等 status=10001 与响应解析）
 * 并按 @local/dsh-codearts 的适配器契约与凭据体系做了整合（同步 imageRequestPricing、
 * 复用 FALLBACK_IMAGE_PRICING、凭据服务优先、签到面板接入、诊断路由自检）。
 *
 * MIT License (Lequait/dsh-glm-web):
 * Permission is hereby granted, free of charge, to any person obtaining a copy of
 * this software and associated documentation files (the "Software"), to deal in
 * the Software without restriction, including without limitation the rights to
 * use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 * of the Software, and to permit persons to whom the Software is furnished to do
 * so, subject to the following conditions: The above copyright notice and this
 * permission notice shall be included in all copies or substantial portions of
 * the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.
 *
 * ⚠️ 免责声明：非官方客户端，通过网页端私有接口通信，与智谱官方无关、未经其许可
 * 或认可。使用者需自行承担账号被风控、限流或封禁的风险，并自行确认符合服务方条款。
 * 仅供个人学习研究，禁止商用、禁止对外提供服务、禁止批量或自动化滥用。
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { dshHome } from './credentials.js'
import { FALLBACK_IMAGE_PRICING } from './image-pricing.js'

export const GLM_WEB_PROVIDER = 'glm-web'
export const ORIGIN = 'https://chatglm.cn'
/** 智谱网页端公开签名密钥（前端 main.<hash>.js 中可见，变更时需同步）。 */
const SIGN_SECRET = '8a1317a7468aa3ad86e997d08f3f31cb'
/** 默认智能体 id：清言「AllTools」。 */
export const DEFAULT_ASSISTANT_ID = '65940acff94777010aa6b796'
/** 凭据 ref 名：与上游 dsh-glm-web 保持一致，便于复用已配置的登录态。 */
export const DEFAULT_CREDENTIAL_REF = 'GLM_WEB_REFRESH_TOKEN'
/** access_token 名义有效期 2 小时，提前 5 分钟重刷。 */
const TOKEN_TTL_MS = 2 * 60 * 60 * 1000
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000
const FETCH_TIMEOUT_MS = 45_000
/** 线上模型目录缓存时长：模型切换不频繁，10 分钟足够，避免每次进设置页都打上游。 */
const CATALOG_TTL_MS = 10 * 60_000

export const PATHS = Object.freeze({
  refresh: '/chatglm/user-api/user/refresh',
  userInfo: '/chatglm/user-api/user/info',
  models: '/chatglm/agent-api/operation/detail?tag=available_models',
  scoreRecord: '/chatglm/member-api/member/score_record',
  scoreActivityOpen: '/chatglm/member-api/member/score_activity_open',
  dailyLoginScore: '/chatglm/member-api/member/daily_login_score',
  stream: '/chatglm/backend-api/assistant/stream',
  // 任务模式（chat_agent）：网页端「任务」入口，消耗积分。
  taskStream: '/chatglm/agent-api/chat/stream',
  // Agent 模式（engine_agent）：网页端「Agent」入口，进云端 workspace，消耗积分（实测 2 分/轮）。
  agentStream: '/chatglm/mainchat-api/engine/stream',
  conversationDelete: '/chatglm/backend-api/assistant/conversation/delete',
})

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
]

const FAKE_HEADERS = {
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6',
  'App-Name': 'chatglm',
  'Cache-Control': 'no-cache',
  'Content-Type': 'application/json',
  Origin: ORIGIN,
  Pragma: 'no-cache',
  'Sec-Ch-Ua': '"Microsoft Edge";v="143", "Chromium";v="143", "Not A(Brand";v="24"',
  'Sec-Ch-Ua-Mobile': '?0',
  'Sec-Ch-Ua-Platform': '"Windows"',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-origin',
  'X-App-Fr': 'browser_extension',
  'X-App-Platform': 'pc',
  'X-App-Version': '0.0.1',
  'X-Device-Brand': '',
  'X-Device-Model': '',
  'X-Lang': 'zh',
  'X-Exp-Groups':
    'na_android_config:exp:NA,na_4o_config:exp:4o_A,tts_config:exp:tts_config_a,na_glm4plus_config:exp:open,mainchat_server_app:exp:A,mobile_history_daycheck:exp:a,desktop_toolbar:exp:A,chat_drawing_server:exp:A,drawing_server_cogview:exp:cogview4,app_welcome_v2:exp:A,chat_drawing_streamv2:exp:A,mainchat_rm_fc:exp:add,mainchat_dr:exp:open,chat_auto_entrance:exp:A,drawing_server_hi_dream:control:A,homepage_square:exp:close,assistant_recommend_prompt:exp:3,app_home_regular_user:exp:A,memory_common:exp:enable,mainchat_moe:exp:300,assistant_greet_user:exp:greet_user,app_welcome_personalize:exp:A,assistant_model_exp_group:exp:glm4.5,ai_wallet:exp:ai_wallet_enable',
}

export class GlmWebError extends Error {
  constructor(message, code = 'GLMWEB_ERROR') {
    super(message)
    this.name = 'GlmWebError'
    this.code = code
  }
}

function md5(value) {
  return createHash('md5').update(value).digest('hex')
}

function uuid() {
  return randomUUID().replace(/-/g, '')
}

/** undici/fetch 要求头值必须是 Latin-1；提前自检并点名坏头，避免难查的 ByteString 报错。 */
function assertHeaderSafe(headers) {
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value === undefined || value === null) continue
    const text = String(value)
    for (let i = 0; i < text.length; i += 1) {
      const code = text.codePointAt(i)
      if (code !== undefined && code > 0xff) {
        throw new GlmWebError(
          `请求头 "${name}" 的值含非 Latin-1 字符（第 ${i} 位 U+${code.toString(16).toUpperCase()}）`,
          'HEADER_ENCODING',
        )
      }
    }
  }
  return headers
}

function fakeHeaders() {
  return {
    ...FAKE_HEADERS,
    'User-Agent': USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)],
  }
}

/** 前端时间戳做过一次校验位改写，必须照做才能通过服务端验签。 */
export function generateSign(now = Date.now()) {
  const raw = String(now)
  const len = raw.length
  const digits = raw.split('').map(ch => Number(ch))
  const checksum = (digits.reduce((acc, n) => acc + n, 0) - digits[len - 2]) % 10
  const timestamp = raw.substring(0, len - 2) + checksum + raw.substring(len - 1, len)
  const nonce = uuid()
  return { timestamp, nonce, sign: md5(`${timestamp}-${nonce}-${SIGN_SECRET}`) }
}

/** 解析 JWT 载荷，只取 device_id 等声明，不校验签名（凭据来自本机）。 */
export function decodeJwtClaims(token) {
  const parts = String(token ?? '').trim().replace(/^Bearer\s+/i, '').split('.')
  if (parts.length < 2) return {}
  try {
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const parsed = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 设备号：上游要求 X-Device-Id 与 JWT 里的 device_id 一致（签到接口尤其敏感）。
 * 拿不到时随机一个兜底，多数业务接口只校验「有没有」。
 */
export function deviceIdOf(token) {
  const claims = decodeJwtClaims(token)
  const claimed = claims.device_id ?? claims.deid
  if (typeof claimed === 'string' && claimed.trim() !== '') return claimed.trim()
  return uuid()
}

function signHeaders(deviceId) {
  const { timestamp, nonce, sign } = generateSign()
  return {
    'X-Device-Id': deviceId ?? uuid(),
    'X-Request-Id': uuid(),
    'X-Nonce': nonce,
    'X-Sign': sign,
    'X-Timestamp': timestamp,
  }
}

/** 与插件签到一致的 UTC+8 自然日，用于匹配清言积分流水。 */
export function utc8Day(ms = Date.now()) {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
}

/** 用 refresh_token 换 access_token。 */
export async function fetchAccessToken(refreshToken, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${ORIGIN}/chatglm/user-api/user/refresh`, {
    method: 'POST',
    headers: assertHeaderSafe({ ...fakeHeaders(), Authorization: `Bearer ${refreshToken}`, ...signHeaders(deviceIdOf(refreshToken)) }),
    body: '{}',
    signal,
  })
  let payload
  try {
    payload = await res.json()
  } catch {
    throw new GlmWebError(`刷新登录态失败：响应不是 JSON（HTTP ${res.status}）`, 'TRANSPORT')
  }
  const code = Number(payload?.code ?? payload?.status ?? 0)
  if (code !== 0 || !payload?.result?.access_token) {
    const message = String(payload?.message ?? payload?.msg ?? '')
    const expired = res.status === 401 || res.status === 403
      || code === 401 || code === 403 || code === 1001 || code === 40102
      || /(unauthorized|登录|授权|失效|过期)/i.test(message)
    throw new GlmWebError(
      expired
        ? `清言登录态已失效（code=${code} ${message}）：请重新登录 chatglm.cn 并更新 ~/.dsh/storages/glm-web/token.txt`
        : `刷新登录态失败（HTTP ${res.status} code=${code} ${message}）`,
      expired ? 'AUTH' : 'TRANSPORT',
    )
  }
  return {
    accessToken: payload.result.access_token,
    refreshToken: payload.result.refresh_token ?? refreshToken,
    expiresAt: Date.now() + TOKEN_TTL_MS,
  }
}

async function* ssePayloads(body, signal) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      if (signal?.aborted === true) throw new GlmWebError('清言请求已取消', 'ABORTED')
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const payload = trimmed.slice(5).trim()
        if (payload.length === 0 || payload === '[DONE]') continue
        yield payload
      }
    }
  } finally {
    try { reader.releaseLock() } catch { /* 已 cancel */ }
  }
}

function renderPart(part) {
  let text = ''
  let reasoning = ''
  if (!Array.isArray(part.content)) return { text, reasoning }
  for (const item of part.content) {
    if (!item) continue
    if (item.type === 'text' && typeof item.text === 'string') text += item.text
    else if (item.type === 'code' && typeof item.code === 'string') text += item.code
    else if (item.type === 'think') reasoning += String(item.think ?? item.content ?? '')
  }
  return { text, reasoning }
}

/**
 * 清言 SSE 的文本是**增量流**：`meta_data.if_increase_push=true` 时 content 是这一帧
 * 新增的片段，只有结束时（`if_increase_push=false` 或 part.status=finish）才是完整快照。
 * 同一段由 logic_id 区分，多段按出现顺序拼起来。
 *
 * 旧实现把每帧都当全量快照做归并，收尾帧把整段内容又拼了一次，导致回复重复
 * （实测「现在是 10:30。现在是 10:30。」）。
 */
function createPartAccumulator(options = {}) {
  const order = []
  const texts = new Map()
  const thoughts = new Map()
  const emittedText = new Map()
  const emittedThought = new Map()
  const promptEcho = String(options.prompt ?? '').trim()
  const dropEcho = value => {
    if (promptEcho.length === 0) return value
    const trimmed = value.replace(/^\s+/, '')
    if (trimmed.startsWith(promptEcho)) {
      const next = trimmed.slice(promptEcho.length)
      // 只剥「提问本身 + 边界」的回显，避免把正文开头恰好像提问的内容吃掉。
      if (next.length === 0 || /^\s/.test(next)) return next.replace(/^\s+/, '')
      return value
    }
    // 增量流里回显可能先到半截：仅当片段已经足够长且与提问前缀一致时暂不输出。
    if (promptEcho.startsWith(trimmed) && trimmed.length >= 24) return ''
    return value
  }
  return {
    push(frame) {
      const frameMeta = frame?.meta_data ?? {}
      const frameFull = frameMeta.full === true
      const topPush = frameMeta.if_increase_push
      const parts = Array.isArray(frame?.parts) ? frame.parts : []
      const textDeltas = []
      const reasoningDeltas = []
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index]
        if (!part) continue
        const key = String(part.logic_id ?? part.id ?? `#${index}`)
        if (!texts.has(key)) {
          order.push(key)
          texts.set(key, '')
          thoughts.set(key, '')
        }
        const rendered = renderPart(part)
        const partMeta = part.meta_data ?? {}
        let append
        if (typeof partMeta.if_increase_push === 'boolean') append = partMeta.if_increase_push
        else if (typeof topPush === 'boolean') append = topPush
        else if (frameFull || partMeta.full === true) append = false
        else append = part.status !== 'finish'
        if (append) {
          texts.set(key, (texts.get(key) ?? '') + rendered.text)
          thoughts.set(key, (thoughts.get(key) ?? '') + rendered.reasoning)
        } else {
          texts.set(key, rendered.text)
          thoughts.set(key, rendered.reasoning)
        }
        // 按 logic_id 独立算增量：多个 part 同时增长时，整段快照不再是严格前缀，
        // 整段 diff 会把「变化后的完整文本」当增量重吐一遍（多段并发时必然重复）。
        const nextText = dropEcho(texts.get(key) ?? '')
        const prevEmittedText = emittedText.get(key) ?? ''
        if (nextText !== prevEmittedText) {
          const delta = diffDelta(prevEmittedText, nextText)
          emittedText.set(key, nextText)
          if (delta.length > 0) textDeltas.push({ kind: 'text', delta })
        }
        const nextThought = thoughts.get(key) ?? ''
        const prevEmittedThought = emittedThought.get(key) ?? ''
        if (nextThought !== prevEmittedThought) {
          const delta = diffDelta(prevEmittedThought, nextThought)
          emittedThought.set(key, nextThought)
          if (delta.length > 0) reasoningDeltas.push({ kind: 'reasoning', delta })
        }
      }
      return { textDeltas, reasoningDeltas }
    },
    snapshot() {
      return {
        text: order.map(key => texts.get(key) ?? '').filter(Boolean).join('\n'),
        reasoning: order.map(key => thoughts.get(key) ?? '').filter(Boolean).join('\n'),
      }
    },
  }
}

/** 只保留实义字符：服务端分片会自带换行/空格，甚至打乱下划线位置。 */
function normalizeForCompare(text) {
  return String(text ?? '').replace(/[^\p{L}\p{N}]/gu, '')
}

function isMeaningfulChar(ch) {
  return /[\p{L}\p{N}]/u.test(ch)
}

/** 计算流式增量：严格前缀只吐尾巴；同一内容的另一种渲染不重复吐；宁可多吐也不丢字。 */
export function diffDelta(previous, next) {
  if (next === previous) return ''
  if (next.startsWith(previous)) return next.slice(previous.length)
  const p = normalizeForCompare(previous)
  const n = normalizeForCompare(next)
  if (n.length === 0) return next
  if (n.length > p.length && n.startsWith(p)) {
    let seen = 0
    let cut = 0
    while (cut < next.length && seen < p.length) {
      if (isMeaningfulChar(next[cut])) seen += 1
      cut += 1
    }
    return next.slice(cut)
  }
  if (p.length > n.length && p.startsWith(n) && next.length > 4) return ''
  if (n === p && !next.includes('\n')) return ''
  return next
}

/** 发起一次网页端对话，流式产出 { kind: 'text'|'reasoning'|'done', delta, conversationId }。 */
export async function* streamChat({ accessToken, assistantId, chatMode, selectedModel, reasoningEffort, prompt, fetchImpl = fetch, signal }) {
  const res = await fetchImpl(`${ORIGIN}${PATHS.stream}`, {
    method: 'POST',
    headers: assertHeaderSafe({
      ...fakeHeaders(),
      Accept: 'text/event-stream',
      Authorization: `Bearer ${accessToken}`,
      Referer: assistantId === DEFAULT_ASSISTANT_ID
        ? `${ORIGIN}/main/alltoolsdetail`
        : `${ORIGIN}/main/gdetail/${assistantId}`,
      ...signHeaders(deviceIdOf(accessToken)),
    }),
    body: JSON.stringify({
      assistant_id: assistantId,
      conversation_id: '',
      project_id: '',
      chat_type: 'user_chat',
      // content 必须是内容块数组；传字符串服务端直接判 400 invalid param。
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      meta_data: {
        channel: '',
        chat_mode: chatMode || undefined,
        // 模型选择是 meta_data 层的独立维度，assistant_id 只是智能体 id。
        ...(selectedModel ? { selected_model: selectedModel } : {}),
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        draft_id: '',
        if_plus_model: true,
        input_question_type: 'xxxx',
        is_networking: true,
        is_test: false,
        platform: 'pc',
        quote_log_id: '',
        cogview: { rm_label_watermark: false },
      },
    }),
    signal,
  })

  const contentType = String(res.headers.get('content-type') ?? '')
  if (!res.ok || contentType.includes('application/json')) {
    const detail = await res.text().catch(() => '')
    throw new GlmWebError(
      `清言接口拒绝请求（HTTP ${res.status}）：${detail.slice(0, 300) || contentType}`,
      res.status === 401 || res.status === 403 ? 'AUTH' : 'TRANSPORT',
    )
  }
  if (!contentType.includes('text/event-stream')) {
    throw new GlmWebError(`清言返回了非事件流内容（content-type: ${contentType}）`, 'PROTOCOL')
  }
  if (!res.body) throw new GlmWebError('清言响应没有可读流（宿主 fetch 不支持流式）', 'TRANSPORT')

  let conversationId = ''
  let finished = false
  let sawFrame = false
  const accumulator = createPartAccumulator({ prompt })

  for await (const payload of ssePayloads(res.body, signal)) {
    let frame
    try { frame = JSON.parse(payload) } catch { continue }
    sawFrame = true
    if (typeof frame.conversation_id === 'string' && frame.conversation_id.length > 0) {
      conversationId = frame.conversation_id
    }
    if (frame.status === 'finish') finished = true

    const { textDeltas, reasoningDeltas } = accumulator.push(frame)
    for (const item of reasoningDeltas) yield item
    for (const item of textDeltas) yield item
    if (finished) break
  }

  if (!sawFrame) throw new GlmWebError('清言没有返回任何数据帧（登录态或风控异常）', 'PROTOCOL')
  yield { kind: 'done', conversationId, finished }
}

/** Agent / 任务模式请求端点：chat_agent 走轻量任务接口，其余走 engine_agent 接口。 */
export function agentStreamPath(chatMode) {
  return chatMode === 'chat_agent' ? PATHS.taskStream : PATHS.agentStream
}

/** 解析清言 Agent 模式单帧，归并文本/思考与工具调用片段（增量与快照混合）。 */
export function createAgentFrameAccumulator() {
  const texts = new Map()
  const thoughts = new Map()
  const emittedText = new Map()
  const emittedThought = new Map()
  const tools = new Map()
  return {
    push(frame) {
      const md = frame?.meta_data ?? {}
      const pushFlag = md.if_increase_push
      // chat_agent 结束帧不带 if_increase_push，而是 meta_data.full=true（同时顶层 status=finish）；
      // 此时 part.content 是全文快照，必须替换而非累加，否则正文会重复。
      const topFinish = frame?.status === 'finish'
      const replace = pushFlag === false || md.full === true || topFinish
      const textDeltas = []
      const reasoningDeltas = []
      const parts = Array.isArray(frame?.parts) ? frame.parts : []
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index]
        if (!part || !Array.isArray(part.content) || part.content.length === 0) continue
        const node = part.meta_data?.engine?.node ?? part.meta_data?.agent?.node ?? ''
        if (part.model === 'workspace' || node === 'up_workspace') continue
        const key = String(part.logic_id ?? part.id ?? `#${index}`)
        let baseText = replace ? '' : (texts.get(key) ?? '')
        let baseThought = replace ? '' : (thoughts.get(key) ?? '')
        for (const item of part.content) {
          if (!item) continue
          if (item.type === 'text' && typeof item.text === 'string') baseText += item.text
          else if (item.type === 'think') baseThought += String(item.think ?? item.content ?? '')
          else if (item.type === 'tool_calls' && item.tool_calls && typeof item.tool_calls === 'object') {
            const tc = item.tool_calls
            const id = String(tc.id ?? '')
            if (id === '') continue
            const prev = tools.get(id) ?? { id, name: '', arguments: '' }
            if (typeof tc.name === 'string' && tc.name !== '') prev.name = tc.name
            if (typeof tc.arguments === 'string') prev.arguments = replace ? tc.arguments : prev.arguments + tc.arguments
            tools.set(id, prev)
          }
        }
        texts.set(key, baseText)
        thoughts.set(key, baseThought)
        const prevText = emittedText.get(key) ?? ''
        if (baseText !== prevText) {
          emittedText.set(key, baseText)
          const delta = diffDelta(prevText, baseText)
          if (delta.length > 0) textDeltas.push(delta)
        }
        const prevThought = emittedThought.get(key) ?? ''
        if (baseThought !== prevThought) {
          emittedThought.set(key, baseThought)
          const delta = diffDelta(prevThought, baseThought)
          if (delta.length > 0) reasoningDeltas.push(delta)
        }
      }
      return { textDeltas, reasoningDeltas }
    },
    toolCalls() {
      return [...tools.values()].filter(call => call.name !== '')
    },
  }
}

/**
 * 清言 Agent / 任务模式流式调用（消耗网页积分）。
 * 产出事件：{ kind: 'reasoning'|'text', delta }、{ kind: 'done', conversationId, finished, creditUsed }。
 */
export async function* streamAgentChat({
  accessToken, assistantId = DEFAULT_ASSISTANT_ID, chatMode = 'engine_agent',
  selectedModel = 'glm-5.3', reasoningEffort = '', prompt, conversationId = '',
  deviceId, workPermission = 'default', fetchImpl = fetch, signal,
}) {
  const path = agentStreamPath(chatMode)
  const resolvedDeviceId = deviceId || deviceIdOf(accessToken)
  const isTask = chatMode === 'chat_agent'
  const metaData = {
    cogview: { rm_label_watermark: false },
    is_test: false,
    input_question_type: 'xxxx',
    channel: '',
    chat_mode: chatMode || 'engine_agent',
    is_networking: true,
    platform: 'pc',
  }
  // chat_agent 的推理档位收 high/low 系（实测传 thinking 会报 model request fail），
  // engine_agent 收 thinking/deep_thinking。
  if (selectedModel) metaData.selected_model = selectedModel
  if (isTask) {
    metaData.reasoning_effort = reasoningEffort === '' || reasoningEffort === 'low' ? 'low' : 'high'
  } else if (reasoningEffort) {
    metaData.reasoning_effort = reasoningEffort
  }

  const body = {
    assistant_id: assistantId || DEFAULT_ASSISTANT_ID,
    conversation_id: conversationId || '',
    chat_type: 'user_chat',
  }
  if (path === PATHS.agentStream) {
    body.device_id = resolvedDeviceId
    body.work_permission = workPermission || 'default'
  }
  body.meta_data = metaData
  body.messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }]

  const res = await fetchImpl(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: assertHeaderSafe({
      ...fakeHeaders(),
      Accept: 'text/event-stream',
      Authorization: `Bearer ${accessToken}`,
      Referer: `${ORIGIN}/`,
      ...signHeaders(resolvedDeviceId),
    }),
    body: JSON.stringify(body),
    signal,
  })

  const contentType = String(res.headers.get('content-type') ?? '')
  if (!res.ok || contentType.includes('application/json')) {
    const detail = await res.text().catch(() => '')
    throw new GlmWebError(
      `清言 Agent 接口拒绝请求（HTTP ${res.status}）：${detail.slice(0, 300) || contentType}`,
      res.status === 401 || res.status === 403 ? 'AUTH' : 'TRANSPORT',
    )
  }
  if (!res.body) throw new GlmWebError('清言 Agent 响应没有可读流', 'TRANSPORT')

  const accumulator = createAgentFrameAccumulator()
  let nextConversationId = conversationId || ''
  let finished = false
  let sawFrame = false
  let creditUsed

  for await (const payload of ssePayloads(res.body, signal)) {
    let frame
    try { frame = JSON.parse(payload) } catch { continue }
    sawFrame = true
    if (typeof frame.conversation_id === 'string' && frame.conversation_id !== '') {
      nextConversationId = frame.conversation_id
    }
    if (frame.status === 'finish') finished = true
    const rightLeft = frame?.meta_data?.right_left
    if (rightLeft && typeof rightLeft === 'object') {
      const total = Object.values(rightLeft).reduce((sum, value) => sum + (Number(value) || 0), 0)
      if (Number.isFinite(total) && total > 0) creditUsed = total
    }
    if (frame.status === 'error') {
      const errMsg = frame?.last_error?.err_msg || frame?.last_error?.message || '上游返回 error 帧'
      throw new GlmWebError(`清言 Agent 流返回错误：${errMsg}`, 'SERVER')
    }

    const { textDeltas, reasoningDeltas } = accumulator.push(frame)
    for (const delta of reasoningDeltas) yield { kind: 'reasoning', delta }
    for (const delta of textDeltas) yield { kind: 'text', delta }
    if (finished) break
  }

  if (!sawFrame) throw new GlmWebError('清言 Agent 接口没有返回任何数据帧', 'PROTOCOL')
  yield { kind: 'done', conversationId: nextConversationId, finished, toolCalls: accumulator.toolCalls(), ...(creditUsed !== undefined ? { creditUsed } : {}) }
}

/** 删除临时会话（尽力而为；失败不影响本次回答）。 */
export async function deleteConversation({ accessToken, conversationId, assistantId, fetchImpl = fetch }) {
  if (!conversationId) return false
  try {
    const res = await fetchImpl(`${ORIGIN}${PATHS.conversationDelete}`, {
      method: 'POST',
      headers: assertHeaderSafe({
        ...fakeHeaders(),
        Authorization: `Bearer ${accessToken}`,
        Referer: `${ORIGIN}/main/alltoolsdetail`,
        ...signHeaders(deviceIdOf(accessToken)),
      }),
      body: JSON.stringify({ assistant_id: assistantId ?? DEFAULT_ASSISTANT_ID, conversation_id: conversationId }),
    })
    return res.ok
  } catch {
    return false
  }
}

/**
 * 带缓存与请求闸门的客户端。
 * 网页端同一账号通常只允许一路输出，而 DSH 会并发发起标题生成/压缩等辅助调用，
 * 因此这里做串行 + 最小间隔（默认 1500ms），避免互相打断或触发风控。
 */
export function createGlmWebClient({ fetchImpl = fetch, logger, minIntervalMs = 1500, authMode = 'refresh' } = {}) {
  const resolveAuthMode = () => (typeof authMode === 'function' ? authMode() : authMode)
  const resolveMinInterval = () => (typeof minIntervalMs === 'function' ? Number(minIntervalMs()) || 0 : minIntervalMs)
  const tokens = new Map()
  const inflight = new Map()
  let tail = Promise.resolve()
  let lastStart = 0

  async function acquire() {
    const previous = tail
    let release
    tail = new Promise(resolve => { release = resolve })
    await previous
    const waitMs = lastStart + resolveMinInterval() - Date.now()
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs))
    lastStart = Date.now()
    let released = false
    return () => {
      if (released) return
      released = true
      release()
    }
  }

  async function tokenFor(credential, signal) {
    if (resolveAuthMode() === 'access') {
      return { accessToken: credential, refreshToken: credential, expiresAt: Date.now() + TOKEN_TTL_MS }
    }
    const cached = tokens.get(credential)
    if (cached && cached.expiresAt > Date.now() + TOKEN_REFRESH_MARGIN_MS) return cached
    const pending = inflight.get(credential)
    if (pending) return pending
    const task = fetchAccessToken(credential, { fetchImpl, signal })
      .then(fresh => {
        tokens.set(credential, fresh)
        if (fresh.refreshToken !== credential) tokens.set(fresh.refreshToken, fresh)
        logger?.info?.('dsh-codearts-checkin: 清言登录态已刷新')
        return fresh
      })
      .finally(() => { inflight.delete(credential) })
    inflight.set(credential, task)
    return task
  }

  return {
    fetchImpl,
    async check(credential, signal) {
      await tokenFor(credential, signal)
      return true
    },
    /** 供模型目录与签到复用同一份 access_token 缓存（刷新只做一次）。 */
    accessTokenFor(credential, signal) {
      return tokenFor(credential, signal)
    },
    async *chat({ credential, assistantId, chatMode, selectedModel, reasoningEffort, prompt, signal }) {
      const token = await tokenFor(credential, signal)
      const release = await acquire()
      let conversationId = ''
      try {
        for await (const event of streamChat({
          accessToken: token.accessToken,
          assistantId,
          chatMode,
          selectedModel,
          reasoningEffort,
          prompt,
          fetchImpl,
          signal,
        })) {
          if (event.kind === 'done') conversationId = event.conversationId
          yield event
        }
      } finally {
        if (conversationId) {
          void deleteConversation({ accessToken: token.accessToken, conversationId, assistantId, fetchImpl })
        }
        release()
      }
    },
    /**
     * 清言 Agent / 任务模式（消耗积分）：走 engine_agent 或 chat_agent 端点。
     * 与免费网页聊天的差别：请求体多带 device_id / work_permission，返回帧带
     * `meta_data.engine.node` 与 `content.type: tool_calls` / `think`，收尾帧的
     * `meta_data.right_left` 给出本轮积分消耗。
     */
    async *agentChat({ credential, assistantId, chatMode, selectedModel, reasoningEffort, prompt, conversationId = '', deviceId, workPermission = 'default', signal }) {
      const token = await tokenFor(credential, signal)
      const release = await acquire()
      let nextConversationId = conversationId
      try {
        for await (const event of streamAgentChat({
          accessToken: token.accessToken,
          assistantId,
          chatMode,
          selectedModel,
          reasoningEffort,
          prompt,
          conversationId,
          deviceId: deviceId ?? deviceIdOf(token.accessToken),
          workPermission,
          fetchImpl,
          signal,
        })) {
          if (event.kind === 'done') nextConversationId = event.conversationId
          yield event
        }
      } finally {
        release()
      }
    },
    invalidate(credential) {
      tokens.delete(credential)
    },
  }
}

// ── 凭据解析：仅本机文件/凭据服务，绝不写日志或回传浏览器 ─────────────────────

/**
 * 解析清言 JWT 载荷（只读，不验签）。访客令牌里带 `is_guest: true`；
 * 这是判断「浏览器刚打开、用户还没登录就被下发了访客令牌」的关键依据。
 */
export function glmCredentialClaims(value) {
  const text = String(value ?? '').trim()
  const parts = text.split('.')
  if (parts.length < 2) return undefined
  try {
    const json = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const parsed = JSON.parse(json)
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/** 清言访客令牌：不算登录成功，不能当账号使用（没有积分、模型也受限）。 */
export function isGuestCredential(value) {
  return glmCredentialClaims(value)?.is_guest === true
}

/**
 * 占位说明行、中文、访客令牌一律不当登录凭据，防止把说明文字或访客态
 * 塞进 Authorization 头 / 存成账号。
 */
export function looksLikeCredential(value) {
  const text = String(value ?? '').trim()
  if (text.length < 40 || /[\s<>]/.test(text)) return false
  if (isGuestCredential(text)) return false
  return text.split('.').length >= 3 || /^[A-Za-z0-9._-]{40,}$/.test(text)
}

export function tokenStoragePath(home = dshHome()) {
  return join(home, 'storages', 'glm-web', 'token.txt')
}

/** 清言账号资料缓存（昵称/脱敏手机号/头像），与 token 分开存放，同样只在本机。 */
export function profileStoragePath(home = dshHome()) {
  return join(home, 'storages', 'glm-web', 'profile.json')
}

export function readGlmWebProfile(home = dshHome()) {
  try {
    const raw = JSON.parse(readFileSync(profileStoragePath(home), 'utf8'))
    if (raw !== null && typeof raw === 'object' && typeof raw.name === 'string' && raw.name.trim() !== '') {
      return {
        name: raw.name.trim(),
        ...(typeof raw.phone === 'string' && raw.phone !== '' ? { phone: raw.phone } : {}),
        ...(typeof raw.avatar === 'string' && raw.avatar !== '' ? { avatar: raw.avatar } : {}),
        // 多账号时用身份键区分这份资料属于哪个账号，避免把 A 号的昵称挂到 B 号上。
        ...(typeof raw.key === 'string' && raw.key !== '' ? { key: raw.key } : {}),
      }
    }
  } catch { /* 尚无缓存或文件损坏 */ }
  return undefined
}

export function saveGlmWebProfile(profile, key, home = dshHome()) {
  if (profile === null || profile === undefined || typeof profile.name !== 'string' || profile.name.trim() === '') return false
  try {
    mkdirSync(join(home, 'storages', 'glm-web'), { recursive: true })
    writeFileSync(profileStoragePath(home), `${JSON.stringify({
      name: profile.name.trim(),
      ...(typeof profile.phone === 'string' && profile.phone !== '' ? { phone: profile.phone } : {}),
      ...(typeof profile.avatar === 'string' && profile.avatar !== '' ? { avatar: profile.avatar } : {}),
      ...(typeof key === 'string' && key !== '' ? { key } : {}),
    }, null, 2)}\n`, { mode: 0o600 })
    return true
  } catch { return false }
}

export function clearGlmWebProfile(home = dshHome()) {
  try { rmSync(profileStoragePath(home), { force: true }); return true } catch { return false }
}

/** 读 ~/.dsh/.credentials.yaml 的 refs 段标量（兼容 JSON 字符串或含 token 的对象）。 */
export function credentialFromRefs(ref, home = dshHome()) {
  try {
    const lines = readFileSync(join(home, '.credentials.yaml'), 'utf8').split(/\r?\n/)
    let inRefs = false
    for (const line of lines) {
      if (!inRefs) {
        if (/^refs:\s*(?:#.*)?$/.test(line)) inRefs = true
        continue
      }
      if (line.length > 0 && !/^\s/.test(line)) break
      const match = line.match(/^\s+([A-Za-z_][A-Za-z0-9_-]*):\s*(.*?)\s*$/)
      if (match === null || match[1] !== ref) continue
      let value = match[2]
      if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
        try { value = JSON.parse(value) } catch { value = value.slice(1, -1) }
      } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
        value = value.slice(1, -1).replace(/''/g, "'")
      } else {
        value = value.replace(/\s+#.*$/, '').trim()
      }
      if (looksLikeCredential(value)) return value
      try {
        const obj = JSON.parse(value)
        const candidate = obj?.refresh_token ?? obj?.access_token ?? obj?.token
        if (looksLikeCredential(candidate)) return candidate
      } catch { /* 纯标量 */ }
      return undefined
    }
  } catch { /* 文件不存在 */ }
  return undefined
}

export function credentialFromStorage(home = dshHome()) {
  try {
    const raw = readFileSync(tokenStoragePath(home), 'utf8')
    return raw.split(/\r?\n/).map(line => line.trim()).find(looksLikeCredential)
  } catch {
    return undefined
  }
}

/**
 * 三层解析登录态：宿主凭据服务 → 环境变量 → .credentials.yaml refs → token.txt。
 * 与 @local/dsh-codearts 的 resolveCredential 保持一致，手机端也能通过凭据服务读到。
 */
export async function resolveGlmWebToken({ credentialService, refName = DEFAULT_CREDENTIAL_REF, home = dshHome() } = {}) {
  if (credentialService !== null && credentialService !== undefined && typeof credentialService.resolve === 'function') {
    try {
      const resolved = await credentialService.resolve(refName)
      const value = typeof resolved === 'string' ? resolved : resolved?.value ?? resolved?.secret ?? resolved?.token
      if (looksLikeCredential(value)) return String(value).trim()
    } catch { /* 服务不可用 → 回退文件 */ }
  }
  const env = process.env[refName]
  if (looksLikeCredential(env)) return env.trim()
  return credentialFromRefs(refName, home) ?? credentialFromStorage(home)
}

/** 保存/清除登录态（仅写本机 token.txt，权限 0600，不回显、不写日志）。 */
export function saveGlmWebToken(token, home = dshHome()) {
  if (token === null || token === undefined || String(token).trim() === '') {
    const path = tokenStoragePath(home)
    try { writeFileSync(path, '', { mode: 0o600 }); return true } catch { return false }
  }
  const text = String(token).trim()
  if (!looksLikeCredential(text)) {
    throw new GlmWebError('登录态不像有效令牌（长度不足或含空白/尖括号），已拒绝保存', 'INVALID_CREDENTIAL')
  }
  const path = tokenStoragePath(home)
  mkdirSync(join(home, 'storages', 'glm-web'), { recursive: true })
  writeFileSync(path, `${text}\n`, { mode: 0o600 })
  return true
}

// ── 模型目录与工具调用信封桥（网页端无原生 function calling）────────────────────

const BRACKET_OPEN = '[function_calls]'
const BRACKET_CLOSE = '[/function_calls]'
const LEGACY_OPEN = '<<<TOOL_CALLS>>>'
const LEGACY_CLOSE = '<</TOOL_CALLS>>>'
const OPENERS = [BRACKET_OPEN, LEGACY_OPEN, '[call:']
const MAX_OPENER_LEN = Math.max(...OPENERS.map(marker => marker.length))
const CLOSER_FOR = new Map([[BRACKET_OPEN, BRACKET_CLOSE], [LEGACY_OPEN, LEGACY_CLOSE], ['[call:', '[/call]']])

/**
 * 推理强度档位。
 *
 * `effort` 给 DSH 选择器用（必须是非空且唯一的 id，见 DSH 的
 * INVALID_MODEL_REASONING 校验），`upstream` 才是清言请求体里的
 * `meta_data.reasoning_effort` 原值（上游实证：快速 "" / 深度 "thinking" /
 * 极致 "deep_thinking"）。空字符串曾直接当 id 用，导致整组模型加载失败。
 */
const DEFAULT_EFFORTS = Object.freeze([
  { effort: 'off', upstream: '', display_name: '快速', description: '回复快、省积分' },
  { effort: 'medium', upstream: 'thinking', display_name: '深度', description: '处理复杂任务' },
  { effort: 'max', upstream: 'deep_thinking', display_name: '极致', description: '全力推理，耗时更长' },
])

/** 上游档位值 → DSH 标准档位 id，保证 id 非空、唯一、由弱到强。 */
function effortIdFor(upstream) {
  const value = String(upstream ?? '').trim()
  if (value === '' || value === 'off' || value === 'low' || value === 'none' || value === 'fast') return 'off'
  if (value === 'thinking' || value === 'medium' || value === 'high') return 'medium'
  if (value === 'deep_thinking' || value === 'max' || value === 'xhigh') return 'max'
  const safe = value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)
  return safe === '' ? 'custom' : `custom_${safe}`
}

/** 归一化档位列表：去重、补默认名、保留上游原值，供 DSH 契约校验通过。 */
export function normalizeEfforts(rows) {
  if (!Array.isArray(rows)) return [...DEFAULT_EFFORTS]
  const seen = new Set()
  const out = []
  for (const item of rows) {
    if (item === null || typeof item !== 'object') continue
    const rawEffort = typeof item.effort === 'string' ? item.effort : ''
    const rawUpstream = typeof item.upstream === 'string' ? item.upstream : undefined
    let id
    let upstream
    if (rawUpstream !== undefined) {
      upstream = rawUpstream
      id = effortIdFor(rawUpstream)
    } else if (rawEffort === 'off' || rawEffort === 'medium' || rawEffort === 'max') {
      id = rawEffort
      upstream = DEFAULT_EFFORTS.find(row => row.effort === rawEffort)?.upstream ?? ''
    } else {
      upstream = rawEffort
      id = effortIdFor(rawEffort)
    }
    if (seen.has(id)) continue
    const fallbackName = id === 'off' ? '快速' : id === 'medium' ? '深度' : id === 'max' ? '极致' : upstream
    const name = typeof item.display_name === 'string' && item.display_name.trim() !== ''
      ? item.display_name.trim()
      : fallbackName
    const description = typeof item.description === 'string' ? item.description : undefined
    seen.add(id)
    out.push({ effort: id, upstream, display_name: name, ...(description === undefined ? {} : { description }) })
  }
  return out.length > 0 ? out : [...DEFAULT_EFFORTS]
}

/**
 * 兜底模型清单：线上 `available_models` 拉不到时才用，只放已实证存在的条目。
 * 运行期会优先读清言线上模型目录（见 fetchAvailableModels），因此新模型上线后
 * 不必改插件代码，选择器里就会出现，与插件另两个渠道的动态目录一致。
 */
export const GLM_WEB_MODELS = Object.freeze([
  {
    id: 'glm-web/glm-5.3',
    name: '清言 · GLM-5.3',
    description: 'chatglm.cn 网页版旗舰模型；消耗网页版积分，不消耗开放平台 API 额度',
    contextWindow: 128_000,
    maxOutputTokens: 8192,
    assistantId: DEFAULT_ASSISTANT_ID,
    chatMode: '',
    selectedModel: 'glm-5.3',
    reasoningEfforts: DEFAULT_EFFORTS,
  },
  {
    id: 'glm-web/glm-5.3-flash',
    name: '清言 · GLM-5.3-Flash',
    description: '网页端快速轻量模型，积分消耗更低；消耗网页版积分',
    contextWindow: 128_000,
    maxOutputTokens: 8192,
    assistantId: DEFAULT_ASSISTANT_ID,
    chatMode: '',
    selectedModel: 'glm-5.3-flash',
    reasoningEfforts: DEFAULT_EFFORTS,
  },
  {
    id: 'glm-web/glm47',
    name: '清言 · GLM-4.7（智能体）',
    description: '清言 GLM-4.7 智能体（69a8eb8b…）；消耗网页版积分',
    contextWindow: 128_000,
    maxOutputTokens: 8192,
    assistantId: '69a8eb8b07d52ba3d6ba0baf',
    chatMode: '',
  },
  {
    id: 'glm-web/all-tools',
    name: '清言 · 全能助手（AllTools）',
    description: '清言 all-tools 智能体（67ac6fcb…）；消耗网页版积分',
    contextWindow: 128_000,
    maxOutputTokens: 8192,
    assistantId: '67ac6fcb143f8d2fd00d3ce9',
    chatMode: '',
  },
  // ── 消耗积分的两种 Agent 模式（实测）────────────────────────────────────
  // engine_agent：清言「Agent」入口，进云端 workspace（自带 Bash/Read/Write/Edit/Glob/
  //   Grep/LS 工具），实测每轮扣 2 积分（帧 meta_data.right_left.engine_agent）。
  // chat_agent：清言「任务」入口，轻量任务模式，同样消耗积分。
  {
    id: 'glm-web/agent',
    name: '清言 · Agent（云端沙箱）',
    description: '清言 Agent 模式：在云端 workspace 自主完成任务（自带 Bash/Read/Write 等工具），每轮约消耗 2 积分；工具运行在清言云端，不是本机',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    assistantId: DEFAULT_ASSISTANT_ID,
    chatMode: 'engine_agent',
    selectedModel: 'glm-5.3',
    reasoningEfforts: DEFAULT_EFFORTS,
    agentMode: 'engine',
  },
  {
    id: 'glm-web/task',
    name: '清言 · 任务（轻量）',
    description: '清言任务模式（chat_agent）：较轻量，消耗积分；工具同样运行在清言云端',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    assistantId: DEFAULT_ASSISTANT_ID,
    chatMode: 'chat_agent',
    selectedModel: 'glm-5.3',
    reasoningEfforts: DEFAULT_EFFORTS,
    agentMode: 'task',
  },
  // 兼容别名：旧配置里保存的 glm-web/chat、glm-web/deep 仍可继续使用。
  {
    id: 'glm-web/chat',
    name: '清言 · 默认（通用）',
    description: '兼容别名：不指定模型，由清言服务端按账号权益选默认模型；工具调用遵守度最好',
    contextWindow: 128_000,
    maxOutputTokens: 8192,
    assistantId: DEFAULT_ASSISTANT_ID,
    chatMode: 'zero',
  },
  {
    id: 'glm-web/deep',
    name: '清言 · 沉思',
    description: '兼容别名：网页端深度研究模式；容易无视工具协议，适合自己查资料写长文',
    contextWindow: 128_000,
    maxOutputTokens: 16384,
    assistantId: DEFAULT_ASSISTANT_ID,
    chatMode: 'deep_research',
  },
])

/** 上游 `available_models` → 适配器模型条目。 */
export function parseAvailableModels(payload) {
  const rows = payload?.result?.models
  if (!Array.isArray(rows)) return []
  const seen = new Set()
  const out = []
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    const selected = typeof row.selected_model === 'string' ? row.selected_model.trim() : ''
    if (selected === '' || seen.has(selected) || row.chat_switch === false) continue
    seen.add(selected)
    const efforts = normalizeEfforts(
      Array.isArray(row.reasoning_efforts) && row.reasoning_efforts.length > 0
        ? row.reasoning_efforts
        : DEFAULT_EFFORTS,
    )
    const display = String(row.display_name || selected).trim()
    const tags = Array.isArray(row.display_tag) && row.display_tag.length > 0
      ? `（${row.display_tag.join(' / ')}）`
      : ''
    out.push({
      id: `glm-web/${selected}`,
      name: `清言 · ${display}${tags}`,
      description: String(row.description || row.am_description || 'chatglm.cn 网页版在线模型；消耗网页版积分'),
      contextWindow: 128_000,
      maxOutputTokens: 8192,
      assistantId: DEFAULT_ASSISTANT_ID,
      chatMode: '',
      selectedModel: selected,
      reasoningEfforts: efforts.length > 0 ? efforts : DEFAULT_EFFORTS,
      dynamic: true,
    })
  }
  return out
}

/** 读取清言线上模型目录；须带 Bearer access_token 与签名头。 */
export async function fetchAvailableModels({ accessToken, fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${ORIGIN}${PATHS.models}`, {
    method: 'GET',
    headers: assertHeaderSafe({
      ...fakeHeaders(),
      Accept: 'application/json, text/plain, */*',
      Authorization: `Bearer ${accessToken}`,
      Referer: `${ORIGIN}/main/alltoolsdetail`,
      ...signHeaders(deviceIdOf(accessToken)),
    }),
    signal,
  })
  if (!res.ok) {
    throw new GlmWebError(`读取清言模型目录失败（HTTP ${res.status}）`, res.status === 401 || res.status === 403 ? 'AUTH' : 'TRANSPORT')
  }
  const payload = await res.json().catch(() => ({}))
  const models = parseAvailableModels(payload)
  if (models.length === 0) throw new GlmWebError('清言线上模型目录为空', 'PROTOCOL')
  const defaults = payload?.result?.default ?? {}
  return { models, defaultModel: defaults.agent ?? defaults.am ?? defaults.guest ?? '' }
}

/** 动态目录 + 兜底条目合并（动态优先，兼容别名放末尾）。 */
export function mergeModelCatalog(dynamicModels = [], defaultModel = '') {
  const byId = new Map()
  for (const spec of GLM_WEB_MODELS) byId.set(spec.id, spec)
  for (const spec of dynamicModels) byId.set(spec.id, spec)
  const rows = [...byId.values()]
  // 线上默认模型排在动态模型前面，方便用户选到当前账号的默认款。
  if (typeof defaultModel === 'string' && defaultModel !== '') {
    const id = `glm-web/${defaultModel.trim()}`
    const index = rows.findIndex(row => row.id === id)
    if (index > 0) rows.unshift(rows.splice(index, 1)[0])
  }
  return rows
}

export function resolveSpec(model, catalog) {
  const requested = String(model ?? '')
  const list = catalog ?? GLM_WEB_MODELS
  const direct = list.find(spec => spec.id === requested)
  if (direct) return direct
  // 也接受直接写上游模型名（如 glm-5.3-flash）
  const byUpstream = list.find(spec => spec.selectedModel === requested)
  if (byUpstream) return byUpstream
  if (/^[a-z0-9]{24,}$/.test(requested)) {
    return { ...GLM_WEB_MODELS[0], id: requested, name: '清言网页 · 智能体', assistantId: requested }
  }
  return list[0] ?? GLM_WEB_MODELS[0]
}

/** 把 DSH 的 reasoningEffort 映射到上游档位；未指定时用模型的默认（快速）。 */
export function mapReasoningEffort(spec, requested) {
  const efforts = normalizeEfforts(spec?.reasoningEfforts ?? DEFAULT_EFFORTS)
  const text = String(requested ?? '').trim()
  if (text === '' || text === 'off' || text === 'none' || text === 'low' || text === '快速') return ''
  const alias = {
    medium: 'thinking', high: 'thinking', on: 'thinking', 深度: 'thinking',
    max: 'deep_thinking', 极致: 'deep_thinking',
  }
  const target = alias[text] ?? text
  const direct = efforts.find(item =>
    item.effort === text || item.effort === target || item.display_name === text || item.upstream === target)
  if (direct) return direct.upstream
  // 上游未必同时提供「深度/极致」两档，按由强到弱就近回落，不静默退化成快速。
  const order = target === 'deep_thinking' || target === 'max' ? ['max', 'medium'] : ['medium', 'max']
  for (const key of order) {
    const hit = efforts.find(item => item.effort === key)
    if (hit) return hit.upstream
  }
  return ''
}

function modelInfoFor(spec, provider = GLM_WEB_PROVIDER, requestedId = spec.id) {
  return {
    provider,
    id: requestedId,
    name: spec.name,
    description: spec.description,
    inputModalities: ['text'],
  }
}

function resolvedModelInfo(spec, requestedId, provider = GLM_WEB_PROVIDER) {
  // DSH 要求每个 effort.id 非空且唯一、name 非空、defaultEffort 必须在列表内，
  // 否则整组模型会报 INVALID_MODEL_REASONING 加载失败。
  const efforts = normalizeEfforts(spec.reasoningEfforts ?? DEFAULT_EFFORTS)
  // 默认档位与另两个渠道对齐用「深度」：默认快速（不思考）是清言渠道
  // 之前被吐槽「特别呆」的直接原因之一。
  const defaultEffort = efforts.find(item => item.effort === 'medium')?.effort ?? efforts[0].effort
  return {
    ...modelInfoFor(spec, provider, requestedId),
    context: { contextWindow: spec.contextWindow },
    defaultMaxTokens: spec.maxOutputTokens,
    reasoning: {
      efforts: efforts.map(item => ({
        id: item.effort,
        name: item.display_name,
        ...(item.description === undefined ? {} : { description: item.description }),
      })),
      defaultEffort,
    },
  }
}

// ── 插件内签到：每日登录积分（幂等接口，接入 /api/codearts-checkin）────────────

function round2(value) {
  return Math.round(value * 100) / 100
}

/** 清言业务信封统一请求：业务码在 JSON 的 status 里，HTTP 码不总是有意义。 */
async function glmJsonRequest({ accessToken, method, path, body, fetchImpl = fetch, signal }) {
  const res = await fetchImpl(`${ORIGIN}${path}`, {
    method,
    headers: assertHeaderSafe({
      ...fakeHeaders(),
      Accept: 'application/json, text/plain, */*',
      Authorization: `Bearer ${accessToken}`,
      Referer: `${ORIGIN}/`,
      ...signHeaders(deviceIdOf(accessToken)),
    }),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal,
  })
  const text = await res.text().catch(() => '')
  let payload = {}
  try { payload = text === '' ? {} : JSON.parse(text) } catch { payload = {} }
  const status = Number(payload?.status ?? 0)
  if (res.status === 401 || res.status === 403 || [40001, 40003, 40103].includes(status)) {
    throw new GlmWebError('清言登录态已失效：请重新登录 chatglm.cn 并更新凭据', 'AUTH')
  }
  return {
    httpStatus: res.status,
    status,
    message: String(payload?.message ?? payload?.msg ?? ''),
    result: payload?.result,
  }
}

/** 积分流水里今天的「登录赠送」即代表每日登录积分已到账。 */
export function parseScoreRecord(payload, now = Date.now()) {
  const list = payload?.result?.list
  if (!Array.isArray(list)) return undefined
  const day = utc8Day(now)
  for (const row of list) {
    const title = typeof row?.title === 'string' ? row.title : ''
    if (!title.includes('登录赠送')) continue
    const rawAt = Number(row?.created_at)
    if (!Number.isFinite(rawAt)) continue
    const atMs = rawAt > 1e12 ? rawAt : rawAt * 1000
    if (utc8Day(atMs) !== day) continue
    const score = Number(row?.score)
    return { checkedIn: true, amount: Number.isFinite(score) ? round2(score) : undefined }
  }
  return { checkedIn: false }
}

/**
 * 从 `/chatglm/user-api/user/info` 的 result 里提取界面展示用的账号资料。
 * 清言的手机号本身已是脱敏形式（如 `138****5678`），只用于本机显示、不入库。
 */
export function parseGlmWebProfile(infoRes) {
  const info = infoRes?.result ?? infoRes
  if (info === null || info === undefined || typeof info !== 'object') return undefined
  const profile = info.profile !== null && typeof info.profile === 'object' ? info.profile : {}
  const pick = (...values) => {
    for (const value of values) {
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
    return ''
  }
  const name = pick(profile.nickname?.show_value, info.nickname, info.username)
  if (name === '') return undefined
  const phone = pick(profile.phone?.show_value, info.phone)
  const avatar = pick(profile.avatar?.show_value, info.avatar)
  return {
    name,
    ...(phone === '' ? {} : { phone }),
    ...(avatar === '' ? {} : { avatar }),
  }
}

// ── 积分流水回放：把「剩余积分」拆成 总 / 已用 / 即将过期 / 来源构成 ─────────
// 清言没有积分汇总接口（score_summary 等端点均 404），但 score_record 流水
// 每笔都带 score 与 expired_at：正数为赠送（含过期时间），负数为消耗，
// 「积分过期」标题的负数是到期扣减。按时间正序回放就能把余额精确拆开——
// 这比腾讯系/CodeArts 的静态额度多了「每一分从哪来、什么时候没」的信息。
// 服务端单页上限实测 50 条（page_size 传更大也只回 50），拉满页数仍 has_more
// 时视为历史截断，此时只展示能对上账的字段，绝不给估算值冒充精确值。

const SCORE_PAGE_SIZE = 50
const SCORE_MAX_PAGES = 8
/** 「即将过期」的提醒窗口：与腾讯系/CodeArts 一致取 7 天。 */
const SCORE_EXPIRING_WINDOW_MS = 7 * 24 * 3600_000

/**
 * 回放积分流水，输出 与另一渠道同构的余额明细。
 *
 * 消耗扣减采用积分系统通用规则「最先过期的先扣」；「积分过期」记录按其
 * 时间点出队对应到期赠予。返回字段：
 *   granted 累计获得 · used 消耗 · expired 到期扣减 · expiring 7 天内将过期
 *   packages [{name, remaining, total}] 按赠送来源聚合
 *   complete 流水未截断 · reconciled granted-used-expired 与剩余积分对上账
 */
export function parseScoreLedger(list, leftScore, now = Date.now(), { hasMore = false } = {}) {
  if (!Array.isArray(list) || list.length === 0) return undefined
  const toMs = raw => {
    const value = Number(raw)
    if (!Number.isFinite(value) || value <= 0) return 0
    return value > 1e12 ? value : value * 1000
  }
  const rows = list
    .map(row => ({
      title: typeof row?.title === 'string' ? row.title.trim() : '',
      score: Number(row?.score),
      atMs: toMs(row?.created_at),
      expiredAtMs: toMs(row?.expired_at),
    }))
    .filter(row => Number.isFinite(row.score) && row.score !== 0)
    .sort((a, b) => a.atMs - b.atMs || a.expiredAtMs - b.expiredAtMs)

  const grants = []
  let granted = 0
  let used = 0
  let expired = 0
  const round2 = value => Math.round(value * 100) / 100
  // 消耗/过期都从「最先过期」的赠予扣起；永不过期（expired_at=0）排最后。
  const byExpiry = (a, b) => {
    if (a.expiredAtMs === 0 && b.expiredAtMs === 0) return a.atMs - b.atMs
    if (a.expiredAtMs === 0) return 1
    if (b.expiredAtMs === 0) return -1
    return a.expiredAtMs - b.expiredAtMs || a.atMs - b.atMs
  }
  const popGrant = predicate => {
    grants.sort(byExpiry)
    const index = grants.findIndex(predicate)
    if (index === -1) return undefined
    return grants.splice(index, 1)[0]
  }
  const takeFrom = (grant, rest) => {
    const take = Math.min(grant.amount, rest)
    if (grant.amount - take > 1e-9) grants.push({ ...grant, amount: round2(grant.amount - take) })
    return take
  }

  for (const row of rows) {
    if (row.score > 0) {
      grants.push({ name: row.title, amount: row.score, atMs: row.atMs, expiredAtMs: row.expiredAtMs })
      granted += row.score
      continue
    }
    const amount = -row.score
    if (row.title.includes('积分过期')) {
      let rest = amount
      while (rest > 1e-9) {
        const grant = popGrant(g => g.expiredAtMs > 0 && g.expiredAtMs <= row.atMs + 1000)
        if (grant === undefined) break
        rest -= takeFrom(grant, rest)
      }
      expired += amount
    } else {
      let rest = amount
      while (rest > 1e-9) {
        const grant = popGrant(() => true)
        if (grant === undefined) break
        rest -= takeFrom(grant, rest)
      }
      used += amount
    }
  }
  // 防御：截断流水里可能残留已到期但没出现「积分过期」记录的赠予，不再计入剩余。
  for (const grant of [...grants]) {
    if (grant.expiredAtMs > 0 && grant.expiredAtMs <= now) {
      grants.splice(grants.indexOf(grant), 1)
      expired += grant.amount
    }
  }

  const remaining = round2(grants.reduce((sum, g) => sum + g.amount, 0))
  const balance = round2(granted - used - expired)
  const reconciled = Number.isFinite(leftScore) && Math.abs(balance - leftScore) <= Math.max(0.02, Math.abs(leftScore) * 1e-4)
  const expiring = round2(grants.reduce(
    (sum, g) => (g.expiredAtMs > now && g.expiredAtMs <= now + SCORE_EXPIRING_WINDOW_MS ? sum + g.amount : sum), 0))
  const groups = new Map()
  for (const grant of grants) {
    const entry = groups.get(grant.name) ?? { name: grant.name, remaining: 0, total: 0 }
    entry.remaining = round2(entry.remaining + grant.amount)
    entry.total = round2(entry.total + grant.amount)
    groups.set(grant.name, entry)
  }
  const complete = hasMore !== true
  return {
    granted: round2(granted),
    used: round2(used),
    expired: round2(expired),
    expiring,
    packages: [...groups.values()].filter(entry => entry.remaining > 0),
    complete,
    reconciled,
    remaining,
  }
}

/** 分页拉取积分流水；拉满 SCORE_MAX_PAGES 页仍有下一页时按截断处理。 */
async function fetchScoreLedger({ accessToken, fetchImpl = fetch, signal } = {}) {
  const pages = []
  let firstPage
  for (let page = 1; page <= SCORE_MAX_PAGES; page += 1) {
    const res = await glmJsonRequest({
      accessToken, method: 'GET',
      path: `${PATHS.scoreRecord}?page=${page}&page_size=${SCORE_PAGE_SIZE}`,
      fetchImpl, signal,
    })
    const list = Array.isArray(res.result?.list) ? res.result.list : []
    if (page === 1) firstPage = { result: { ...res.result, list } }
    pages.push(...list)
    if (res.result?.has_more !== true || list.length === 0) {
      return { list: pages, hasMore: false, firstPage }
    }
  }
  return { list: pages, hasMore: true, firstPage }
}

/** 分页拉取积分流水（导出给测试与诊断用）。 */
export async function fetchGlmWebScoreLedger(credential, { client, fetchImpl, signal } = {}) {
  const impl = fetchImpl ?? client?.fetchImpl ?? fetch
  const c = client ?? createGlmWebClient({ fetchImpl: impl, minIntervalMs: 0 })
  const token = await c.accessTokenFor(credential, signal)
  return fetchScoreLedger({ accessToken: token.accessToken, fetchImpl: impl, signal })
}

/** 只读查询签到状态与积分余额；不发领取请求。 */
export async function fetchGlmWebStatus(credential, { client, fetchImpl, signal } = {}) {
  const impl = fetchImpl ?? client?.fetchImpl ?? fetch
  const c = client ?? createGlmWebClient({ fetchImpl: impl, minIntervalMs: 0 })
  const token = await c.accessTokenFor(credential, signal)
  const [ledgerRes, infoRes] = await Promise.all([
    fetchScoreLedger({ accessToken: token.accessToken, fetchImpl: impl, signal }).catch(() => undefined),
    glmJsonRequest({ accessToken: token.accessToken, method: 'GET', path: PATHS.userInfo, fetchImpl: impl, signal }),
  ])
  const member = infoRes.result?.member_info
  const account = parseGlmWebProfile(infoRes)
  const guest = infoRes.result?.is_guest === true
  if (guest || member === undefined || member === null) {
    return {
      state: 'inactive',
      guest,
      message: guest ? '当前是清言访客登录态，请登录真实账号（手机号或微信）' : '清言账号信息不完整，请重新登录',
      ...(account === undefined ? {} : { account }),
    }
  }
  // 清言前端直接用 left_score 显示积分（与每日登录赠送同单位），不要除以 100。
  const leftRaw = Number(member.left_score ?? member.true_left_score)
  const baseCredit = Number.isFinite(leftRaw) ? { total: round2(leftRaw) } : undefined
  // 流水回放补齐「总 / 已用 / 即将过期 / 来源构成」：只在历史完整且能对上账时
  // 给出精确值；截断或对不上账时宁缺毋滥（不给估算值冒充精确值）。
  const ledger = ledgerRes === undefined ? undefined
    : parseScoreLedger(ledgerRes.list, leftRaw, Date.now(), { hasMore: ledgerRes.hasMore })
  const credit = baseCredit === undefined ? undefined : {
    ...baseCredit,
    ...(ledger !== undefined && ledger.complete && ledger.reconciled
      ? { amount: ledger.granted, used: ledger.used }
      : {}),
    ...(ledger !== undefined && ledger.complete && ledger.expiring > 0 ? { expiring: ledger.expiring } : {}),
    ...(ledger !== undefined && ledger.complete && ledger.packages.length > 0
      ? { packages: ledger.packages.map(pkg => ({ name: pkg.name, remaining: pkg.remaining, total: pkg.total })) }
      : {}),
  }
  const scoreRule = typeof member.score_rule === 'string' ? member.score_rule : ''
  const record = parseScoreRecord(ledgerRes?.firstPage)
  if (record === undefined) {
    return {
      state: 'claimable',
      message: '签到状态未知，可点击签到确认（接口幂等，不会重复发放）',
      ...(account === undefined ? {} : { account }),
      ...(credit === undefined ? {} : { credit }),
      ...(scoreRule === '' ? {} : { scoreRule }),
    }
  }
  return {
    state: record.checkedIn ? 'checked-in' : 'claimable',
    message: record.checkedIn ? '今天已签到（每日登录积分已到账）' : '可领取每日登录积分',
    amount: record.amount ?? 200,
    ...(account === undefined ? {} : { account }),
    ...(credit === undefined ? {} : { credit }),
    ...(scoreRule === '' ? {} : { scoreRule }),
  }
}

/** 领取每日登录积分。status=10001 表示今日已领（幂等，可盲调）。 */
export async function claimGlmWeb(credential, { client, fetchImpl, signal } = {}) {
  const impl = fetchImpl ?? client?.fetchImpl ?? fetch
  try {
    const c = client ?? createGlmWebClient({ fetchImpl: impl, minIntervalMs: 0 })
    const token = await c.accessTokenFor(credential, signal)
    const activity = await glmJsonRequest({
      accessToken: token.accessToken, method: 'GET', path: PATHS.scoreActivityOpen, fetchImpl: impl, signal,
    }).catch(() => undefined)
    const rawOpen = activity?.result
    const activityOpen = typeof rawOpen === 'boolean' ? rawOpen
      : typeof rawOpen?.open === 'boolean' ? rawOpen.open
        : typeof rawOpen?.is_open === 'boolean' ? rawOpen.is_open : undefined

    const res = await glmJsonRequest({
      accessToken: token.accessToken, method: 'POST', path: PATHS.dailyLoginScore, body: {}, fetchImpl: impl, signal,
    })
    if (res.status === 10001) return { kind: 'already-claimed', message: '今日登录积分已领取' }
    if (res.status !== 0) {
      return { kind: 'failed', message: res.message || `领取失败（status=${res.status}）` }
    }
    const score = Number(res.result?.score)
    if (Number.isFinite(score) && score > 0) {
      return { kind: 'claimed', credit: round2(score), message: `每日登录积分 +${round2(score)}` }
    }
    if (activityOpen === false) return { kind: 'already-claimed', message: '积分活动未开启，无登录积分可领' }
    if (activityOpen === true) return { kind: 'already-claimed', message: '今日登录积分已领取' }
    return { kind: 'failed', message: '本次没有积分入账，活动状态尚未确认' }
  } catch (error) {
    return { kind: 'failed', message: String(error?.message ?? error) }
  }
}

function textOf(block) {
  if (block === null || block === undefined) return ''
  if (typeof block === 'string') return block
  if (block.type === 'text' && typeof block.text === 'string') return block.text
  return ''
}

function flattenResult(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(item => (
    item?.type === 'text' && typeof item.text === 'string' ? item.text : `[${String(item?.type ?? '内容')}]`
  )).join('\n')
}

function safeParse(value) {
  if (value && typeof value === 'object') return value
  try { return JSON.parse(String(value ?? '{}')) } catch { return {} }
}

/** 把 DSH 历史消息压成一段转写文本（网页端每次都是新会话，历史必须自带）。 */
export function renderTranscript(messages, options = {}) {
  // 网页端没有原生上下文缓存，历史每次都重发：旧工具输出太长会把 prompt 撑爆。
  // 最近 keepRecentTools 条工具结果保留完整，更早的截断到 toolResultLimit 字符。
  const toolResultLimit = Number.isFinite(options.toolResultLimit) ? options.toolResultLimit : 4_000
  const keepRecentTools = Number.isFinite(options.keepRecentTools) ? options.keepRecentTools : 6
  const allMessages = Array.isArray(messages) ? messages : []
  const toolMessageIndices = []
  for (let i = 0; i < allMessages.length; i += 1) {
    const m = allMessages[i]
    if (m?.role === 'tool' || (Array.isArray(m?.content) && m.content.some(b => b?.type === 'tool-result'))) {
      toolMessageIndices.push(i)
    }
  }
  const recentToolSet = new Set(toolMessageIndices.slice(-keepRecentTools))
  const compactResult = (text, isRecent) => {
    if (isRecent || text.length <= toolResultLimit) return text
    return `${text.slice(0, toolResultLimit)}\n…[较早的工具结果已压缩省略 ${text.length - toolResultLimit} 字]`
  }
  const lines = []
  const nameById = new Map()
  for (const message of allMessages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool-call' && block.id) nameById.set(String(block.id), String(block.name ?? ''))
    }
  }
  for (let messageIndex = 0; messageIndex < allMessages.length; messageIndex += 1) {
    const message = allMessages[messageIndex]
    const isRecentTool = recentToolSet.has(messageIndex)
    const role = String(message?.role ?? 'user')
    const blocks = Array.isArray(message?.content) ? message.content : [{ type: 'text', text: String(message?.content ?? '') }]
    if (role === 'system' || role === 'developer') {
      const text = blocks.map(textOf).join('').trim()
      if (text.length > 0) lines.push(`<|system|>\n${text}`)
      continue
    }
    if (role === 'tool') {
      // DSH 的持久消息是 role='tool' + 消息级 toolCallId（tool-result 块形态是旧格式）。
      // 之前只认块形态，导致工具执行完的结果根本回灌不到清言模型，模型只能继续聊天。
      const blockResults = blocks.filter(block => block?.type === 'tool-result')
      if (blockResults.length > 0) {
        for (const block of blockResults) {
          const id = String(block.toolCallId ?? '')
          const toolName = nameById.get(id)
          const head = `[TOOL_RESULT for ${id}]${toolName ? ` (${toolName})` : ''}${block.isError ? '（失败）' : ''}`
          lines.push(`${head}\n${compactResult(flattenResult(block.content), isRecentTool)}`)
        }
      } else {
        const id = String(message.toolCallId ?? message.tool_call_id ?? '')
        const toolName = nameById.get(id)
        const head = `[TOOL_RESULT for ${id}]${toolName ? ` (${toolName})` : ''}${message.isError ? '（失败）' : ''}`
        lines.push(`${head}\n${compactResult(flattenResult(blocks), isRecentTool)}`)
      }
      continue
    }
    if (role === 'assistant') {
      const parts = []
      for (const block of blocks) {
        if (!block) continue
        if (block.type === 'reasoning') continue
        if (block.type === 'tool-call') {
          const name = String(block.name ?? '')
          parts.push(`${BRACKET_OPEN}\n[call:${name}]${JSON.stringify(safeParse(block.arguments))}[/call]\n${BRACKET_CLOSE}`)
          continue
        }
        const text = textOf(block)
        if (text.length > 0) parts.push(text)
      }
      const joined = parts.join('').trim()
      if (joined.length > 0) lines.push(`<|assistant|>\n${joined}`)
      continue
    }
    for (const block of blocks) {
      if (block?.type === 'tool-result') {
        const id = String(block.toolCallId ?? '')
        const toolName = nameById.get(id)
        const head = `[TOOL_RESULT for ${id}]${toolName ? ` (${toolName})` : ''}${block.isError ? '（失败）' : ''}`
        lines.push(`${head}\n${flattenResult(block.content)}`)
      }
    }
    const text = blocks.map(textOf).join('').trim()
    if (text.length > 0) lines.push(`<|user|>\n${text}`)
  }
  return lines.join('\n\n')
}

/** 从工具列表里挑一个真实存在的工具做调用示例，避免模型照抄不存在的参数。 */
function pickExample(usable) {
  const pool = usable.filter(t => t.name !== 'workflow' && t.name !== 'run_code')
  const scored = (pool.length > 0 ? pool : usable).map(tool => {
    const props = tool.schema && typeof tool.schema === 'object' ? tool.schema.properties : undefined
    const required = Array.isArray(tool.schema?.required) ? tool.schema.required : []
    const keys = props && typeof props === 'object' ? Object.keys(props) : []
    const stringKeys = keys.filter(k => props[k]?.type === 'string')
    const score = (required.length === 1 && stringKeys.includes(required[0]) ? 2 : 0) + (stringKeys.length > 0 ? 1 : 0)
    return { tool, required, stringKeys, score }
  }).sort((a, b) => b.score - a.score)
  const best = scored[0]
  if (!best || best.score === 0) return null
  const key = best.required.find(k => best.stringKeys.includes(k)) ?? best.stringKeys[0]
  if (!key) return null
  const value = /path|file|dir/i.test(key) ? 'example.txt' : '示例值'
  return { name: best.tool.name, json: JSON.stringify({ [key]: value }) }
}

/** 工具说明书：协议块放在提示词末尾，避免被 DSH 超长 system prompt 与工具定义埋掉。 */
export function renderToolInstructions(tools, options = {}) {
  if (!Array.isArray(tools) || tools.length === 0) return ''
  const budget = Number.isFinite(options.budgetChars) ? Number(options.budgetChars) : 20_000
  const usable = []
  for (const tool of tools) {
    const name = String(tool?.name ?? tool?.function?.name ?? '')
    if (name.length === 0) continue
    usable.push({
      name,
      description: String(tool?.description ?? tool?.function?.description ?? ''),
      schema: tool?.parameters ?? tool?.input_schema ?? tool?.function?.parameters ?? {},
    })
  }
  if (usable.length === 0) return ''
  const detailed = []
  const omitted = []
  let used = 0
  for (const tool of usable) {
    const entry = `- ${tool.name}：${tool.description}\n 参数：${JSON.stringify(tool.schema)}`
    if (used + entry.length <= budget) { detailed.push(entry); used += entry.length } else omitted.push(tool.name)
  }
  // 真实 PTC-only 模式（@deepseek-ai/dsh-tool-executor-ptc）：宿主只传 run_code
  // 一个工具（或外加极少量控制工具），沙箱内全局才叫 tools。
  // 绝不能按参数名 code/script/source 猜——workflow 工具的 script 参数是多子代理
  // 编排脚本（沙箱里只有 agent()/pipeline()，根本没有 tools），误判会让模型照
  // 提示词去 workflow 里写 tools.pwsh，直接报 ReferenceError: tools is not defined。
  const runner = usable.length <= 3
    ? usable.find(tool => tool.name === 'run_code' && usable.every(t => t.name === 'run_code' || !/^(read|write|edit|bash|sh|shell|terminal)/i.test(t.name)))
    : undefined
  const ptcBlock = runner ? [
    '',
    '## 本会话是「程序化调用」模式（重要）',
    `你唯一能直接调用的工具是 ${runner.name}。想读文件、列目录、跑命令、搜索，都要在它的 code 里调用内部工具，例如：`,
    BRACKET_OPEN,
    `[call:${runner.name}]{"code":"const r = await tools.read({ file_path: 'example.txt' }); return r.lines", "description":"读取示例文件"}[/call]`,
    BRACKET_CLOSE,
    `要点：code 里用 await tools.<工具名>({{...}})；按上方 schema 填齐全部必填参数（如 description）；不要写 file://、不要假设存在列表之外的工具。`,
  ].map(s => s.replaceAll('{{...}}', '{...}')) : []
  // 工具列表里若有 workflow，额外点明它的真实定位，避免模型拿它包装普通命令。
  const hasWorkflow = usable.some(tool => tool.name === 'workflow')
  const workflowRule = hasWorkflow
    ? '7. **普通读文件、执行命令、改文件请直接调用对应工具**（如命令执行/文件读写工具），不要用 workflow 包装——workflow 的 script 沙箱里只有 agent()/pipeline() 等子代理编排函数，没有 tools 或 shell 工具，写 `await tools.xxx` 会直接报错。'
    : '7. **优先直接调用列表里的具体操作工具**（读文件/跑命令/改文件等），不要自己写脚本解释器或编造包装工具。'
  const example = pickExample(usable)
  const exampleBlock = example ? [
    '正确示例（用列表里真实存在的工具；注意参数一个都不能少）：',
    BRACKET_OPEN,
    `[call:${example.name}]${example.json}[/call]`,
    BRACKET_CLOSE,
    '',
    '常见错误（都会被判失败，不要这样写）：',
    `- 漏参数：${BRACKET_OPEN} [call:${example.name}][/call] ${BRACKET_CLOSE} ← 参数不能省`,
    `- 编造工具名：${BRACKET_OPEN} [call:open_url]{"url":"..."} [/call] ${BRACKET_CLOSE} ← 列表里没有的工具一律不能用`,
  ] : []
  const header = omitted.length > 0
    ? `## 可用工具（${detailed.length} 个完整可用；另有 ${omitted.length} 个因长度限制未展开）`
    : `## 可用工具（${detailed.length} 个）`
  const parts = [
    '## 工具调用协议（必须严格遵守）',
    '需要调用工具时，你的整条回复**只能是**下面这个块，块外不要有任何解释、思考、前后缀：',
    BRACKET_OPEN,
    '[call:工具名]{"参数名":"参数值"}[/call]',
    BRACKET_CLOSE,
    '',
    '规则：',
    '1. 工具名必须与下方列表**完全一致**（大小写敏感）；**绝不允许发明工具名**。',
    '2. **参数一个都不能少**：每个必需参数都要出现在那个单行 JSON 里；缺参数的调用必然失败。',
    '3. 不要用 markdown 代码块包裹，不要输出 JSON 数组。',
    '4. 一次调用多个工具时，每个调用各占一对 [call:…]…[/call]，放在同一个块里。',
    '5. 不需要工具时，直接正常回答，不要输出这个块。',
    '6. **你没有浏览器、联网抓取或 file:// 协议能力**；要读本地文件只能调用下面列表里的工具。',
    workflowRule,
    '',
    ...exampleBlock,
    ...ptcBlock,
    '',
    header,
    ...detailed,
  ]
  if (omitted.length > 0) parts.push('', `未展开的工具（只列名字，参数请勿猜测）：${omitted.join('、')}`)
  // 显式工具名白名单放在末尾（近因效应），降低模型编造 retrieve 之类工具名的概率。
  const whitelistNames = [...usable.map(tool => tool.name), ...omitted]
  parts.push('', `可调用工具名白名单（只能从这里面选，其他名字一律不存在）：${whitelistNames.join(', ')}`)
  parts.push('', '工具执行结果会以下面的格式回灌给你（括号里是工具名）：', '[TOOL_RESULT for 调用 id] (工具名)', '结果内容')
  return parts.join('\n')
}

export function buildRetryReminder() {
  return [
    '【上一轮你没有按协议输出】',
    '你上一条回复里没有出现工具调用块。请重新判断：',
    '- 需要工具：**只**输出 [function_calls] 块，块外一个字都不要写；',
    '- 确实不需要工具：直接给出最终答案。',
    '不要解释你为什么没有输出块，也不要复述这条提示。',
  ].join('\n')
}

export function buildFormatRetryReminder() {
  return [
    '【格式纠错：上一条工具调用块损坏、无法执行】',
    '你上一次输出的工具调用 JSON 语法不合法（常见原因：字符串内部引号未转义、块未闭合、混入了半截块），工具根本没有运行。请重新输出唯一合法的一块：',
    '- 严格格式：[function_calls] 换行 [call:工具名]{完整JSON参数}[/call] 换行 [/function_calls]，块外不要写任何解释；',
    '- JSON 字符串值内部的双引号必须写成 \\"，反斜杠路径建议直接用正斜杠（如 D:/project/src）避免转义出错；',
    '- 一次只输出一条调用，不要重复写两遍，也不要在参数值里混入 [function_calls] 等标记；',
    '- 如果上一步是查文件/跑命令，请直接调用命令执行或文件读写工具，不要用 workflow 包装。',
    '<|assistant|>',
  ].join('\n')
}

export const ACTION_INTENT_RE = /(我来|让我|我将|正在读取|正在执行|正在查询|尝试读取|尝试执行|尝试查询|准备读取|准备执行|需要先读取|下一步我|接下来我|调用工具|使用工具|无法直接读取|不能直接读取|无法访问该路径|没有权限|未开放对该|file:\/\/|open_url|联网检索|搜索引擎|我尝试通过|浏览器|web_search)/

function firstBalancedJson(raw) {
  const text = String(raw ?? '')
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

/**
 * 修掉模型最常写的坏 JSON：Windows 路径里的单反斜杠，以及「半截+完整」混排。
 *
 * 坑点（真实踩过）：`C:\test`、`C:\new`、`C:\tmp` 这类目录名开头的 `\t` `\n` `\b`
 * `\f` `\r` 都是**合法** JSON 转义，只补「非法转义」的常规修法拦不住它们——
 * JSON.parse 会把 `\test` 静默吃成 制表符+est，文件路径全歪。所以检测到
 * 「盘符+单个反斜杠」形态时，必须把**所有**单反斜杠成对化（先保护已成对的）。
 */
/**
 * 只在「值里带盘符+反斜杠」的字符串字面量内把单反斜杠成对化——路径之外的
 * 转义（如 content 里的合法 `\n`）一律不动，避免把真换行变成字面反斜杠。
 */
function doubleBackslashesInPathSpans(text) {
  return text.replace(/"(?:[^"\\]|\\.)*"/g, span => {
    if (!/[A-Za-z]:\\/.test(span)) return span
    return span
      .replace(/\\\\/g, '\u0000')
      .replace(/\\/g, '\\\\')
      .replace(/\u0000/g, '\\\\')
  })
}

/** 判断位置 q 的 `"` 是否真是 JSON 字符串值的结束引号（而不是值内部未转义的引号）。 */
function isValueClosingQuote(text, q) {
  let j = q + 1
  while (j < text.length && /\s/.test(text[j])) j += 1
  if (j >= text.length) return true
  if (text[j] === '}') {
    // 值后紧跟 } 时，要求 } 之后只剩协议收尾标记/空白（或嵌套对象收尾 }）。
    const rest = text.slice(j + 1).replace(/\[(?:\/(call|function_calls)|function_calls)\]/g, '').replace(/[\s}]/g, '')
    return rest === ''
  }
  if (text[j] === ',') {
    // 值后紧跟 , 时，要求逗号后是一个带引号的 JSON key + ":"；
    // 这样 script 代码里的 `command: "..."`（裸 key）不会误判为结束。
    let k = j + 1
    while (k < text.length && /\s/.test(text[k])) k += 1
    if (text[k] !== '"') return false
    let keyEnd = k + 1
    while (keyEnd < text.length && (text[keyEnd] !== '"' || text[keyEnd - 1] === '\\')) keyEnd += 1
    let c = keyEnd + 1
    while (c < text.length && /\s/.test(text[c])) c += 1
    return text[c] === ':'
  }
  return false
}

/** 宽松字符串解码：补转内部双引号，必要时把单反斜杠成对化保护 Windows 路径。 */
function decodeLooseString(inner) {
  // 去掉尾部粘连的协议标记
  const cleaned = inner.replace(/\s*\[(?:\/(call|function_calls)|function_calls)\][\s\S]*$/, '')
  let qs = ''
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]
    if (ch === '\\') {
      if (i + 1 < cleaned.length) { qs += ch + cleaned[i + 1]; i += 1 } else { qs += '\\\\' }
      continue
    }
    if (ch === '\n') { qs += '\\n'; continue }
    if (ch === '\r') { qs += '\\r'; continue }
    if (ch === '\t') { qs += '\\t'; continue }
    if (ch.charCodeAt(0) < 0x20) { qs += `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`; continue }
    qs += ch === '"' ? '\\"' : ch
  }
  const doubleSingles = (str) => {
    let out = ''
    for (let i = 0; i < str.length; i++) {
      if (str[i] === '\\') {
        if (i + 1 < str.length && (str[i + 1] === '\\' || str[i + 1] === '"')) { out += str[i] + str[i + 1]; i += 1 }
        else out += '\\\\'
      } else out += str[i]
    }
    return out
  }
  const candidates = /[A-Za-z]:\\/.test(cleaned) ? [doubleSingles(qs), qs] : [qs, doubleSingles(qs)]
  for (const cand of candidates) {
    try {
      const v = JSON.parse(`"${cand}"`)
      if (typeof v === 'string') return v
    } catch { /* 下一候选 */ }
  }
  return null
}

/**
 * 宽松对象解析器：按 `key: value` 逐项扫，字符串值用「结束引号判定」找真结尾，
 * 专门救 script/command/code 里塞了未转义双引号 + Windows 路径单反斜杠的输出。
 */
function parseLooseArgsObject(raw) {
  const text = String(raw ?? '')
  const start = text.indexOf('{')
  if (start < 0) return null
  const out = {}
  let i = start + 1
  let guard = 0
  while (i < text.length && guard < 200) {
    guard += 1
    while (i < text.length && /[\s,]/.test(text[i])) i += 1
    if (i >= text.length || text[i] === '}') break
    let key = ''
    if (text[i] === '"') {
      const kStart = ++i
      while (i < text.length && (text[i] !== '"' || text[i - 1] === '\\')) i += 1
      key = text.slice(kStart, i).replace(/^.*["}]\s*/, '')
      i += 1
    } else {
      const colonAt = text.indexOf(':', i)
      if (colonAt < 0) break
      key = text.slice(i, colonAt).trim().replace(/^.*[^A-Za-z0-9_$]/, '')
      i = colonAt
    }
    while (i < text.length && /\s/.test(text[i])) i += 1
    if (text[i] !== ':') break
    i += 1
    while (i < text.length && /\s/.test(text[i])) i += 1
    if (i >= text.length || key === '') break
    if (text[i] === '"') {
      const vStart = i + 1
      let q = vStart
      while (q < text.length) {
        if (text[q] === '\\') { q += 2; continue }
        if (text[q] === '"' && isValueClosingQuote(text, q)) break
        q += 1
      }
      const val = decodeLooseString(text.slice(vStart, q))
      if (val !== null) out[key] = val
      i = q + 1
    } else {
      // 非字符串值（嵌套对象/数组/数字/布尔）：按括号深度找顶层逗号或收尾 }
      const vStart = i
      let depth = 0
      let inStr = false
      while (i < text.length) {
        const ch = text[i]
        if (inStr) {
          if (ch === '\\') i += 2
          else { if (ch === '"') inStr = false; i += 1 }
          continue
        }
        if (ch === '"') { inStr = true; i += 1; continue }
        if (ch === '{' || ch === '[') depth += 1
        else if (ch === '}' || ch === ']') {
          if (depth === 0) break
          depth -= 1
        } else if (ch === ',' && depth === 0) break
        i += 1
      }
      const rawVal = text.slice(vStart, i).trim()
      try { out[key] = JSON.parse(rawVal) } catch { /* 忽略坏值 */ }
    }
  }
  return Object.keys(out).length > 0 ? JSON.stringify(out) : null
}

function repairJsonArguments(raw) {
  const text = String(raw ?? '').trim()
  if (text.length === 0) return null
  const candidates = []
  // 模型把 Windows 路径写成单反斜杠（如 "C:\Program files\x"，\P 无害但
  // "C:\test" 里 \t 合法却语义错误）：对含盘符路径的字符串字面量做定向成对化。
  // 先于原样候选尝试——否则 "C:\test" 会先被「合法地」解析成 制表符+est 而蒙混过关。
  const pathFixed = doubleBackslashesInPathSpans(text)
  if (pathFixed !== text) {
    candidates.push(pathFixed, firstBalancedJson(pathFixed) ?? '')
  }
  candidates.push(
    text,
    firstBalancedJson(text) ?? '',
  )
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.length === 0) continue
    try {
      const parsed = JSON.parse(candidate)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return JSON.stringify(parsed)
    } catch { /* 试下一个候选 */ }
  }
  // 严格 JSON 都失败：走宽松逐键解析（处理未转义内部双引号、粘连协议标记）。
  const loose = parseLooseArgsObject(text) ?? parseLooseArgsObject(pathFixed)
  if (loose !== null) return loose
  for (const candidate of [text.replace(/\\(?![\\"/bfnrtu])/g, '\\\\')]) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return JSON.stringify(parsed)
    } catch { /* 全部失败 */ }
  }
  return null
}

export function salvagePartialCall(raw) {
  const text = String(raw ?? '')
  const matches = [...text.matchAll(/\[call:\s*([^\]\n]+?)\s*\]/g)]
  const last = matches[matches.length - 1]
  if (!last) return null
  const name = last[1].trim()
  if (name.length === 0) return null
  const from = last.index + last[0].length
  const closeAt = text.indexOf('[/call]', from)
  const args = repairJsonArguments(closeAt >= 0 ? text.slice(from, closeAt) : text.slice(from))
  if (args === null) return null
  return [{ id: `call_${Math.random().toString(36).slice(2, 10)}`, name, arguments: args }]
}

function dedupeCalls(calls) {
  const seen = new Set()
  const out = []
  for (const call of calls) {
    // 按名字 + 解析后的参数去重：模型自纠错重发的同一调用只保留一条。
    let normalized = call.arguments
    try { normalized = JSON.stringify(JSON.parse(call.arguments)) } catch { /* 保持原样 */ }
    const key = `${call.name}\u0000${normalized}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(call)
  }
  return out
}

/**
 * 解析工具调用信封；解析失败返回 null（调用方绝不把协议原文上屏）。
 * 关键原则：**按每个 [call:...] 起点切独立分段**，各自在自己的 [/call]（或下一个
 * [call: 起点）之前取参数——前一个调用残缺/漏闭合时，绝不会把下一个完整调用吞进
 * 同一个正则匹配里拼成巨型坏 JSON（真实事故：两连发 workflow 解析失败整段泄漏上屏）。
 */
export function parseToolCalls(raw) {
  const text = String(raw ?? '')
  if (text.trim().length === 0) return null
  const calls = []
  const headers = [...text.matchAll(/\[call:\s*([^\]\n]+?)\s*\]/g)]
  for (let i = 0; i < headers.length; i++) {
    const h = headers[i]
    const name = h[1].trim()
    if (name.length === 0) continue
    const from = h.index + h[0].length
    const segEnd = i + 1 < headers.length ? headers[i + 1].index : text.length
    const closeIdx = text.indexOf('[/call]', from)
    const end = closeIdx >= 0 && closeIdx < segEnd ? closeIdx : segEnd
    const payload = text.slice(from, end)
    // 显式 [call:name][/call] 是合法的无参调用；其余修不好的一律跳过（不发空参数）。
    const trimmedPayload = payload.trim()
    const arguments_ = trimmedPayload === '' ? '{}' : repairJsonArguments(payload)
    if (arguments_ === null) continue
    calls.push({ id: `call_${Math.random().toString(36).slice(2, 10)}`, name, arguments: arguments_ })
  }
  if (calls.length > 0) return dedupeCalls(calls)
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  const body = start >= 0 && end > start ? text.slice(start, end + 1) : text.trim()
  let parsed
  try { parsed = JSON.parse(body) } catch { return null }
  if (!Array.isArray(parsed)) return null
  for (const item of parsed) {
    const name = String(item?.name ?? item?.tool ?? '')
    if (name.length === 0) continue
    const args = item?.arguments ?? item?.parameters ?? {}
    calls.push({ id: `call_${Math.random().toString(36).slice(2, 10)}`, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) })
  }
  return calls.length > 0 ? dedupeCalls(calls) : null
}

function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length / 3.2)
}

/** 符合 DSH llm seam 契约的适配器。 */
export class GlmWebAdapter {
  // DSH 的全套工具（文件编辑、命令执行、浏览器、设备控制）schema 很大，
  // 2 万字符会把一半工具截成「只列名字」——模型不知道参数就调不动，
  // 只能退化成纯聊天。6 万字符 ≈ 2 万 token，远小于 128k 窗口，安全。
  constructor({ client, getRefreshToken, toolPromptBudget = 60_000, maxToolRounds = 30, logger, fetchImpl = fetch, catalogTtlMs = CATALOG_TTL_MS } = {}) {
    this.client = client
    this.getRefreshToken = getRefreshToken
    this.toolPromptBudget = toolPromptBudget
    this.maxToolRounds = maxToolRounds
    this.logger = logger ?? console
    this.fetchImpl = fetchImpl
    this.catalogTtlMs = catalogTtlMs
    this.catalogCache = null
  }

  providerInfo() {
    return { id: GLM_WEB_PROVIDER, name: '智谱清言 网页版（积分）' }
  }

  providerRetryPolicy() {
    return undefined
  }

  /** 同步计价：缺了它会在上下文压缩阶段抛 TypeError（见 image-pricing.js）。 */
  imageRequestPricing() {
    return FALLBACK_IMAGE_PRICING
  }

  /**
   * 线上模型目录，带 TTL 缓存；拉取失败时退回内置兜底清单，
   * 绝不因为目录接口抖动把整个渠道打掉。
   */
  async catalog(options = {}) {
    if (options.refresh !== true && this.catalogCache !== null
      && Date.now() - this.catalogCache.at < this.catalogTtlMs) {
      return this.catalogCache
    }
    let models = GLM_WEB_MODELS
    let defaultModel = ''
    let source = 'fallback'
    try {
      const credential = await this.getRefreshToken?.(options.signal)
      if (credential && this.client?.accessTokenFor) {
        const token = await this.client.accessTokenFor(credential, options.signal)
        const result = await fetchAvailableModels({
          accessToken: token.accessToken,
          fetchImpl: this.fetchImpl,
          signal: options.signal,
        })
        models = mergeModelCatalog(result.models, result.defaultModel)
        defaultModel = result.defaultModel
        source = 'upstream'
      }
    } catch (error) {
      this.logger?.warn?.(`dsh-codearts-checkin: 清言模型目录读取失败，使用内置兜底清单：${error?.message ?? error}`)
    }
    const entry = { at: Date.now(), models, defaultModel, source }
    this.catalogCache = entry
    return entry
  }

  async findSpec(model, options = {}) {
    const { models } = await this.catalog(options)
    return resolveSpec(model, models)
  }

  async listModels(provider) {
    const { models } = await this.catalog()
    return models.map(spec => modelInfoFor(spec, provider ?? GLM_WEB_PROVIDER, spec.id))
  }

  async resolveModel(provider, model) {
    const requested = String(model ?? '')
    return resolvedModelInfo(await this.findSpec(requested), requested, provider ?? GLM_WEB_PROVIDER)
  }

  async prepareCall(provider, model) {
    const requested = String(model ?? '')
    const info = resolvedModelInfo(await this.findSpec(requested), requested, provider ?? GLM_WEB_PROVIDER)
    return { model: info, stream: options => this.stream(options) }
  }

  async *stream(options) {
    const refreshToken = await this.getRefreshToken(options?.signal)
    const spec = await this.findSpec(options?.model)
    const reasoningEffort = mapReasoningEffort(spec, options?.reasoningEffort)
    const messages = options?.messages ?? []
    const tools = Array.isArray(options?.tools) ? options.tools : []
    const transcript = renderTranscript(messages)
    // 宿主 system prompt（agent 行为、工具使用策略、工作目录等）必须随请求带上：
    // 网页端没有原生 system 通道，只能拼进转写文本，否则模型拿到的只有工具 schema，
    // 缺少「你是能执行操作的 agent」这层语境，就会退化成普通网页聊天。
    const systemText = typeof options?.system === 'string'
      ? options.system
      : Array.isArray(options?.system)
        ? options.system.map(item => (typeof item === 'string' ? item : String(item?.text ?? ''))).join('\n')
        : ''
    const systemSection = systemText.trim().length > 0 ? `<|system|>\n${systemText.trim()}\n\n` : ''
    const baseContext = `${systemSection}${transcript}`
    const instructions = renderToolInstructions(tools, { budgetChars: this.toolPromptBudget })
    const frameHead = '【对话记录】下面是你（assistant）与用户的完整对话，请**接着最后一条继续**作答；不要复述、评论或分析这段记录本身。'
    const frameTail = [
      '<|assistant|>',
      '（现在轮到你。要求：需要工具就按上面的协议输出调用块；否则只输出给用户的最终答案。）',
      '（禁止旁白与自述推理：不要写"我接下来要…""The conversation shows…"这类句子，不要分析这段记录；用用户使用的语言回答。）',
    ].join('\n')
    const prompt = instructions.length > 0
      ? `${frameHead}\n\n${baseContext}\n\n${instructions}\n\n${frameTail}`
      : `${frameHead}\n\n${baseContext}\n\n${frameTail}`
    // 工具轮次上限：同一轮对话里工具结果回灌超过阈值后，不再允许继续无意义循环调用。
    const toolRoundCount = messages.filter(m => m?.role === 'tool' || (Array.isArray(m?.content) && m.content.some(b => b?.type === 'tool-result'))).length
    const maxToolRounds = Number.isFinite(this.maxToolRounds) ? this.maxToolRounds : 30
    const roundCapNotice = toolRoundCount >= maxToolRounds
      ? `\n\n【轮次提醒】本轮已执行 ${toolRoundCount} 次工具调用，达到上限。请基于已有信息直接给出最终结论，不要再调用工具。`
      : ''
    const finalPrompt = `${prompt}${roundCapNotice}`
    if (!refreshToken) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: '未配置清言登录态：把 chatglm_refresh_token 写进 ~/.dsh/storages/glm-web/token.txt（或通过 /api/codearts-checkin/glm-web/token 设置）',
            code: 'MISSING_CREDENTIAL',
          },
        },
      }
      return
    }
    // 消耗积分的 Agent / 任务模式：清言云端沙箱自行执行工具并给出结果。
    // 工具在清言侧闭环（Bash/Read/Write 等），因此这里不把工具调用抛给 DSH，
    // 而是流式透出文本与思考，finish=stop，并在末尾注明本轮积分消耗。
    if (spec.agentMode) {
      const lastUser = [...messages].reverse().find(m => m?.role === 'user')
      const lastUserText = Array.isArray(lastUser?.content)
        ? lastUser.content.map(b => (b?.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('')
        : String(lastUser?.content ?? '')
      const agentPrompt = [
        systemText.trim() !== '' ? `【系统设定】\n${systemText.trim()}` : '',
        `用户请求：${lastUserText || prompt}`,
        '（如需执行命令或读写文件，请直接使用你自己的工具完成；用中文给出最终结果。）',
      ].filter(Boolean).join('\n\n')
      let textOut = ''
      let reasoningOut = ''
      let textIndex = -1
      let reasoningIndex = -1
      let textOpened = false
      let reasoningOpened = false
      let creditUsed
      try {
        const chatFn = this.client?.agentChat?.bind(this.client)
        if (typeof chatFn !== 'function') {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: '客户端不支持 Agent 模式调用', code: 'NOT_IMPLEMENTED' } } }
          return
        }
        for await (const event of chatFn({
          credential: refreshToken,
          assistantId: spec.assistantId,
          chatMode: spec.chatMode,
          selectedModel: spec.selectedModel,
          reasoningEffort: spec.agentMode === 'task' ? 'high' : (reasoningEffort === '' ? 'thinking' : reasoningEffort),
          prompt: agentPrompt,
          signal: options?.signal,
        })) {
          if (event.kind === 'reasoning' && event.delta) {
            if (!reasoningOpened) { reasoningIndex = textIndex === -1 ? 0 : 1; reasoningOpened = true; yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' } }
            reasoningOut += event.delta
            yield { type: 'reasoning-delta', index: reasoningIndex, text: event.delta }
          } else if (event.kind === 'text' && event.delta) {
            if (!textOpened) { textIndex = reasoningOpened ? 1 : 0; textOpened = true; yield { type: 'block-start', index: textIndex, blockType: 'text' } }
            textOut += event.delta
            yield { type: 'text-delta', index: textIndex, text: event.delta }
          } else if (event.kind === 'done') {
            if (typeof event.creditUsed === 'number') creditUsed = event.creditUsed
          }
        }
      } catch (error) {
        if (textOpened) yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textOut } }
        if (reasoningOpened) yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningOut } }
        const code = error?.code === 'AUTH' ? 'AUTH' : error?.code === 'RATE_LIMIT' ? 'RATE_LIMIT' : error?.code === 'TRANSPORT' ? 'TRANSPORT' : 'SERVER'
        this.logger?.warn?.(`dsh-codearts-checkin: 清言 ${spec.agentMode} 模式调用失败：${error?.message ?? error}`)
        yield { type: 'finish', reason: { kind: 'error', failure: { message: String(error?.message ?? error), code } } }
        return
      }
      if (reasoningOpened) yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningOut } }
      if (creditUsed !== undefined) {
        const notice = `\n\n> 本轮清言 Agent 模式积分消耗：${creditUsed}（在清言云端沙箱执行，非本机操作）`
        if (!textOpened) { textIndex = reasoningOpened ? 1 : 0; textOpened = true; yield { type: 'block-start', index: textIndex, blockType: 'text' } }
        textOut += notice
        yield { type: 'text-delta', index: textIndex, text: notice }
      }
      if (textOpened) yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textOut } }
      if (textOut.trim() === '' && reasoningOut.trim() === '') {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: '清言 Agent 模式没有返回内容（可能积分不足或任务超时）', code: 'EMPTY_RESPONSE' } } }
        return
      }
      yield {
        type: 'usage',
        usage: {
          inputTokens: estimateTokens(agentPrompt.length),
          outputTokens: estimateTokens(textOut + reasoningOut),
          ...(reasoningOut.length > 0 ? { reasoningTokens: estimateTokens(reasoningOut) } : {}),
        },
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (prompt.trim().length === 0) {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '没有可发送的内容', code: 'EMPTY_REQUEST' } } }
      return
    }

    let nextIndex = 0
    async function* streamPass(promptText, passOptions = {}) {
      let textBlock = null
      let reasoningBlock = null
      let buffer = ''
      let toolMode = false
      let activeCloser = BRACKET_CLOSE
      let toolRaw = ''
      let textStarted = false
      let reasoningStarted = false
      let toolCallsInPass = 0
      let brokenEnvelope = false
      const suppressText = passOptions.silentText === true
      const openText = () => {
        if (textBlock === null) textBlock = { index: nextIndex++, text: '' }
        return textBlock
      }
      const openReasoning = () => {
        if (reasoningBlock === null) reasoningBlock = { index: nextIndex++, text: '' }
        return reasoningBlock
      }
      function* emitText(chunk) {
        if (chunk.length === 0 || suppressText) return
        const block = openText()
        if (!textStarted) { textStarted = true; yield { type: 'block-start', index: block.index, blockType: 'text' } }
        block.text += chunk
        yield { type: 'text-delta', index: block.index, text: chunk }
      }

      for await (const event of this.client.chat({
        credential: refreshToken,
        assistantId: spec.assistantId,
        chatMode: spec.chatMode,
        selectedModel: spec.selectedModel,
        reasoningEffort,
        prompt: promptText,
        signal: options?.signal,
      })) {
        if (event.kind === 'reasoning') {
          if (toolMode) continue
          const block = openReasoning()
          if (!reasoningStarted) { reasoningStarted = true; yield { type: 'block-start', index: block.index, blockType: 'reasoning' } }
          block.text += event.delta
          // DSH 的 StreamChunk 契约：reasoning 块增量必须用 reasoning-delta
          // （用 text-delta 会被装配器当成 text 块，导致思考内容与正文混在一起）。
          yield { type: 'reasoning-delta', index: block.index, text: event.delta }
          continue
        }
        if (event.kind !== 'text') continue
        buffer += event.delta
        if (!toolMode) {
          let openerAt = -1
          let matchedOpener = ''
          for (const marker of OPENERS) {
            const at = buffer.indexOf(marker)
            if (at >= 0 && (openerAt === -1 || at < openerAt)) { openerAt = at; matchedOpener = marker }
          }
          if (openerAt >= 0) {
            yield* emitText(buffer.slice(0, openerAt))
            // 裸 [call: 被当作起点时保留 '[call:' 本身，否则解析器看不到调用名。
            buffer = matchedOpener === '[call:' ? buffer.slice(openerAt) : buffer.slice(openerAt + matchedOpener.length)
            toolMode = true
            activeCloser = CLOSER_FOR.get(matchedOpener) ?? BRACKET_CLOSE
            toolRaw = ''
          } else if (buffer.length > MAX_OPENER_LEN) {
            const safeLength = buffer.length - (MAX_OPENER_LEN - 1)
            yield* emitText(buffer.slice(0, safeLength))
            buffer = buffer.slice(safeLength)
          }
        }
        if (toolMode) { toolRaw += buffer; buffer = '' }
      }
      if (!toolMode) yield* emitText(buffer)
      if (toolMode) {
        // 只在外层闭合标签 [/function_calls] 处截尾（避免把块后说明文字带进参数）；
        // 不要用 [/call] 截尾——同批多个调用之间也隔着 [/call]，截了会丢后面的调用。
        const outerClose = toolRaw.indexOf(activeCloser === BRACKET_CLOSE || activeCloser === LEGACY_CLOSE ? activeCloser : BRACKET_CLOSE)
        const rawForParse = outerClose >= 0 ? toolRaw.slice(0, outerClose) : toolRaw
        const calls = parseToolCalls(rawForParse)
        if (calls !== null && calls.length > 0) {
          for (const call of calls) {
            toolCallsInPass += 1
            const index = nextIndex++
            yield { type: 'block-start', index, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments }
            yield { type: 'block-end', index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments } }
          }
        } else {
          // 铁律：[function_calls]/[call:] 是内部协议标记，解析失败**绝不 emitText 上屏**。
          // 标记 brokenEnvelope 交给外层做一次纠错重试；重试仍失败只给干净的中文提示。
          brokenEnvelope = true
          this.logger?.warn?.('dsh-codearts-checkin: 清言工具块解析失败（已拦截，不泄漏协议原文到正文）')
        }
      }
      if (reasoningBlock !== null && reasoningStarted) {
        yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: reasoningBlock.text } }
      }
      if (textBlock !== null && textStarted) {
        yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } }
      }
      return { text: textBlock?.text ?? '', reasoning: reasoningBlock?.text ?? '', toolCalls: toolCallsInPass, brokenEnvelope }
    }

    let totalText = ''
    let totalReasoning = ''
    let toolCallCount = 0
    const inputChars = prompt.length
    const emitNotice = function* (message) {
      const index = nextIndex++
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text: message }
      yield { type: 'block-end', index, block: { type: 'text', text: message } }
      totalText += message
    }
    try {
      const first = yield* streamPass.call(this, finalPrompt)
      totalText += first.text
      totalReasoning += first.reasoning
      toolCallCount += first.toolCalls
      // 只在「模型明显想做事却没按协议输出」时才重试。
      // 纯文本回答（例如「1+1=2」）不需要重试：无条件重试会白调一次清言，
      // 既烧积分又让 usage 虚高（实测 tools 非空时 2 次调用）。
      const looksLikeAction = ACTION_INTENT_RE.test(first.text)
      if (tools.length > 0 && first.toolCalls === 0
        && (first.brokenEnvelope || looksLikeAction)
        && options?.__retried !== true) {
        if (first.brokenEnvelope) {
          this.logger?.info?.('dsh-codearts-checkin: 清言工具信封损坏，追加一次格式纠错重试')
          // 纠错重试本身也不再可能泄漏协议原文（streamPass 已硬拦截），所以不静默正文：
          // 模型若在重试里直接给了正常文字答案，也能正常展示给用户。
          const second = yield* streamPass.call(this, `${buildFormatRetryReminder()}\n\n${baseContext}\n\n${instructions}`, { silentText: false })
          totalReasoning += second.reasoning
          toolCallCount += second.toolCalls
          if (second.toolCalls > 0) {
            // 纠错成功发出工具调用：正文保持干净（若第一 pass 有前导说明则已包含在 totalText）。
          } else if (second.text.length > 0) {
            totalText += second.text
          } else if (first.text.trim().length === 0) {
            yield* emitNotice('刚才的工具调用指令格式不完整，未能执行成功。请回复「重试」或重新说一下要做什么，我会重新执行。')
          }
        } else {
          this.logger?.info?.('dsh-codearts-checkin: 清言首轮未按协议调用工具，追加一次严格重试')
          const second = yield* streamPass.call(this, `${buildRetryReminder()}\n\n${baseContext}\n\n${instructions}`, { silentText: true })
          totalText += second.text
          totalReasoning += second.reasoning
          toolCallCount += second.toolCalls
        }
      }
    } catch (error) {
      const code = error?.code === 'AUTH' ? 'AUTH'
        : error?.code === 'RATE_LIMIT' ? 'RATE_LIMIT'
          : error?.code === 'TRANSPORT' ? 'TRANSPORT' : 'SERVER'
      this.logger?.warn?.(`dsh-codearts-checkin: 清言网页渠道调用失败：${error?.message ?? error}`)
      yield { type: 'finish', reason: { kind: 'error', failure: { message: String(error?.message ?? error), code } } }
      return
    }
    if (totalText.length === 0 && toolCallCount === 0) {
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { message: '清言本轮没有返回任何内容（可能被风控或截断），可直接重试', code: 'EMPTY_RESPONSE' } },
      }
      return
    }
    yield {
      type: 'usage',
      usage: {
        inputTokens: estimateTokens(inputChars),
        outputTokens: estimateTokens(totalText + totalReasoning),
        ...(totalReasoning.length > 0 ? { reasoningTokens: estimateTokens(totalReasoning) } : {}),
      },
    }
    yield { type: 'finish', reason: { kind: toolCallCount > 0 ? 'tool-calls' : 'stop' } }
  }
}

/** 诊断自检：只在用户显式调用 POST /glm-web/probe 时发真实请求，不回显凭据。 */
export async function probeGlmWebChat({ credential, model = 'glm-web/chat', client, prompt = 'Reply with exactly: pong', signal } = {}) {
  const spec = resolveSpec(model)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
  const onAbort = () => ctrl.abort()
  signal?.addEventListener?.('abort', onAbort, { once: true })
  try {
    let answer = ''
    for await (const event of client.chat({
      credential,
      assistantId: spec.assistantId,
      chatMode: spec.chatMode,
      selectedModel: spec.selectedModel,
      reasoningEffort: mapReasoningEffort(spec, ''),
      prompt,
      signal: ctrl.signal,
    })) {
      if (event.kind === 'text') answer += event.delta
      if (event.kind === 'reasoning') answer += event.delta
    }
    return { ok: true, model: spec.id, answer: answer.trim().slice(0, 200) }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

// ── 微信扫码登录：引擎侧直连微信 OAuth + 清言换 token ─────────────────────
// 抓包自 chatglm.cn 登录弹窗：页面注入微信开放平台 qrconnect 二维码（appid
// wx7b19c27985d99d60，redirect_uri 指向站内中转页），用户在微信里确认后，
// 前端拿 code POST /chatglm/user-api/user/auth_code_login 换双 token。
// 这里把整条链路搬进引擎：自己生成二维码（图片直接内嵌到设置页，手机端
// 长按即可识别）、自己长轮询 code、自己换 token——**不依赖系统浏览器，
// 不需要手动粘贴**，手机 DSH Go 与 PC 同一套流程。
// 微信长轮询端点返回的是 JS 赋值文本（window.wx_errcode=408;window.wx_code=''），
// 状态码：408 等待扫码 / 404 已扫码待确认 / 405 已确认（带 code）/ 402 过期 / 403 取消。

const WECHAT_APP_ID = 'wx7b19c27985d99d60'
const WECHAT_REDIRECT_URI = 'https://chatglm.cn/WeChatLoginTransit'
const WECHAT_QR_PAGE_URL = 'https://open.weixin.qq.com/connect/qrconnect'
const WECHAT_QR_IMAGE_URL = 'https://open.weixin.qq.com/connect/qrcode'
const WECHAT_QR_POLL_URL = 'https://lp.open.weixin.qq.com/connect/l/qrconnect'
/** 扫码会话有效期：微信二维码本身约 100 秒过期，留足重新生成的余量。 */
export const WECHAT_QR_SESSION_TTL_MS = 5 * 60_000

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 生成扫码登录会话：返回二维码图片（data URL）与轮询所需的 uuid。 */
export async function startWechatQrLogin({ fetchImpl = fetch, signal, state } = {}) {
  const loginState = typeof state === 'string' && state !== ''
    ? state
    : `glmqr${Date.now().toString(36)}${randomUUID().replaceAll('-', '').slice(0, 10)}`
  const pageUrl = `${WECHAT_QR_PAGE_URL}?appid=${WECHAT_APP_ID}&scope=snsapi_login`
    + `&redirect_uri=${encodeURIComponent(WECHAT_REDIRECT_URI)}`
    + `&state=${encodeURIComponent(loginState)}&login_type=jssdk&self_redirect=true`
  const pageRes = await fetchImpl(pageUrl, {
    headers: { 'User-Agent': DESKTOP_UA, Referer: `${ORIGIN}/` },
    signal,
  })
  if (!pageRes.ok) {
    throw new GlmWebError(`获取微信登录二维码失败（HTTP ${pageRes.status}）`, 'TRANSPORT')
  }
  const html = await pageRes.text()
  const uuid = /uuid=([A-Za-z0-9_-]+)/.exec(html)?.[1]
    ?? /"uuid"\s*:\s*"([A-Za-z0-9_-]+)"/.exec(html)?.[1]
  if (!uuid) {
    throw new GlmWebError('微信登录页解析不出 uuid（微信侧页面可能改版，请改用浏览器登录）', 'PROTOCOL')
  }
  const imgRes = await fetchImpl(`${WECHAT_QR_IMAGE_URL}/${uuid}`, {
    headers: { 'User-Agent': DESKTOP_UA, Referer: pageUrl },
    signal,
  })
  if (!imgRes.ok) {
    throw new GlmWebError(`下载微信登录二维码图片失败（HTTP ${imgRes.status}）`, 'TRANSPORT')
  }
  const buffer = Buffer.from(await imgRes.arrayBuffer())
  const mime = (imgRes.headers.get('content-type') ?? 'image/jpeg').split(';')[0].trim()
  return {
    uuid,
    state: loginState,
    qrDataUrl: `data:${mime};base64,${buffer.toString('base64')}`,
    startedAt: Date.now(),
  }
}

/**
 * 长轮询一次扫码状态。返回：
 *   { status: 'waiting' | 'scanned' | 'expired' } —— 继续轮询 / 需重新生成
 *   { status: 'success', refreshToken, accessToken, account } —— 换 token 完成
 *   { status: 'cancelled' } —— 用户在微信里取消
 * 长轮询本身最多挂约 25 秒，这里用 timeoutMs 兜底防挂死。
 */
export async function pollWechatQrLogin({ uuid, client, fetchImpl = fetch, signal, timeoutMs = 28_000 } = {}) {
  const impl = fetchImpl ?? client?.fetchImpl ?? fetch
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  const onAbort = () => ctrl.abort()
  signal?.addEventListener?.('abort', onAbort, { once: true })
  try {
    const pollRes = await impl(`${WECHAT_QR_POLL_URL}?uuid=${encodeURIComponent(uuid)}`, {
      headers: { 'User-Agent': DESKTOP_UA, Referer: 'https://open.weixin.qq.com/' },
      signal: ctrl.signal,
    })
    const text = await pollRes.text()
    const errcode = Number(/wx_errcode\s*=\s*'?(\d+)/.exec(text)?.[1])
    const code = /wx_code\s*=\s*'([^']*)'/.exec(text)?.[1] ?? ''
    if (errcode === 405 && code !== '') {
      const exchanged = await exchangeWechatQrCode({ code, client, fetchImpl: impl, signal })
      return { status: 'success', ...exchanged }
    }
    if (errcode === 404) return { status: 'scanned', message: '已扫码，请在手机上确认登录' }
    if (errcode === 402 || errcode === 409) return { status: 'expired', message: '二维码已过期，请重新生成' }
    if (errcode === 403) return { status: 'cancelled', message: '已取消登录' }
    return { status: 'waiting' }
  } catch (error) {
    if (signal?.aborted || ctrl.signal.aborted) return { status: 'waiting' }
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

/** 用扫码确认后的 code 换清言双 token（对应前端 auth_code_login）。 */
async function exchangeWechatQrCode({ code, client, fetchImpl, signal }) {
  const res = await fetchImpl(`${ORIGIN}/chatglm/user-api/user/auth_code_login`, {
    method: 'POST',
    headers: assertHeaderSafe({
      ...fakeHeaders(),
      Accept: 'application/json, text/plain, */*',
      Referer: `${ORIGIN}/`,
      ...signHeaders(randomUUID()),
    }),
    body: JSON.stringify({ login_code: code }),
    signal,
  })
  const text = await res.text().catch(() => '')
  let payload = {}
  try { payload = text === '' ? {} : JSON.parse(text) } catch { payload = {} }
  const status = Number(payload?.status ?? 0)
  if (res.status === 401 || res.status === 403 || [40001, 40003, 40103].includes(status)) {
    throw new GlmWebError('微信登录换 token 被拒（登录态或风控异常），请重试或改用浏览器登录', 'AUTH')
  }
  if (status !== 0) {
    throw new GlmWebError(`微信登录换 token 失败：${payload?.message ?? payload?.msg ?? `status=${status}`}`, 'PROTOCOL')
  }
  const result = payload?.result ?? payload
  const refreshToken = String(result?.refresh_token ?? result?.refreshToken ?? '').trim()
  const accessToken = String(result?.access_token ?? result?.accessToken ?? '').trim()
  // 先判访客再判形态：访客令牌格式上完全合法（looksLikeCredential 会放行），
  // 只有 isGuestCredential 能识别，判反了会把「访客态」误报成「无效凭据」。
  if (isGuestCredential(refreshToken)) {
    throw new GlmWebError('微信扫码返回了访客登录态，未绑定真实账号；请先在微信里完成账号绑定或改用手机号验证码/浏览器登录', 'PROTOCOL')
  }
  if (!looksLikeCredential(refreshToken)) {
    throw new GlmWebError('微信登录返回的凭据不是有效的登录态，请重试', 'PROTOCOL')
  }
  // 顺手取账号资料：设置页要显示「哪个号登录成功了」。
  let account
  try {
    const infoRes = await glmJsonRequest({
      accessToken: accessToken || refreshToken,
      method: 'GET', path: PATHS.userInfo, fetchImpl, signal,
    })
    account = parseGlmWebProfile(infoRes)
  } catch { /* 资料拿不到不影响登录，稍后状态页会再取 */ }
  return { refreshToken, accessToken: accessToken || undefined, ...(account === undefined ? {} : { account }) }
}
