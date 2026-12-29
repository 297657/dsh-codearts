/**
 * 智谱清言网页版（chatglm.cn）的「浏览器直接登录」辅助。
 *
 * 为什么不走 WorkBuddy 那种 OAuth 回调：
 *   chatglm.cn 没有开放给第三方客户端的 plugin auth state / localhost 回调；
 *   它只支持网页端手机号验证码或微信扫码登录，登录后把
 *   `chatglm_refresh_token` 以 cookie（js-cookie，域 .chatglm.cn，约 180 天）
 *   或 localStorage 形式写在自己站点下。Chat2API 的 GLMAdapter 也把 GLM
 *   标为 `authMethods: ['manual']`——整个社区都没有可编程登录接口。
 *
 * 所以这里用「独立 profile 的 Edge/Chrome 窗口 + 本机 CDP 轮询 cookie」把登录
 * 闭环做成一键：
 *   1. 点「添加账号」→ 插件拉起一个临时 profile 的 Edge/Chrome 打开 chatglm.cn
 *      并自动点开登录弹窗（手机号验证码 / 微信扫码）；
 *   2. 插件通过浏览器自带的调试端口连接 CDP，`Storage.getCookies` 轮询
 *      chatglm.cn 的 `chatglm_refresh_token`（含 HttpOnly）；
 *   3. 拿到后 POST 回本机带一次性 state 的回调保存 token.txt（0600）；
 *   4. 设置页轮询 `/glm-web/login/status` 自动刷新；手机端还能通过
 *      `/glm-web/login/qr` 看到登录窗口截图，用另一台设备扫码。
 *
 * 不碰其它站点 cookie、不入库任何凭据、不常驻浏览器进程。
 * 旧的「临时扩展 + 固定 profile」方案在 Chrome 137+ / 新版 Edge 上会因命令行
 * 加载扩展失效、profile 单实例锁冲突导致窗口闪退，现已不用（扩展函数仅留作
 * 离线测试与旧回调兼容）。
 */

import { spawn, execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { randomBytes } from 'node:crypto'
import { basename, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { ORIGIN, looksLikeCredential, isGuestCredential } from './glm-web.js'

const CDP_START_TIMEOUT_MS = 9_000
const LOGIN_PROFILE_PREFIX = 'login-profile-'
const LOGIN_POLL_TTL_MS = 6 * 60_000

/** Node 在 Windows 上不会把 `ProgramFiles(x86)` 改写成 `PROGRAMFILES_X86`，两种写法都要试。 */
function envValue(env, ...names) {
  for (const name of names) {
    const value = env?.[name]
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

/**
 * 按平台列出可能的 Edge / Chrome / Chromium 可执行文件路径（有序、去重）。
 * 导出给离线测试固定回归：`ProgramFiles(x86)` 曾因环境变量名写错导致整条登录链失败。
 */
export function browserCandidates({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32') {
    const pf = envValue(env, 'PROGRAMFILES', 'ProgramFiles')
    const pf86 = envValue(env, 'PROGRAMFILES(X86)', 'ProgramFiles(x86)', 'PROGRAMFILES_X86')
    const local = envValue(env, 'LOCALAPPDATA', 'LocalAppData')
    const out = []
    const add = (base, ...rest) => { if (base) out.push(join(base, ...rest)) }
    add(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    add(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    add(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    add(pf, 'Google', 'Chrome', 'Application', 'chrome.exe')
    add(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe')
    add(local, 'Google', 'Chrome', 'Application', 'chrome.exe')
    add(local, 'Chromium', 'Application', 'chrome.exe')
    // 环境变量被宿主裁剪时的系统默认安装位置兜底。
    out.push(
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    )
    return [...new Set(out)]
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ]
  }
  return [
    '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ]
}

/** 环境变量都取不到时，Windows 再查一次注册表 App Paths。 */
function browserFromRegistry() {
  if (process.platform !== 'win32') return undefined
  for (const exe of ['msedge.exe', 'chrome.exe']) {
    try {
      const output = execFileSync(
        'reg',
        ['query', `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`, '/ve'],
        { encoding: 'utf8', timeout: 2500, windowsHide: true },
      )
      const match = output.match(/REG_SZ\s+(.+?)\s*$/m)
      const path = match?.[1]?.replace(/^"|"$/g, '')
      if (typeof path === 'string' && path !== '' && existsSync(path)) return path
    } catch { /* 键不存在或 reg 不可用 */ }
  }
  return undefined
}

/** 按平台找 Edge / Chrome / Chromium，优先 Edge（命令行加载扩展未受限）。 */
export function findBrowser(options = {}) {
  for (const path of browserCandidates(options)) {
    if (existsSync(path)) return path
  }
  if ((options.platform ?? process.platform) === 'win32') return browserFromRegistry()
  return undefined
}

// ── 本机清言桌面客户端登录态读取 ───────────────────────────────────────────
//
// 装了「智谱清言」桌面客户端的设备：客户端把 chatglm_refresh_token / chatglm_token
// 明文存在自己的 cookie 库（Chromium 结构，SQLite）。客户端没运行时直接读，
// 客户端运行时 Windows 会独占该文件（EBUSY），此时交给浏览器登录兜底。

/** 清言桌面客户端 cookie 库的候选位置（Windows / macOS / Linux）。 */
export function chatglmClientCookiePaths({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  const productDirs = ['chatglm', '智谱清言']
  if (platform === 'win32') {
    const appData = envValue(env, 'APPDATA', 'AppData') ?? join(home, 'AppData', 'Roaming')
    const localAppData = envValue(env, 'LOCALAPPDATA', 'LocalAppData') ?? join(home, 'AppData', 'Local')
    return productDirs.flatMap(name => [
      join(appData, name, 'Network', 'Cookies'),
      join(localAppData, name, 'Network', 'Cookies'),
    ])
  }
  if (platform === 'darwin') {
    return productDirs.map(name => join(home, 'Library', 'Application Support', name, 'Network', 'Cookies'))
  }
  return productDirs.map(name => join(home, '.config', name, 'Network', 'Cookies'))
}

/** 从 Chromium cookie 行取明文值；v10/v11/v20 是加密前缀，不尝试解密。 */
function cookiePlainValue(row) {
  if (typeof row?.value === 'string' && row.value !== '') return row.value
  const enc = row?.encrypted_value
  if (enc === null || enc === undefined) return ''
  const buf = Buffer.isBuffer(enc) ? enc : Buffer.from(enc)
  if (buf.length === 0) return ''
  const prefix = buf.subarray(0, 3).toString('latin1')
  if (prefix === 'v10' || prefix === 'v11' || prefix === 'v20') return ''
  const text = buf.toString('utf8')
  return /^[\x21-\x7e]+$/.test(text) ? text : ''
}

async function readCookieDbRows(dbBuffer) {
  let DatabaseSync
  try {
    ({ DatabaseSync } = await import('node:sqlite'))
  } catch {
    return { rows: [], unsupported: true }
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-glmweb-ck-'))
  const file = join(dir, 'Cookies')
  try {
    writeFileSync(file, dbBuffer)
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const rows = db.prepare(
        "select host_key, name, value, encrypted_value from cookies where name in ('chatglm_refresh_token','chatglm_token')",
      ).all()
      return { rows, unsupported: false }
    } finally {
      try { db.close() } catch { /* 已关闭 */ }
    }
  } catch {
    return { rows: [], unsupported: false }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* 临时目录清理失败无碍 */ }
  }
}

/**
 * 尝试读取本机清言桌面客户端的登录态。
 * @returns {Promise<{ token?: string, name?: string, found: boolean, locked: boolean, source?: string, reason?: string }>}
 */
export async function readChatglmDesktopToken({ paths = chatglmClientCookiePaths(), logger } = {}) {
  let locked = false
  let unsupported = false
  let guestOnly = false
  for (const dbPath of paths) {
    if (!existsSync(dbPath)) continue
    let data
    try {
      // 客户端运行时文件被独占（EBUSY/EPERM），只能降级到浏览器登录。
      try { statSync(dbPath) } catch { /* 交给 readFileSync 报错 */ }
      data = readFileSync(dbPath)
    } catch (error) {
      if (error?.code === 'EBUSY' || error?.code === 'EPERM' || error?.code === 'EACCES') locked = true
      continue
    }
    const { rows, unsupported: noSqlite } = await readCookieDbRows(data)
    if (noSqlite) { unsupported = true; continue }
    const usable = rows
      .filter(row => typeof row?.host_key === 'string' && /(^|\.)chatglm\.cn$/i.test(row.host_key))
      .map(row => ({ name: row.name, value: cookiePlainValue(row) }))
      .filter(row => looksLikeCredential(row.value))
    const refresh = usable.find(row => row.name === 'chatglm_refresh_token')
    if (refresh) {
      logger?.info?.('dsh-codearts-checkin: 已从本机清言客户端读取到登录态')
      return { token: refresh.value.trim(), name: refresh.name, found: true, locked: false, source: 'chatglm-desktop' }
    }
    // 客户端处于未登录的访客态时也会带一个 chatglm_refresh_token（is_guest: true），
    // 它不是账号登录态，必须当成「没找到」，让上层转浏览器登录。
    if (rows.some(row =>
      typeof row?.host_key === 'string' && /(^|\.)chatglm\.cn$/i.test(row.host_key)
      && row.name === 'chatglm_refresh_token' && isGuestCredential(cookiePlainValue(row)))) {
      guestOnly = true
    }
    const access = usable.find(row => row.name === 'chatglm_token')
    if (access && !guestOnly) {
      // 只有访问令牌（约 2 小时）无法自动续期，不拿它冒充 refresh_token。
      return {
        found: true, locked: false, source: 'chatglm-desktop',
        reason: '只读到临时访问令牌（chatglm_token），缺少 chatglm_refresh_token；请在客户端重新登录或改用浏览器登录',
      }
    }
  }
  return {
    found: false,
    locked,
    reason: locked
      ? '清言客户端正在运行，登录数据文件被独占；完全退出客户端后重试，或改用浏览器登录'
      : unsupported
        ? '当前运行环境不支持读取客户端 cookie 数据库，请改用浏览器登录'
        : guestOnly
          ? '本机清言客户端当前是访客登录态，请在客户端登录真实账号后再试，或改用浏览器登录'
          : '未在本机找到清言客户端登录态',
  }
}

/** 找一个空闲本机端口给 CDP 用。 */
async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** 生成只读取 chatglm.cn 登录态并回传本机的临时 MV3 扩展。 */
export function loginExtensionFiles(callbackUrl, state) {
  const manifest = {
    manifest_version: 3,
    name: 'DSH 清言登录助手',
    version: '1.0.0',
    description: '仅在本机把 chatglm.cn 的 chatglm_refresh_token 回传给 DSH 插件',
    permissions: ['cookies'],
    // 必须显式包含本机回调地址：MV3 扩展 service worker 对未声明 host 的
    // 跨域 fetch 走 CORS，Origin 是 chrome-extension://<id>，会被浏览器拦掉
    // （表现为网页已登录但 token 永远回传不到插件）。
    host_permissions: ['https://chatglm.cn/*', 'http://127.0.0.1/*', 'http://localhost/*'],
    background: { service_worker: 'background.js' },
    content_scripts: [{
      matches: ['https://chatglm.cn/*'],
      js: ['content.js'],
      run_at: 'document_idle',
    }],
  }
  const cb = JSON.stringify(callbackUrl)
  const st = JSON.stringify(state)
  // 每次点「添加账号」都会重写同目录的 config.json；扩展在回传前现读它，
  // 避免旧浏览器进程/旧扩展代码拿着上一次的 state 被服务端拒绝。
  const background = `
const FALLBACK = { callbackUrl: ${cb}, state: ${st} };
let acked = false;
let posting = false;
async function loadConfig() {
  try {
    const res = await fetch(chrome.runtime.getURL('config.json'), { cache: 'no-store' });
    const cfg = await res.json();
    if (cfg && typeof cfg.callbackUrl === 'string' && typeof cfg.state === 'string' && cfg.state !== '') return cfg;
  } catch {}
  return FALLBACK;
}
async function post(token) {
  if (acked || posting) return acked;
  if (typeof token !== 'string' || token.trim().length < 40) return false;
  posting = true;
  try {
    const cfg = await loadConfig();
    const res = await fetch(cfg.callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: token.trim(), state: cfg.state }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data && data.ok === true) acked = true;
  } catch {} finally { posting = false; }
  return acked;
}
function readCookieToken() {
  return new Promise(resolve => {
    try {
      chrome.cookies.getAll({ domain: 'chatglm.cn' }, cookies => {
        const hit = (cookies || []).find(c => c.name === 'chatglm_refresh_token');
        resolve(hit && hit.value ? hit.value : '');
      });
    } catch { resolve(''); }
  });
}
async function scan() {
  if (acked) return true;
  const token = await readCookieToken();
  if (token) return post(token);
  return false;
}
try {
  chrome.cookies.onChanged.addListener(info => {
    if (info.cookie && info.cookie.name === 'chatglm_refresh_token' && info.cause !== 'evicted') {
      post(info.cookie.value);
    }
  });
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === 'glm-web-scan') {
      scan().then(ok => sendResponse({ ok: !!ok })).catch(() => sendResponse({ ok: false }));
      return true;
    }
    if (msg.type === 'glm-web-token') {
      post(msg.token).then(ok => sendResponse({ ok: !!ok })).catch(() => sendResponse({ ok: false }));
      return true;
    }
  });
  scan();
} catch {}
`
  // content script 在页面里只负责定时唤醒 service worker 扫描 cookie；
  // 真正发 POST 的是 background（有 host_permissions，不受页面 CORS 限制）。
  const content = `
(() => {
  let done = false;
  function ping() {
    try {
      chrome.runtime.sendMessage({ type: 'glm-web-scan' }, res => {
        if (res && res.ok === true) done = true;
      });
    } catch {}
  }
  const timer = setInterval(() => {
    if (done) { clearInterval(timer); return; }
    ping();
  }, 1500);
  ping();
})();
`
  return { manifest, background, content }
}

export async function writeLoginExtension(dir, callbackUrl, state) {
  const files = loginExtensionFiles(callbackUrl, state)
  await mkdir(dir, { recursive: true })
  await Promise.all([
    writeFile(join(dir, 'manifest.json'), `${JSON.stringify(files.manifest, null, 2)}\n`),
    writeFile(join(dir, 'background.js'), files.background),
    writeFile(join(dir, 'content.js'), files.content),
    writeFile(join(dir, 'config.json'), `${JSON.stringify({ callbackUrl, state })}\n`),
  ])
}

// ── 浏览器登录：CDP 轮询 cookie（不再依赖命令行加载扩展）──────────────────
//
// 旧实现用 `--load-extension` 加载临时扩展，并且固定复用同一个 profile 目录；
// 在 Chrome 137+ / 新版 Edge 上命令行加载扩展已被移除，残留的浏览器进程还会
// 占着 profile 的单实例锁——点登录时新进程把参数转交给旧进程后立刻退出，
// 用户看到的就是「浏览器闪退」。
//
// 现在改为：
//   1. 每次登录新建独立的临时 profile（互不干扰、不残留登录态）；
//   2. 只用浏览器自带的 `--remote-debugging-port`，通过 CDP 的
//      `Storage.getCookies` 轮询 chatglm_refresh_token，拿到就往本机回调 POST；
//   3. 启动时同步等待调试端口就绪，浏览器秒退/起不来就把原因抛给上层，
//      由前端 `window.open` 系统默认浏览器兜底；
//   4. 关闭窗口后延迟清理临时 profile。

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 每次登录使用唯一 profile；导出供离线测试断言参数与隔离性。 */
export function createLoginProfileDir(home) {
  const base = join(home, 'storages', 'glm-web')
  const dir = join(base, `${LOGIN_PROFILE_PREFIX}${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`)
  return { base, dir }
}

/** 清理以前登录遗留的 profile（仍被旧进程占用的删不掉，忽略，下次再清）。 */
export function cleanupLoginProfiles(base, keepDir) {
  let entries
  try { entries = readdirSync(base, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const full = join(base, entry.name)
    if (!entry.isDirectory() || full === keepDir) continue
    if (entry.name === 'login-profile' || entry.name.startsWith(LOGIN_PROFILE_PREFIX)) {
      try { rmSync(full, { recursive: true, force: true }) } catch { /* 仍被占用 */ }
    }
  }
}

/** 登录浏览器的启动参数（纯函数，方便离线回归）。 */
export function loginBrowserArgs({ profileDir, port, url = ORIGIN }) {
  return [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
    url,
  ]
}

/** 取本机回调：拿到登录态后 POST 给插件自己的 `/glm-web/login/callback`。 */
export async function postLoginToken(callbackUrl, token, state) {
  try {
    const res = await fetch(callbackUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, state }),
    })
    const data = await res.json().catch(() => ({}))
    return res.ok && data?.ok === true
  } catch {
    return false
  }
}

function killTree(child) {
  if (!child || child.exitCode !== null) return
  try {
    if (process.platform === 'win32' && child.pid !== undefined) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      child.kill('SIGTERM')
    }
  } catch { /* 已退出 */ }
}

/**
 * 专用登录窗口起不来时的兜底：直接让系统默认浏览器打开登录页。
 * 不依赖前端弹窗权限，浏览器被拦截/被 popup blocker 挡住也能打开。
 */
export function openSystemBrowser(url = ORIGIN) {
  try {
    const spec = process.platform === 'win32'
      ? { cmd: 'cmd', args: ['/c', 'start', '', url] }
      : process.platform === 'darwin'
        ? { cmd: 'open', args: [url] }
        : { cmd: 'xdg-open', args: [url] }
    const child = spawn(spec.cmd, spec.args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => {})
    child.unref?.()
    return true
  } catch {
    return false
  }
}

/** 极简 CDP 客户端（browser 级 websocket；sessionId 可选，用于 page 级命令）。 */
async function createCdpClient(wsUrl, timeoutMs = 8_000) {
  let ws
  try {
    ws = new WebSocket(wsUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP 连接超时')), timeoutMs)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP 连接失败')) }, { once: true })
    })
  } catch (error) {
    try { ws?.close() } catch { /* 已关闭 */ }
    throw error
  }
  let nextId = 0
  let closed = false
  const pending = new Map()
  ws.addEventListener('close', () => {
    closed = true
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error('浏览器已关闭'))
    }
    pending.clear()
  })
  ws.addEventListener('message', event => {
    let message
    try { message = JSON.parse(event.data) } catch { return }
    if (typeof message.id !== 'number') return
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.error) entry.reject(new Error(message.error.message ?? 'CDP 错误'))
    else entry.resolve(message.result ?? {})
  })
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (closed) { reject(new Error('浏览器已关闭')); return }
    const id = ++nextId
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`CDP ${method} 超时`))
    }, 8_000)
    pending.set(id, { resolve, reject, timer })
    try {
      const payload = sessionId === undefined ? { id, method, params } : { id, sessionId, method, params }
      ws.send(JSON.stringify(payload))
    } catch (error) {
      clearTimeout(timer)
      pending.delete(id)
      reject(error)
    }
  })
  return { send, isClosed: () => closed, close: () => { try { ws.close() } catch { /* 已关闭 */ } } }
}

/** 在 chatglm.cn 页面会话里执行；页面还在加载时返回 undefined。 */
async function withChatglmPage(cdp, fn) {
  const { targetInfos = [] } = await cdp.send('Target.getTargets')
  const pages = targetInfos.filter(t => t.type === 'page' && !/^(devtools|edge-extension|chrome-extension):/i.test(t.url ?? ''))
  const page = pages.find(t => {
    try { return /(^|\.)chatglm\.cn$/i.test(new URL(t.url).hostname) } catch { return false }
  }) ?? pages[0]
  if (!page) return undefined
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true })
  try {
    return await fn(sessionId)
  } finally {
    try { await cdp.send('Target.detachFromTarget', { sessionId }) } catch { /* 目标已关闭 */ }
  }
}

/**
 * 首页默认只显示右上角「登录」按钮，登录弹窗（微信扫码 / 手机号）要点击后才出现。
 * 自动点一下，用户打开窗口就能直接扫码，手机端展示的截图也能看到二维码。
 */
export async function openGlmLoginModal(cdp, { attempts = 24, intervalMs = 350 } = {}) {
  const expression = `(() => {
    if (document.querySelector('input[placeholder="请输入手机号"]')) return 'open';
    const buttons = [...document.querySelectorAll('button,[role="button"]')];
    const hit = buttons.find(el => !el.disabled && (el.textContent || '').trim() === '登录');
    if (hit) { hit.click(); return 'clicked'; }
    return 'none';
  })()`
  for (let i = 0; i < attempts; i++) {
    try {
      const state = await withChatglmPage(cdp, async sessionId => {
        const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)
        return result?.result?.value
      })
      if (state === 'open') return true
    } catch { /* 页面还在导航，重试 */ }
    await sleep(intervalMs)
  }
  return false
}

/**
 * 读 chatglm.cn 域下的 refresh token（Storage.getCookies 能读到 HttpOnly）。
 *
 * 注意：新开的临时 profile 第一次访问 chatglm.cn 时，站点会立刻下发一个
 * `is_guest: true` 的访客 refresh token。以前这里只看格式，拿到访客令牌就
 * 当成登录成功、立刻回调并关掉浏览器，用户看到的就是「浏览器打开后一直闪退」。
 * 访客令牌必须跳过，继续等用户完成手机号/微信登录后的真实令牌。
 */
export async function readCdpRefreshToken(cdp) {
  const { cookies = [] } = await cdp.send('Storage.getCookies')
  const hit = cookies.find(cookie =>
    cookie?.name === 'chatglm_refresh_token'
    && typeof cookie.domain === 'string' && /(^|\.)chatglm\.cn$/i.test(cookie.domain)
    && typeof cookie.value === 'string'
    && looksLikeCredential(cookie.value)
    && !isGuestCredential(cookie.value))
  return typeof hit?.value === 'string' ? hit.value.trim() : ''
}

/** 截当前登录页（给手机端设置页展示，用另一台设备/微信扫；失败返回 undefined）。 */
export async function captureGlmLoginScreenshot(cdp) {
  return withChatglmPage(cdp, async sessionId => {
    try { await cdp.send('Page.enable', {}, sessionId) } catch { /* 某些版本可省略 */ }
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId)
    return typeof shot?.data === 'string' && shot.data !== ''
      ? Buffer.from(shot.data, 'base64')
      : undefined
  })
}

function removeDirLater(dir, attempts = 5) {
  setTimeout(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
      if (existsSync(dir) && attempts > 0) removeDirLater(dir, attempts - 1)
    } catch {
      if (attempts > 0) removeDirLater(dir, attempts - 1)
    }
  }, 900)
}

/**
 * 启动一次清言浏览器登录（同步确认窗口和调试端口都就绪后才返回）。
 * @returns {Promise<{ ok: true, browser: string, loginUrl: string, close: () => void, screenshot: () => Promise<Buffer|undefined>, waitForToken: Promise<boolean> }>}
 */
export async function startGlmWebBrowserLogin({ callbackUrl, state, home, browserPath, logger } = {}) {
  const browser = browserPath ?? findBrowser()
  if (!browser || !existsSync(browser)) {
    throw new Error('未找到可用的 Edge / Chrome 浏览器')
  }
  const port = await freePort()
  const { base, dir: profileDir } = createLoginProfileDir(home)
  await mkdir(profileDir, { recursive: true })
  cleanupLoginProfiles(base, profileDir)

  let stderrTail = ''
  let exited = null
  let exitedAt = 0
  const child = spawn(browser, loginBrowserArgs({ profileDir, port }), {
    // detached：让浏览器脱离宿主进程组，宿主收回请求/重启 worker 时窗口不会跟着被带走。
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: false,
  })
  child.stderr?.on('data', chunk => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000)
  })
  child.once('exit', (code, signal) => {
    exited = { code, signal }
    exitedAt = Date.now()
    logger?.warn?.(`dsh-codearts-checkin: 清言登录浏览器已退出（${signal ?? code}）`)
  })
  child.once('error', error => {
    logger?.warn?.(`dsh-codearts-checkin: 清言登录浏览器启动失败：${error?.message ?? error}`)
  })
  child.unref?.()

  let stopped = false
  let cdp
  const close = () => {
    if (stopped) return false
    stopped = true
    killTree(child)
    try { child.stderr?.destroy() } catch { /* 已关闭 */ }
    try { cdp?.close() } catch { /* 已关闭 */ }
    removeDirLater(profileDir)
    return true
  }

  // 1) 等调试端口就绪；浏览器秒退时尽快失败并带回 stderr 线索。
  let version
  const deadline = Date.now() + CDP_START_TIMEOUT_MS
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok) { version = await res.json(); break }
    } catch { /* 还没起来 */ }
    if (exited && Date.now() - exitedAt > 600) break
    await sleep(200)
  }
  if (!version?.webSocketDebuggerUrl) {
    const wasExited = exited
    close()
    const detail = stderrTail
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line !== '' && !/DevTools listening|task_manager|QQBrowser user data path/.test(line))
      .slice(-1)[0]
    const reason = wasExited
      ? `登录浏览器启动后立即退出（${wasExited.signal ?? `代码 ${wasExited.code}`}）`
      : '等待登录浏览器调试端口超时'
    throw new Error(`${reason}${detail ? `：${detail.slice(0, 160)}` : ''}`)
  }

  // 2) 连接 CDP；连不上同样降级。
  try {
    cdp = await createCdpClient(version.webSocketDebuggerUrl)
  } catch (error) {
    close()
    throw new Error(`连接登录浏览器失败：${error?.message ?? error}`)
  }

  // 2.5) 观察一小段时间再宣布启动成功：浏览器若在返回后才闪退，
  //      调用方会误以为窗口已打开而没有走默认浏览器兜底。
  await sleep(700)
  if (exited || stopped || cdp.isClosed()) {
    const wasExited = exited
    close()
    const detail = stderrTail
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line !== '' && !/DevTools listening|task_manager|QQBrowser user data path/.test(line))
      .slice(-1)[0]
    const reason = wasExited
      ? `登录浏览器启动后很快退出（${wasExited.signal ?? `代码 ${wasExited.code}`}）`
      : '登录浏览器启动后连接意外断开'
    throw new Error(`${reason}${detail ? `：${detail.slice(0, 160)}` : ''}`)
  }

  // 3) 自动点开登录弹窗（不阻塞返回）。
  void openGlmLoginModal(cdp).catch(() => {})

  // 4) 后台轮询 refresh token，拿到就回传本机回调。
  const waitForToken = (async () => {
    const until = Date.now() + LOGIN_POLL_TTL_MS
    while (!stopped && !exited && Date.now() < until) {
      try {
        const token = await readCdpRefreshToken(cdp)
        if (token !== '' && typeof callbackUrl === 'string' && callbackUrl !== '') {
          if (await postLoginToken(callbackUrl, token, state)) {
            logger?.info?.('dsh-codearts-checkin: 清言浏览器登录态已回传')
            close()
            return true
          }
        }
      } catch { /* 页面跳转或浏览器关闭，下一轮再试 */ }
      await sleep(1000)
    }
    close()
    return false
  })()

  logger?.info?.(`dsh-codearts-checkin: 已打开清言登录窗口（${basename(browser)}）`)
  return {
    ok: true,
    browser: basename(browser),
    loginUrl: ORIGIN,
    cdpPort: port,
    close,
    /** 窗口/进程是否仍在：用户手动关掉登录窗口后让前端立刻停止等待。 */
    alive: () => !stopped && !exited,
    waitForToken,
    screenshot: async () => {
      if (stopped || !cdp || exited) return undefined
      try { return await captureGlmLoginScreenshot(cdp) } catch { return undefined }
    },
  }
}
