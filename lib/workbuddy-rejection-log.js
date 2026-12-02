/**
 * WorkBuddy 被拒请求落盘 + 离线定位（v0.9.8）
 *
 * 参考 dsh-get-it-for-free 的 buddy-http.log：11128 在本地用合成请求复现不出来，
 * 只能在真实失败时把「净化后实际发出去的 body」写下来，事后离线找触发短语。
 *
 * 约束（与用户约定一致）：
 * - **默认关闭**。日志含对话正文，属于本机排障材料；要用必须显式打开
 *   `DSH_CODEARTS_WB_REJECTION_DUMP=1` 后重启 DSH。
 * - 只记被拒响应（11128 / 11140 / 6004 / unapproved channel / request illegal）；
 *   成功请求一个字节都不写。
 * - Authorization / Cookie / token 类头一律打码；只保留上游响应白名单头。
 * - 单文件超过 8MB 轮转成 `.1`，单条 body 最多 200KB、响应最多 4KB。
 * - 任何落盘异常静默吞掉，绝不影响正在进行的对话。
 *
 * 手机端：`DSH_HOME` 优先，否则用 `os.homedir()/.dsh`，与 install-phone.mjs 的
 * 安装位置同构；不依赖 Windows 路径、不依赖任何第三方包。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CHANNEL_MARKER_PATTERNS } from './workbuddy-fingerprints.js'

const MAX_BYTES = 8 * 1024 * 1024
const BODY_LIMIT = 200 * 1024
const RESPONSE_LIMIT = 4000
const REJECTION_MARKERS = /11128|11140|6004|unapproved channel|request illegal|账号因异常活动|安全策略拦截/i
const SENSITIVE_HEADER = /^(authorization|cookie|set-cookie|x-api-key|api-key|x-csrf-token|proxy-authorization|token|access[_-]?token|refresh[_-]?token)$/i

function logDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-codearts')
}

function logFile() {
  return join(logDir(), 'buddy-http.log')
}

export function rejectionDumpEnabled() {
  const raw = process.env.DSH_CODEARTS_WB_REJECTION_DUMP
  return raw === '1' || /^(true|yes|on)$/i.test(String(raw ?? ''))
}

function redactValue(key, value) {
  if (SENSITIVE_HEADER.test(String(key))) return '***'
  return String(value ?? '').replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer ***')
}

function safeHeaders(headers) {
  const out = {}
  try {
    if (headers && typeof headers.forEach === 'function') {
      headers.forEach((value, key) => { out[key] = redactValue(key, value) })
    } else if (headers && typeof headers === 'object') {
      for (const [key, value] of Object.entries(headers)) out[key] = redactValue(key, value)
    }
  } catch { /* 头不是普通对象时留空，不影响主流程 */ }
  return out
}

/**
 * 记一条被拒请求。返回是否真的写入。
 * @param {object} args
 * @param {number} args.status HTTP 状态
 * @param {string} args.body 发给上游的请求体（已净化）
 * @param {string} args.responseText 响应原文
 * @param {object} [args.headers] 响应头（对象或 Headers）
 * @param {string} [args.note] 来源标记（http / sse / quota / rate-limit）
 */
export function dumpRejection({ status = 0, body = '', responseText = '', headers = null, note = '' } = {}) {
  if (!rejectionDumpEnabled()) return false
  const text = typeof responseText === 'string' ? responseText : JSON.stringify(responseText ?? '')
  if (!REJECTION_MARKERS.test(text)) return false
  try {
    mkdirSync(logDir(), { recursive: true })
    const file = logFile()
    try {
      if (existsSync(file) && statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`)
    } catch { /* 轮转失败就继续追加，不能因此丢掉排障材料 */ }
    const request = typeof body === 'string' ? body : JSON.stringify(body ?? '')
    const entry = {
      time: new Date().toISOString(),
      via: note || 'http',
      status,
      bodyBytes: request.length,
      headers: safeHeaders(headers),
      response: text.slice(0, RESPONSE_LIMIT),
      request: request.slice(0, BODY_LIMIT),
    }
    appendFileSync(
      file,
      `\n--- ${entry.time} HTTP ${status} ${entry.via} body=${entry.bodyBytes}B ---\n${JSON.stringify(entry, null, 2)}\n`,
    )
    return true
  } catch {
    return false
  }
}

/** 只读状态：设置页用它告诉用户日志开没开、已经记了几条。 */
export function rejectionLogStatus() {
  const file = logFile()
  let size = 0
  let count = 0
  let lastAt = null
  try {
    const text = readFileSync(file, 'utf8')
    size = Buffer.byteLength(text)
    const times = [...text.matchAll(/^--- (\S+) HTTP /gm)].map(match => match[1])
    count = times.length
    lastAt = times[times.length - 1] ?? null
  } catch { /* 文件不存在按空处理 */ }
  return { enabled: rejectionDumpEnabled(), file, size, count, lastAt }
}

/** 把日志里的 system / assistant 长句切成候选片段，标出仍命中已知指纹的部分。 */
function candidateTexts(request) {
  let parsed = null
  try { parsed = JSON.parse(request) } catch { /* 截断或非 JSON 时退回原文 */ }
  const pieces = []
  const push = value => {
    if (typeof value !== 'string') return
    for (const raw of value.split(/\n+/)) {
      const text = raw.trim()
      if (text.length >= 60) pieces.push(text)
    }
  }
  if (Array.isArray(parsed?.messages)) {
    for (const message of parsed.messages) {
      if (message?.role === 'system' || message?.role === 'assistant') push(message.content)
    }
  }
  if (pieces.length === 0) push(request)
  return pieces
}

function matchesKnownMarker(text) {
  for (const pattern of CHANNEL_MARKER_PATTERNS) {
    const plain = new RegExp(pattern[0].source, pattern[0].flags.replace(/g/g, ''))
    if (plain.test(text)) return true
  }
  return false
}

/**
 * 纯离线分析：不发任何请求，只把日志里的候选指纹片段列出来。
 * 命中已知表 = 改写没生效；未命中 = 可能是新指纹，值得补进表。
 */
export function analyzeRejectionLog() {
  const status = rejectionLogStatus()
  const codes = new Set()
  const candidates = new Map()
  let entries = 0
  try {
    const text = readFileSync(logFile(), 'utf8')
    const blocks = text.split(/^--- /m).filter(block => block.trim() !== '')
    for (const block of blocks) {
      const start = block.indexOf('\n')
      const header = start < 0 ? block : block.slice(0, start)
      const raw = start < 0 ? '' : block.slice(start + 1)
      let entry = null
      try { entry = JSON.parse(raw) } catch { continue }
      entries += 1
      // 从解析后的 response 原文里找 code：整条日志是 JSON，直接对 raw 做正则会被转义干扰。
      const response = String(entry.response ?? '')
      const codeMatch = response.match(/"code"\s*:\s*"?(\d+)"?/)
        ?? response.match(/\b(11128|11140|6004)\b/)
        ?? header.match(/\b(11128|11140|6004)\b/)
      if (codeMatch) codes.add(codeMatch[1])
      for (const piece of candidateTexts(String(entry.request ?? ''))) {
        const key = piece.slice(0, 400)
        if (!candidates.has(key)) candidates.set(key, { text: key, len: piece.length, known: matchesKnownMarker(key) })
      }
    }
  } catch { /* 没日志就返回空结果 */ }
  const list = [...candidates.values()].sort((a, b) => Number(b.known) - Number(a.known) || b.len - a.len).slice(0, 12)
  return { ok: true, ...status, entries, codes: [...codes].sort(), candidates: list }
}
