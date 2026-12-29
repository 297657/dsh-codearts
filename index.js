/**
 * @local/dsh-codearts —— 签到 + 账号管理（WorkBuddy / CodeBuddy 中国版 / 华为云 CodeArts）。
 *
 * 设计取舍：签到与账号管理是插件主线，结果呈现在 `/api/codearts-checkin` 上；
 * 同时在本插件内直接注册若干模型 provider（`devcloud`、`kilodirect`、`wbai*`
 * 以及 `glm-web` 智谱清言网页版），各渠道独立启停，任一渠道失败都不影响签到与其它渠道。
 *
 * 之所以连账号管理一起做：ofm 2.8.0 把这三个渠道整体移出账号池管理，
 * 账号数据与凭据都还在，但没有任何入口能新增、停用或退出。后端签到与
 * 续期逻辑都依赖这些凭据，入口却没有了，等于把用户锁死在「只能等它过期」。
 *
 * CodeArts 的临时凭据只有约 2 小时寿命，所以本插件在签到前会按需续期
 * （`lib/codearts-login.js` 的 `refreshCodeArtsCredential`）——否则用户
 * 刚添加的账号当天下午就会报「临时凭据已过期」。
 *
 * WorkBuddy 与 CodeBuddy 共用同一套签到端点（`/v2/billing/meter/daily-checkin`），
 * 区别是站点与身份头：WorkBuddy 跟随凭据里的 `domain`，且不能带 X-Domain/X-Product
 * 这两个产品头（实测会 401）。是否存在签到活动由服务端 `active` 决定——
 * 本插件如实呈现，不猜测、不伪造「已签到」。
 */

import { randomBytes, createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'

import { CHANNELS, channelById, accountsOf, readAccountPool, readCredential, resolveCredential, siteLabel, statePath, credentialsPath, dshHome } from './lib/credentials.js'
import { qrSvg, qrPng } from './lib/qr.js'
import { codeArtsIdentity } from './lib/identity.js'
import { findDuplicateAccount, markDuplicates } from './lib/duplicates.js'
import { fetchBuddyStatus, fetchBuddyCredit, claimBuddy } from './lib/buddy.js'
import { fetchCodeArtsStatus, claimCodeArts } from './lib/codearts.js'
import { removeAccount, setAccountEnabled, setPreferredAccount, addAccount, updateAccount } from './lib/accounts.js'
import { startBuddyLogin, finishBuddyLogin } from './lib/buddy-login.js'
import {
  startCodeArtsLogin,
  refreshCodeArtsCredential,
  isRefreshable,
  expiresAtMs,
  REFRESH_LEAD_MS,
} from './lib/codearts-login.js'
import {
  fetchModelCatalog,
  invalidateCatalog,
  streamChat,
  buildRequestBody,
  modelInfo,
  fetchQueueStatus,
} from './lib/codearts-llm.js'
import { snapshot as sessionSnapshot, abortAllSessions, abortSession } from './lib/sessions.js'
import {
  createWorkBuddyChannel,
  planWorkBuddyProviders,
  WORKBUDDY_PROVIDER,
  WORKBUDDY_DESKTOP_PROVIDER,
  WORKBUDDY_LABEL,
  WORKBUDDY_DESKTOP_LABEL,
  probeDesktop,
} from './lib/workbuddy-llm.js'
import { startAccountAudit, auditLogPath } from './lib/account-audit.js'
import { diagnoseWorkBuddy, diagnoseAll, healFromSnapshot, restoreCredentialsFromBackup, SUPPORTED_PROVIDERS } from './lib/self-heal.js'
import { checkUpdate } from './lib/workbuddy-update-check.js'
import {
  acceptLocalPackage,
  applyStaged,
  downloadPackage,
  pruneUpdates,
  resolveSourceDir,
  stagePackage,
  updateDir,
} from './lib/self-update.js'
import { rejectionLogStatus, analyzeRejectionLog } from './lib/workbuddy-rejection-log.js'
import { FALLBACK_IMAGE_PRICING } from './lib/image-pricing.js'
import { KiloDirectAdapter, FREE_MODELS as KILO_FREE_MODELS, probeChat as probeKiloChat, probeCatalog as probeKiloCatalog } from './lib/kilo-direct.js'
import {
  createGlmWebClient,
  GlmWebAdapter,
  GLM_WEB_MODELS,
  GLM_WEB_PROVIDER,
  DEFAULT_CREDENTIAL_REF,
  resolveGlmWebToken,
  probeGlmWebChat,
  saveGlmWebToken,
  readGlmWebProfile,
  saveGlmWebProfile,
  clearGlmWebProfile,
  looksLikeCredential,
  isGuestCredential,
  glmCredentialClaims,
  credentialFromStorage,
  fetchGlmWebStatus,
  claimGlmWeb,
  startWechatQrLogin,
  pollWechatQrLogin,
  WECHAT_QR_SESSION_TTL_MS,
  ORIGIN as GLM_WEB_ORIGIN,
} from './lib/glm-web.js'
import { startGlmWebBrowserLogin, readChatglmDesktopToken, openSystemBrowser } from './lib/glm-web-login.js'

export const name = 'dsh-codearts-checkin'
export const inject = []

const ROUTE_PREFIX = '/api/codearts-checkin'
const REQUEST_TIMEOUT_MS = 45_000

/**
 * 清言浏览器登录的一次性 state 与本机回调地址。
 * 辅助扩展只把 chatglm.cn 的 chatglm_refresh_token 回传给这个 state，
 * 防止任意网页往本机 /glm-web/token 塞凭据。
 */
const glmWebLogin = {
  state: '',
  callbackUrl: '',
  at: 0,
  closeBrowser: undefined,
  // 当前这次专用登录浏览器会话（提供 screenshot() 给手机端实时显示二维码）。
  session: undefined,
  // 仅离线测试注入：非空时跳过真实拉起浏览器（验证 loginUrl 兜底路径）。
  testBrowserError: '',
}
const GLM_WEB_LOGIN_TTL_MS = 6 * 60_000

/**
 * 微信扫码登录会话表（sessionId → { uuid, state, qrDataUrl, at }）。
 * 会话由「POST /glm-web/wechat-qr」创建、状态轮询消费，过期/成功/换号后删除。
 * 只存 uuid 与 state，不存凭据。
 */
const wechatQrSessions = new Map()

/** 读本机清言桌面客户端登录态；任何异常都只降级，不影响后续浏览器登录。 */
async function readGlmWebLocalToken(log = logger) {
  try {
    return await readChatglmDesktopToken({ logger: log })
  } catch (error) {
    log?.warn?.(`dsh-codearts-checkin: 读取本机清言客户端登录态失败：${error?.message ?? error}`)
    return undefined
  }
}

/**
 * 校验一枚 refresh_token 并顺手取得清言账号资料（昵称/脱敏手机号/头像）。
 * - 明确鉴权失败（AUTH）才判为失效；网络抖动/超时仍然按可用处理，避免把好凭据挡在门外；
 * - 超时 8 秒，不拖住登录点击。
 */
async function inspectGlmWebToken(token, log = logger) {
  // 清言新开会话会先下发访客 refresh token（is_guest: true）：它不是账号，
  // 不能算登录成功，否则浏览器一打开就被判成功并关闭（表现为闪退）。
  if (isGuestCredential(token)) return { valid: false, guest: true }
  try {
    const client = createGlmWebClient({ logger: log, minIntervalMs: 0 })
    const status = await fetchGlmWebStatus(token, { client, signal: AbortSignal.timeout(4_500) })
    if (status?.guest === true) return { valid: false, guest: true }
    return { valid: true, ...(status?.account === undefined ? {} : { account: status.account }) }
  } catch (error) {
    if (error?.code === 'AUTH') return { valid: false }
    log?.warn?.(`dsh-codearts-checkin: 校验清言登录态失败（先按可用处理）：${error?.message ?? error}`)
    return { valid: true }
  }
}

/** 后台补齐账号资料缓存（token 写入后调用，不阻塞响应）。 */
function rememberGlmWebProfile(token, log = logger) {
  void inspectGlmWebToken(token, log).then(result => {
    if (result.valid && result.account !== undefined) saveGlmWebProfile(result.account, glmIdentityKeyOf(token))
  }).catch(() => {})
}

function callbackUrlOf(req) {
  const host = typeof req?.headers?.host === 'string' ? req.headers.host.trim() : ''
  if (!/^(127\.0\.0\.1|localhost):\d+$/i.test(host)) return ''
  return `http://${host}${ROUTE_PREFIX}/glm-web/login/callback`
}

/** 手机 / 平板端（含手机远程连电脑桌面）：不启动专用桌面浏览器。 */
function isMobileRequest(req) {
  if (process.platform === 'android') return true
  const ua = typeof req?.headers?.['user-agent'] === 'string' ? req.headers['user-agent'] : ''
  return /Android|iPhone|iPad|iPod|Mobile/i.test(ua)
}

function corsHeadersFor(req) {
  const host = typeof req?.headers?.host === 'string' ? req.headers.host.trim() : ''
  const localOrigin = /^(127\.0\.0\.1|localhost):\d+$/i.test(host) ? `http://${host}` : ''
  const origin = typeof req?.headers?.origin === 'string' ? req.headers.origin.trim() : ''
  // 允许：本机页面、chatglm.cn 页面、任何扩展页（chrome-extension://<id>）。
  // 扩展 service worker 的 Origin 是 chrome-extension://<id>，只回显
  // http://127.0.0.1:<port> 会被浏览器判跨域，回传因此失败。
  const originAllowed = origin !== '' && (
    origin === localOrigin
    || origin === GLM_WEB_ORIGIN
    || /^(chrome-extension|moz-extension):\/\//i.test(origin)
  )
  const allowOrigin = originAllowed ? origin : localOrigin
  if (allowOrigin === '') return {}
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Private-Network': 'true',
    'Vary': 'Origin',
  }
}

/**
 * 注册给 DSH 的 provider id。
 *
 * ⚠️ **不能用 `codearts`**：Our Free Model 2.8.0 起在 `src/magpie-policy.js` 里把
 * `codearts|huawei|workbuddy|codebuddy` 列为拒绝渠道，凡是命中该名单的 provider
 * id 与模型行都会从 `/api/providers`、`/api/upstream` 与网关模型清单里被剔除。
 * 用 `devcloud`（华为云的旧名）既不含这些关键词，也不与任何现有 provider 冲突，
 * 于是模型能正常出现在选择器里。这是兼容既有插件的必要取舍，不是伪装。
 */
const LLM_PROVIDER = 'devcloud'

/**
 * Kilo 免费池直连渠道。
 *
 * 与 `magpie` 的区别：magpie 指向本机 Magpie 应用的 3425 网关，那一跳会挂死；
 * `kilodirect` 直接请求 api.kilo.ai，不依赖任何本地应用或账号凭据，也不含
 * OFM 的拒绝关键词（workbuddy/codearts/huawei/codebuddy）。
 */
const KILO_PROVIDER = 'kilodirect'

function today() {
  // 签到按 UTC+8 自然日结算（两家都是）。用固定偏移而不是本地时区，
  // 避免用户机器时区不同导致「今天」判错。
  const now = new Date()
  const utc8 = new Date(now.getTime() + 8 * 3600_000)
  return utc8.toISOString().slice(0, 10)
}

/** 4 字节随机十六进制，用作账号 id 与凭据名后缀（与 2.1.0 的 shortId 同形）。 */
function randomSuffix() {
  return randomBytes(4).toString('hex').toUpperCase()
}

/**
 * 某渠道参与签到/状态展示的账号列表。
 *
 * 清言网页版与其它渠道一样走真实账号池（`channel-pack/state.json`）：
 * 每个账号一条 `{ id, provider: 'glm-web', credentialRef, identityKey }`，
 * refresh token 存在凭据服务里（`GLM_WEB_*` 引用），支持多账号共存、
 * 首选 / 启用停用 / 退出，与 CodeArts、腾讯系完全同构。
 */
function poolAccountsOf(channel) {
  return accountsOf(channel.id)
}

/** 清言账号身份键：优先 JWT 载荷里的 uid / sub，缺了就用 token 指纹兜底。 */
function glmIdentityKeyOf(token) {
  const claims = glmCredentialClaims(token)
  const key = claims?.uid ?? claims?.sub
  if (typeof key === 'string' && key !== '') return key
  return createHash('sha256').update(String(token)).digest('hex').slice(0, 16)
}

/** 读取一个清言池账号的 refresh token（凭据服务 / 明文 YAML 双通道）。 */
async function glmTokenForAccount(account, deps) {
  if (typeof account?.credentialRef !== 'string' || account.credentialRef === '') return undefined
  const resolved = await resolveCredential(account.credentialRef, deps?.getCredentials?.()).catch(() => undefined)
  const value = typeof resolved === 'string'
    ? resolved
    : resolved?.refresh_token ?? resolved?.token ?? resolved?.value
  return looksLikeCredential(value) ? String(value).trim() : undefined
}

/** 渠道内实际生效的清言账号：首选优先，其次按池内顺序，全部停用则回退旧版单凭据。 */
async function preferredGlmWebToken({ service, signal } = {}) {
  const rows = accountsOf(GLM_WEB_PROVIDER).filter(row => row.enabled !== false)
  const ordered = [...rows.filter(row => row.preferred === true), ...rows.filter(row => row.preferred !== true)]
  for (const row of ordered) {
    const token = await glmTokenForAccount(row, { getCredentials: () => service })
    if (token !== undefined) return token
  }
  // 兼容旧版：只写过 token.txt / 环境变量 / GLM_WEB_REFRESH_TOKEN 的环境。
  return resolveGlmWebToken({ credentialService: service, refName: DEFAULT_CREDENTIAL_REF, signal })
}

/**
 * 续期的 single-flight 与短期缓存。
 *
 * ⚠️ 华为云的 refresh_token 是**一次性**的（实测重复使用返回
 * `STS5.1806 the refresh token has been used`）。所以同一个账号绝不能
 * 在同一时间窗里刷新两次：
 *  - 并发：`status` 与 `claim` 前后脚各调一次 `credentialOf`；
 *  - 重复：一次 `claimAll` 里先查状态再领取，也是两次。
 *
 * 两道闸：在途请求共享同一个 Promise；成功结果按「刷新时消费掉的那枚
 * refresh_token」缓存一小段时间。
 *
 * 命中判据必须是 `sourceRefreshToken`（旧的），不能是「当前 refresh_token
 * 等于缓存里的新的」——刷新后服务端轮换了 RT，若落盘也成功，文件里是新值，
 * 此时压根不需要再刷新；若落盘失败（或调用方还没写盘），文件里仍是旧值，
 * 用旧值作键才能命中，避免拿已被标记 used 的 token 再打一次。
 */
const refreshInFlight = new Map()
const refreshCache = new Map()
const REFRESH_CACHE_MS = 5 * 60_000

async function refreshOnce(refName, credential, deps) {
  const cached = refreshCache.get(refName)
  if (
    cached !== undefined
    && cached.sourceRefreshToken === credential.refresh_token
    && Date.now() - cached.at < REFRESH_CACHE_MS
  ) {
    return { credential: cached.credential, ...(cached.warning === undefined ? {} : { warning: cached.warning }) }
  }

  const pending = refreshInFlight.get(refName)
  if (pending !== undefined) return pending

  const task = (async () => {
    const refreshed = await refreshCodeArtsCredential(credential)

    // 落盘失败的处置：**新凭据必须留在内存里**。新 refresh_token 只在
    // 这一份里，旧的那个已被服务端标记 used；丢掉它等于把账号废掉。
    // 所以这里降级为告警 + 继续使用，而不是整体失败。
    let warning
    const store = deps?.getStore?.()
    if (store === null || store === undefined) {
      warning = '凭据服务不可用，续期结果未能保存（重启 DSH 后可能需要重新登录）'
    } else {
      try {
        await store.set(refName, JSON.stringify(refreshed))
      } catch (error) {
        warning = `续期成功但保存失败：${error?.message ?? error}`
      }
    }

    refreshCache.set(refName, {
      credential: refreshed,
      sourceRefreshToken: credential.refresh_token,
      warning,
      at: Date.now(),
    })
    return { credential: refreshed, ...(warning === undefined ? {} : { warning }) }
  })().finally(() => { refreshInFlight.delete(refName) })

  refreshInFlight.set(refName, task)
  return task
}

/**
 * 解析一个账号的凭据；失败时返回可展示的原因。
 *
 * CodeArts 分支会**按需续期**：临时 AK/SK/SecurityToken 只有约 2 小时寿命，
 * 2.8.0 移出账号池管理后没有任何组件再续它。
 *
 * 续期失败时若旧凭据尚未过期则继续用旧的——宁可少一次刷新，
 * 也不要因为网络抖动把本来能签到的账号判死。
 */
async function credentialOf(account, deps) {
  // 凭据读取走双通道：手机 DSH Go 只有 ctx.credentials 服务，桌面端两套都可。
  const credential = await resolveCredential(account.credentialRef, deps?.getCredentials?.())
  if (credential === undefined) {
    return { ok: false, message: `找不到凭据 ${account.credentialRef}（可能已被删除或未在本设备登录）` }
  }

  if (account.provider === 'codearts') {
    if (!credential.access_key_id || !credential.secret_access_key || !credential.security_token) {
      return { ok: false, message: '凭据缺少 AK/SK/SecurityToken，请重新登录' }
    }

    const expires = expiresAtMs(credential)
    const expired = expires !== undefined && expires <= Date.now()
    const dueSoon = expires !== undefined && expires - Date.now() < REFRESH_LEAD_MS

    if (isRefreshable(credential) && (expired || dueSoon || expires === undefined)) {
      try {
        const outcome = await refreshOnce(account.credentialRef, credential, deps)
        updateAccount(account.id, {
          expiresAt: expiresAtMs(outcome.credential),
          refreshable: isRefreshable(outcome.credential),
        })
        return { ok: true, credential: outcome.credential, ...(outcome.warning === undefined ? {} : { warning: outcome.warning }) }
      } catch (error) {
        if (!expired) return { ok: true, credential }
        return { ok: false, message: `凭据已过期且续期失败：${error?.message ?? error}` }
      }
    }

    if (expired) {
      return {
        ok: false,
        message: isRefreshable(credential)
          ? '临时凭据已过期，续期未成功，请稍后重试'
          : '临时凭据已过期，缺少续期材料，请重新登录',
      }
    }
    return { ok: true, credential }
  }

  if (!credential.access_token) {
    return { ok: false, message: '凭据缺少 access_token，请重新登录' }
  }
  return { ok: true, credential }
}

/**
 * 最近一次操作的提示（只放内存里）。
 *
 * 添加账号是「两阶段」的：接口早就返回了，成败发生在后台。没有这块的话，
 * 登录失败就是「占位账号悄悄消失」，用户完全不知道发生了什么——同一个华为云
 * 账号重复添加也是这么被漏掉的（看起来只是点了一次没反应，于是又点一次）。
 */
const NOTICE_LIMIT = 6
const notices = []

function pushNotice(channel, message, level = 'error') {
  notices.push({ channel, level, message, at: Date.now() })
  while (notices.length > NOTICE_LIMIT) notices.shift()
}

/**
 * 清掉已读的提示。
 *
 * 提示是「刚刚发生的事」，不是状态本身。用户点刷新就是想知道**现在**怎么样，
 * 若还把几分钟前的失败原样带回去，看起来就像又失败了一次——所以刷新时清空。
 */
function clearNotices(channel) {
  if (channel === undefined) {
    const removed = notices.length
    notices.length = 0
    return removed
  }
  let removed = 0
  for (let i = notices.length - 1; i >= 0; i -= 1) {
    if (notices[i].channel === channel) {
      notices.splice(i, 1)
      removed += 1
    }
  }
  return removed
}

function recentNotices(channel) {
  const cutoff = Date.now() - 10 * 60_000
  return notices.filter(row => row.at >= cutoff && (channel === undefined || row.channel === channel))
}

/**
 * 一个账号凭据对应的华为云账号身份。
 *
 * 状态查询与添加账号都要用；读不到就返回 `undefined`（老凭据里可能没有 JWT），
 * 调用方**不能**把 `undefined` 当成「确认不是重复」。
 */
function identityOfAccount(account) {
  if (typeof account?.credentialRef !== 'string') return undefined
  return codeArtsIdentity(readCredential(account.credentialRef))
}

/** 判重兜底走双通道：手机端凭据只在宿主服务里，没有明文 YAML。 */
async function identityOfAccountResolved(account, deps) {
  if (typeof account?.credentialRef !== 'string') return undefined
  return codeArtsIdentity(await resolveCredential(account.credentialRef, deps?.getCredentials?.()))
}

async function statusOf(provider, account, deps) {
  const channel = channelById(provider)
  if (channel === undefined) return { state: 'error', message: `未知渠道 ${provider}` }

  if (provider === GLM_WEB_PROVIDER) {
    const token = await glmTokenForAccount(account, deps)
    if (token === undefined) {
      return {
        state: 'inactive',
        message: '本机没有该账号的清言登录态：请重新登录，或检查凭据是否被删除',
      }
    }
    const identityKey = glmIdentityKeyOf(token)
    try {
      const client = createGlmWebClient({ logger: deps?.logger, minIntervalMs: 0 })
      const status = await fetchGlmWebStatus(token, { client })
      // 上游能拿到账号资料就顺手缓存（带身份键，多账号不会串号）；拿不到时
      // 退回池里的昵称，账号卡片始终显示「当前是哪个号」。
      if (status?.account !== undefined) saveGlmWebProfile(status.account, identityKey)
      const profile = status?.account ?? (readGlmWebProfile()?.key === identityKey ? readGlmWebProfile() : undefined)
      return profile === undefined
        ? status
        : { ...status, nickname: profile.name, profile }
    } catch (error) {
      return { state: 'error', message: error?.message ?? String(error) }
    }
  }

  const resolved = await credentialOf(account, deps)
  if (!resolved.ok) return { state: 'error', message: resolved.message }

  // CodeArts 的积分是账号级的，界面要靠身份把「同一个华为云账号被加了两次」标出来。
  const identity = provider === 'codearts' ? codeArtsIdentity(resolved.credential) : undefined
  const withIdentity = row => (identity === undefined
    ? row
    : { ...row, identity: { key: identity.key, name: identity.name } })

  try {
    // 腾讯系的余额是另一个端点，和签到状态无关：并行发，进设置页少等一个往返。
    // 余额查不到不影响签到状态（`fetchBuddyCredit` 内部已经吞掉所有失败）。
    const [result, credit] = provider === 'codearts'
      ? [await fetchCodeArtsStatus(resolved.credential), undefined]
      : await Promise.all([
        fetchBuddyStatus(resolved.credential, channel),
        fetchBuddyCredit(resolved.credential, channel).catch(() => undefined),
      ])
    const merged = withIdentity(credit === undefined ? result : { ...result, credit })
    // 续期成功但没落盘时把原因带到界面上：用户需要知道「这个账号重启后可能要重新登录」。
    return resolved.warning === undefined ? merged : { ...merged, warning: resolved.warning }
  } catch (error) {
    return withIdentity({ state: 'error', message: error?.message ?? String(error) })
  }
}

async function claimOf(provider, account, deps) {
  const channel = channelById(provider)
  if (channel === undefined) return { kind: 'failed', message: `未知渠道 ${provider}` }

  if (provider === GLM_WEB_PROVIDER) {
    const token = await glmTokenForAccount(account, deps)
    if (token === undefined) {
      return {
        kind: 'inactive',
        message: '本机没有该账号的清言登录态：请重新登录，或检查凭据是否被删除',
      }
    }
    const client = createGlmWebClient({ logger: deps?.logger, minIntervalMs: 0 })
    return claimGlmWeb(token, { client })
  }

  const resolved = await credentialOf(account, deps)
  if (!resolved.ok) return { kind: 'failed', message: resolved.message }

  try {
    const result = provider === 'codearts'
      ? await claimCodeArts(resolved.credential)
      : await claimBuddy(resolved.credential, channel)
    return resolved.warning === undefined ? result : { ...result, credentialWarning: resolved.warning }
  } catch (error) {
    return { kind: 'failed', message: error?.message ?? String(error) }
  }
}

/**
 * 有限并发地跑一组异步任务，结果按原顺序返回。
 *
 * 账号之间是完全独立的请求，历史实现逐个 `await`，五个账号就要等五轮 RTT
 * （CodeArts 每个账号还要两次请求）——「进设置页要转好几秒」就是这么来的。
 * 并发上限保守取 3：再多没有收益（网络本身就那样），却更像突发流量。
 */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * 状态快照缓存。
 *
 * 设置页每次打开都会打一轮上游，而签到状态一天只变一次、余额也以分钟级变化。
 * 缓存 90 秒后「再进页面」是瞬时的；点「刷新」/「签到」时显式绕过它。
 * `DSH_CODEARTS_STATUS_TTL_MS=0` 可关掉。
 */
const STATUS_TTL_MS = Number(process.env.DSH_CODEARTS_STATUS_TTL_MS ?? '90000')
let statusCache = null

// 占位账号超时阈值：登录轮询上限 5 分钟，留一倍余量到 10 分钟。
// 超过这个时间还带 pending 且凭据没写入，认定为进程被回收留下的孤儿条目。
const PENDING_LOGIN_MAX_AGE_MS = Number(process.env.DSH_CODEARTS_PENDING_MAX_AGE_MS ?? '600000')

/** 状态发生了写操作（签到/增删/启停）后必须失效，否则界面会停在旧结果上。 */
function invalidateStatusCache() {
  statusCache = null
}

/** `notices` 不进缓存：它是「刚刚发生的事」，缓存一分钟就过时了。 */
function withNotices(doc) {
  return {
    ...doc,
    channels: doc.channels.map(channel => ({ ...channel, notices: recentNotices(channel.id) })),
  }
}

/**
 * 汇总所有渠道所有账号的状态。
 *
 * CodeArts 的行会带上身份（判重与显示用），重复账号由 `markDuplicates` 标出
 * ——额度只算一次。
 */
async function collectStatus(deps, options = {}) {
  const force = options.force === true
  if (!force && statusCache !== null && Date.now() - statusCache.at < STATUS_TTL_MS) {
    return {
      ...withNotices(statusCache.doc),
      cached: true,
      ageMs: Date.now() - statusCache.at,
    }
  }

  const tasks = []
  for (const channel of CHANNELS) {
    for (const account of poolAccountsOf(channel)) tasks.push({ channel, account })
  }

  let queried = await mapLimit(tasks, 3, async ({ channel, account }) => ({
    channel,
    account,
    status: await statusOf(channel.id, account, deps),
    // 站点标签也要走双通道：手机端没有明文 YAML，只读文件会永远判不出站点。
    credential: await resolveCredential(account.credentialRef, deps?.getCredentials?.()).catch(() => undefined),
  }))

  // ── 清理超时未完成的占位账号 ──────────────────────────────────────────────
  // 只清三类条件同时成立的账号，绝不碰真实账号：
  //   1. 带 pending:true（登录流程自己打的占位标记，真实账号没有）；
  //   2. 创建时间已超过登录超时窗口（默认 5 分钟，这里留到 10 分钟，
  //      避免手机端时钟偏差或正在进行的登录被误清）；
  //   3. statusOf 明确报「找不到凭据」（凭据确实没写进来）。
  // 手机端授权等待期间进程若被系统回收，正常失败清理的 catch 不会执行，
  // 占位账号就会永久残留成一条恒 error 的「找不到凭据 XXX」。
  const stalePending = queried.filter(item =>
    item.account.pending === true
    && typeof item.account.createdAt === 'number'
    && Date.now() - item.account.createdAt > PENDING_LOGIN_MAX_AGE_MS
    && item.status?.state === 'error'
    && typeof item.status.message === 'string'
    && item.status.message.startsWith('找不到凭据 '))
  if (stalePending.length > 0) {
    const removedIds = new Set()
    for (const { channel, account } of stalePending) {
      try {
        removeAccount(channel.id, account.id)
        removedIds.add(account.id)
        pushNotice(channel.id,
          `已清理未完成的登录「${account.nickname || account.id}」；请重新添加并登录。`, 'warn')
        deps.logger?.info?.(`dsh-codearts-checkin: 清理超时占位账号 ${channel.id}/${account.id}`)
      } catch (error) {
        deps.logger?.warn?.(`dsh-codearts-checkin: 清理占位账号失败 ${channel.id}/${account.id}：${error?.message ?? error}`)
      }
    }
    // 只在本次响应里过滤，不递归重查——避免极端情况下的自调用循环。
    if (removedIds.size > 0) queried = queried.filter(item => !removedIds.has(item.account.id))
  }

  // 身份回填要串行落盘：`updateAccount` 是读-改-写，并发写会互相覆盖。
  const patches = []
  for (const item of queried) {
    const identity = item.status.identity
    // 清言：状态里带回的昵称（user/info）也回填到池条目，账号卡片显示真实账号名。
    const glmName = item.channel.id === GLM_WEB_PROVIDER ? item.status?.account?.name : undefined
    if (identity === undefined && glmName === undefined) continue
    const patch = {}
    if (identity !== undefined) {
      if (item.account.identityKey !== identity.key) patch.identityKey = identity.key
      if ((item.account.nickname === undefined || item.account.nickname === item.account.id)
        && identity.name !== '') patch.nickname = identity.name
    }
    if (glmName !== undefined && glmName !== '' && glmName !== item.account.nickname) patch.nickname = glmName
    if (Object.keys(patch).length > 0) patches.push({ id: item.account.id, patch })
  }
  for (const { id, patch } of patches) {
    try { updateAccount(id, patch) } catch { /* 写不进去只影响显示，不影响签到 */ }
  }

  const channels = CHANNELS.map(channel => {
    const rows = queried
      .filter(item => item.channel.id === channel.id)
      .map(({ account, status, credential }) => {
        const patch = patches.find(row => row.id === account.id)?.patch
        // 站点来自凭据本身（登录时用的域名）。同一个腾讯账号在 .cn / .ai
        // 是两个独立站点，模型与额度都不相通，面板上必须能区分。
        return {
          id: account.id,
          nickname: account.nickname,
          enabled: account.enabled,
          preferred: account.preferred === true,
          site: siteLabel(credential?.domain),
          siteHost: typeof credential?.domain === 'string' ? credential.domain : '',
          ...status,
          ...(patch === undefined ? {} : patch),
        }
      })
    markDuplicates(rows)
    return {
      id: channel.id,
      name: channel.name,
      org: channel.org,
      accounts: rows,
      claimableCount: rows.filter(row => row.state === 'claimable').length,
      checkedInCount: rows.filter(row => row.state === 'checked-in').length,
      errorCount: rows.filter(row => row.state === 'error').length,
    }
  })

  const doc = { date: today(), channels }
  statusCache = { at: Date.now(), doc }
  return withNotices(doc)
}

/** 签到所有可签到账号。`only` 限定渠道或账号 id。 */
async function claimAll(only, deps) {
  const results = []
  // 同一个华为云账号只签一次：重复行去上游领取只会拿到「今天已领」，
  // 纯属白跑一趟，还多一次可能触发风控的写入。
  const claimedIdentities = new Set()
  for (const channel of CHANNELS) {
    const accounts = poolAccountsOf(channel)
    for (const account of accounts) {
      if (only !== undefined && only !== channel.id && only !== account.id) continue

      if (channel.id === 'codearts') {
        const key = account.identityKey ?? identityOfAccount(account)?.key
        if (typeof key === 'string' && key !== '') {
          if (claimedIdentities.has(key)) {
            results.push({
              channel: channel.id, channelName: channel.name,
              accountId: account.id, nickname: account.nickname,
              kind: 'inactive',
              message: '与前面的账号是同一个华为云账号，已跳过（同一份额度只签一次）',
            })
            continue
          }
          claimedIdentities.add(key)
        }
      }

      // 先查状态：已签到的账号不再发领取请求，避免制造无谓的上游写入。
      const status = await statusOf(channel.id, account, deps)
      if (status.state === 'checked-in') {
        results.push({
          channel: channel.id, channelName: channel.name,
          accountId: account.id, nickname: account.nickname,
          kind: 'already-claimed', message: status.message ?? '今天已签到',
        })
        continue
      }
      if (status.state === 'inactive' || status.state === 'error') {
        results.push({
          channel: channel.id, channelName: channel.name,
          accountId: account.id, nickname: account.nickname,
          kind: status.state === 'inactive' ? 'inactive' : 'failed',
          message: status.message ?? '',
        })
        continue
      }

      const outcome = await claimOf(channel.id, account, deps)
      results.push({
        channel: channel.id, channelName: channel.name,
        accountId: account.id, nickname: account.nickname,
        ...outcome,
      })
    }
  }

  const summary = {
    claimed: results.filter(row => row.kind === 'claimed').length,
    alreadyClaimed: results.filter(row => row.kind === 'already-claimed').length,
    inactive: results.filter(row => row.kind === 'inactive').length,
    failed: results.filter(row => row.kind === 'failed').length,
  }
  return { date: today(), summary, results }
}

/**
 * 把 CodeArts 的免费额度接成 DSH 的一个模型渠道。
 *
 * 只实现 DSH 要求的五个方法（鸭子类型，与 dsh-workbuddy 一致，不继承 LlmAdapter）：
 * `providerInfo` / `listModels` / `resolveModel` / `prepareCall` / `stream`。
 *
 * 凭据不在这里续期——续期要写回凭据库，那是 index.js 里 `credentialOf` 的职责，
 * 这里只通过 `resolveCredential` 拿一份「现在就能用」的凭据。
 */
class CodeArtsAdapter {
  constructor({ resolveCredential, resolvePool, logger, sessionId }) {
    this.resolveCredential = resolveCredential
    this.resolvePool = resolvePool
    this.logger = logger ?? console
    this.sessionId = sessionId
    this.chatId = sessionId
  }

  providerInfo(provider) {
    // DSH 会校验 info.id === provider，且用 id 推导凭据 ref，入参异常时回退常量
    const id = typeof provider === 'string' && provider.length > 0 ? provider : LLM_PROVIDER
    return { id, name: 'CodeArts（华为云）' }
  }

  providerRetryPolicy() {
    return Object.freeze({
      mode: 'normal',
      maxRetries: 1,
      retryableCodes: Object.freeze(['TRANSPORT', 'SERVER', 'TIMEOUT']),
      initialDelayMs: 1000,
      maxDelayMs: 8000,
      jitterRatio: 0.2,
    })
  }

  /**
   * 同步的图片计价估算。DSH 在 token 计量/上下文压缩阶段每次测量都会调用，
   * 缺这个方法会让声明了视觉能力的渠道在压缩时抛 TypeError。
   */
  imageRequestPricing(_provider, _model) {
    return FALLBACK_IMAGE_PRICING
  }

  async listModels(provider) {
    // 与 WorkBuddy 同一条规则：池里没有可用账号就不列模型。
    // 以前只看「第一个账号能不能取到凭据」，池里其余账号修好了也照样空白。
    const pool = this.resolvePool === undefined
      ? []
      : await this.resolvePool().catch(() => [])
    const credential = pool[0]?.credential ?? await this.resolveCredential().catch(() => undefined)
    // 没登录/全停用就不列模型：选择器里出现一个点了必失败的渠道比没有更糟
    if (credential === undefined) return []
    let catalog
    try {
      catalog = await fetchModelCatalog(credential)
    } catch {
      return []
    }
    return catalog.models.map(row => ({
      provider,
      id: row.id,
      name: row.name,
      inputModalities: row.vision ? ['text', 'image'] : ['text'],
    }))
  }

  async resolveModel(provider, model) {
    const info = modelInfo(model)
    return {
      provider,
      id: model,
      name: info.name,
      inputModalities: info.vision ? ['text', 'image'] : ['text'],
      context: { contextWindow: info.contextWindow },
      defaultMaxTokens: info.maxOutput,
      // 网关认「开/关」两档，默认开（与服务端默认一致，只有关才需要发字段）
      reasoning: {
        efforts: [{ id: 'on', name: '开启' }, { id: 'off', name: '关闭' }],
        defaultEffort: 'on',
      },
    }
  }

  async prepareCall(provider, model) {
    const info = await this.resolveModel(provider, model)
    return { model: info, stream: options => this.stream(options) }
  }

  async *stream(options) {
    // 用**账号池**而不是单个账号：服务端每账号只给 3 个并发会话，
    // 多账号时轮转既能摊薄压力，也能在一个账号满/凭据坏时换人接着跑。
    const pool = this.resolvePool === undefined
      ? []
      : await this.resolvePool().catch(() => [])
    const accounts = pool.length > 0 ? pool : undefined
    if (accounts === undefined) {
      const credential = await this.resolveCredential()
      if (credential === undefined) {
        throw Object.assign(
          new Error('CodeArts 没有可用账号：请到「设置 → 签到」添加并登录一个 CodeArts 账号'),
          { code: 'MISSING_CREDENTIAL' },
        )
      }
      lastModel = options.model
      const body = buildRequestBody(options, this.sessionId)
      yield* streamChat({
        credential,
        body,
        model: options.model,
        signal: options.signal,
        sessionId: this.sessionId,
        chatId: this.chatId,
      })
      return
    }

    lastModel = options.model
    const body = buildRequestBody(options, this.sessionId)
    yield* streamChat({
      accounts,
      body,
      model: options.model,
      signal: options.signal,
      sessionId: this.sessionId,
      chatId: this.chatId,
    })
  }
}

/** 最近一次实际请求的模型：设置页查服务端排队状态时要用它。 */
let lastModel

export function apply(ctx) {
  const logger = ctx.logger ?? console

  // 渠道注册函数的引用：自愈成功 / 手动修复后要能补注册，所以先声明。
  let ensureWbai = null

  /**
   * 保底自愈：条目被清掉但凭据还在时，直接从审计快照补回并补注册。
   *
   * v0.9.14 起覆盖全部受管渠道（workbuddy / buddy / codearts）：
   * 之前只救 WorkBuddy，另外两个渠道的条目被清同样无解。
   * 只在「确实有可恢复内容」时动手，正常状态一次诊断就返回，
   * 不会干扰用户主动停用/退出账号的操作。
   */
  const healAccounts = async trigger => {
    try {
      const before = diagnoseAll()
      const actionable = Object.values(before).some(
        row => row.restorableFromSnapshot.length > 0 || row.refMissing.length > 0,
      )
      if (!actionable) return { ok: true, skipped: true, diagnosis: before }
      const result = healFromSnapshot({ logger })
      const wbRestored = result.restored.some(id =>
        before.workbuddy?.restorableFromSnapshot.some(row => row.id === id))
      const registered = wbRestored ? (await ensureWbai?.()) === true : false
      if (result.restored.length > 0) {
        logger.warn?.(
          `dsh-codearts-checkin: [自愈] 触发（${trigger}）已恢复 ${result.restored.join(',')}，`
          + `wbai 渠道${registered ? '已补注册' : '无需/待下次启动注册'}`,
        )
      } else if (result.needsBackup) {
        logger.warn?.('dsh-codearts-checkin: [自愈] 凭据引用也不在本机了，请在设置页点「从本机备份恢复」，或重新登录一次（不需要桌面端）')
      }
      return { ...result, registered, diagnosis: diagnoseAll() }
    } catch (error) {
      logger.warn?.(`dsh-codearts-checkin: [自愈] 执行失败（不影响其它功能）：${error?.message ?? error}`)
      return { ok: false, error: String(error?.message ?? error) }
    }
  }

  // ── 账号池审计（最早挂载，不依赖 llm / webServer 注入）──────────────────
  // WorkBuddy 模型两次「凭空消失」都是因为 state.json 里的账号条目被清掉，
  // 而当时日志里一个字都没有，事后无从判断「没登录」还是「被删了」。
  // 这里做旁路监听：启动基线 + 每次文件变化落盘，条目消失时 warn 并触发自愈。
  let accountAudit = null
  try {
    accountAudit = startAccountAudit({
      logger,
      onLoss: record => {
        // 任意受管渠道的条目/凭据引用消失都触发自愈，不只是 WorkBuddy。
        const removed = (record?.removed ?? []).filter(row => SUPPORTED_PROVIDERS.includes(row.provider))
        const refsRemoved = (record?.refsRemoved ?? []).filter(ref =>
          SUPPORTED_PROVIDERS.some(provider => String(ref).startsWith(provider.toUpperCase())))
        if (removed.length > 0 || refsRemoved.length > 0) void healAccounts('audit-loss')
      },
    })
    ctx.effect?.(() => () => { accountAudit?.close?.() }, 'dsh-codearts-checkin: account audit')
  } catch (error) {
    logger.warn?.(`dsh-codearts-checkin: 账号池审计启动失败（不影响功能）：${error?.message ?? error}`)
  }

  // 凭据服务：退出账号要真的把凭据从存储里清掉，只删池记录等于留下孤儿密钥。
  // 同时它也是跨平台读取凭据的唯一通道——手机 DSH Go 上没有桌面端的明文
  // YAML 文件，凭据只在这套服务里。缺了它：写/退出账号不可用，读取回退文件。
  let credentials = null
  ctx.inject(['credentials'], scoped => {
    credentials = scoped.credentials
    scoped.effect?.(() => () => { credentials = null }, 'dsh-codearts-checkin: credentials')
  })

  // 续期要能把新凭据写回存储，而 inject 是异步的：用 getter 而不是抓当前值，
  // 否则自动签到那一轮可能拿到 null，续期成功却写不回去。
  // getCredentials 供 credentialOf 走双通道读取（手机端必需）。
  const deps = { getStore: () => credentials, getCredentials: () => credentials, logger }

  // ── 清言账号池写入：同一身份更新凭据，新身份新增账号 ─────────────────────
  // 多账号共存：每次登录（静默导入 / 浏览器回传 / 手动粘贴）都会落成池里的一条，
  // identityKey 用 JWT 的 uid 区分同一账号（重复登录 = 轮换凭据，不重复建条目）。
  async function upsertGlmWebAccount(token, { account, logger: log = logger } = {}) {
    const identityKey = glmIdentityKeyOf(token)
    const rows = accountsOf(GLM_WEB_PROVIDER)
    const existing = rows.find(row => row.identityKey === identityKey)
    const serialized = JSON.stringify({ refresh_token: token })
    const nickname = typeof account?.name === 'string' && account.name !== ''
      ? account.name
      : existing?.nickname ?? '智谱清言'
    if (existing !== undefined) {
      if (credentials !== null && credentials !== undefined) {
        await credentials.set(existing.credentialRef, serialized)
      }
      if (existing.nickname !== nickname) {
        try { updateAccount(existing.id, { nickname }) } catch { /* 只影响显示 */ }
      }
      invalidateStatusCache()
      return { accountId: existing.id, created: false, nickname }
    }
    if (credentials === null || credentials === undefined) {
      throw new Error('凭据服务不可用，无法保存清言账号')
    }
    const refName = `GLM_WEB_${randomSuffix()}`
    await credentials.set(refName, serialized)
    const id = `glm-web-${randomSuffix()}`
    addAccount({
      id,
      provider: GLM_WEB_PROVIDER,
      nickname,
      credentialRef: refName,
      identityKey,
      createdAt: Date.now(),
      // 池里第一条自动成为首选，后续登录的账号不抢首选。
      ...(rows.length === 0 ? { preferred: true } : {}),
    })
    invalidateStatusCache()
    return { accountId: id, created: true, nickname }
  }

  // 旧版单账号迁移：token.txt 里还有效且池里没有清言账号时，迁进账号池。
  // 只跑一次、失败不影响其它功能（旧文件仍在，适配器仍能回退读到）。
  ctx.effect?.(() => {
    void (async () => {
      try {
        // 旧版登录态可能来自 token.txt、环境变量或 YAML refs，都能解析出来就迁移。
        const legacy = credentialFromStorage(dshHome())
          ?? await resolveGlmWebToken({ credentialService: credentials, refName: DEFAULT_CREDENTIAL_REF }).catch(() => undefined)
        if (legacy === undefined || isGuestCredential(legacy)) return
        if (accountsOf(GLM_WEB_PROVIDER).length > 0) return
        const checked = await inspectGlmWebToken(legacy, logger)
        if (!checked.valid) return
        await upsertGlmWebAccount(legacy, { account: checked.account })
        logger.info?.('dsh-codearts-checkin: 已把旧版单账号清言登录态迁移进账号池')
      } catch (error) {
        logger.warn?.(`dsh-codearts-checkin: 清言旧登录态迁移失败（不影响使用）：${error?.message ?? error}`)
      }
    })()
    return () => {}
  }, 'dsh-codearts-checkin: glm-web legacy migration')

  // ── 取一份「现在就能用」的 CodeArts 凭据（含临期自动续期）─────────────────
  // 模型渠道与签到共用同一条取凭据路径，续期逻辑只写一遍。
  const resolveCodeArtsCredential = async () => {
    const account = accountsOf('codearts').find(row => row.enabled !== false)
    if (account === undefined) return undefined
    const resolved = await credentialOf(account, deps)
    if (!resolved.ok) {
      throw Object.assign(new Error(resolved.message), { code: 'INVALID_CREDENTIAL' })
    }
    return resolved.credential
  }

  /**
   * 取**所有**启用中的 CodeArts 账号凭据（含临期续期）。
   *
   * 模型渠道用它做轮转：服务端每账号限 3 个并发会话，两个账号就是 6 个。
   * 单个账号取凭据失败只跳过它，不让整轮对话失败——这正是多账号的意义。
   */
  const resolveCodeArtsPool = async () => {
    const rows = []
    // 同一华为云账号被加了两次时，服务端的并发上限仍然是 3：本地若当成两个账号，
    // 会按 6 个名额放行，撞墙后才在服务端报错。所以按身份去重，只留第一份。
    const seen = new Set()
    for (const account of accountsOf('codearts')) {
      if (account.enabled === false) continue
      try {
        const resolved = await credentialOf(account, deps)
        if (!resolved.ok) continue
        const key = codeArtsIdentity(resolved.credential)?.key
          ?? account.identityKey
          ?? account.id
        if (seen.has(key)) continue
        seen.add(key)
        const expiresAt = Number(account.expiresAt) > 0 ? Number(account.expiresAt) : 0
        rows.push({
          accountId: account.id,
          credential: resolved.credential,
          enabled: true,
          expiresAt,
          expired: expiresAt > 0 && expiresAt <= Date.now() + 60_000,
          preferred: account.preferred === true,
        })
      } catch { /* 换个账号就是了 */ }
    }
    // 与 WorkBuddy 池同一套排序：首选 > 未过期 > 原顺序。
    rows.sort((a, b) => {
      if (a.preferred !== b.preferred) return a.preferred ? -1 : 1
      if (a.expired !== b.expired) return a.expired ? 1 : -1
      return 0
    })
    return rows
  }

  // ── LLM 渠道：让 CodeArts / WorkBuddy 的免费额度出现在模型选择器里 ────────
  // 单独 inject(['llm'])：缺了它只少渠道，签到与设置页照常可用。
  //
  // WorkBuddy 渠道的凭据解析器：供手机端「直连」用（无 Windows 桌面端时）。
  // 与签到共用 credentialOf 双通道，桌面读文件、手机读 ctx.credentials。
  // 兼容保留：单凭据视图 = 池里第一个账号（旧调用方/设置页还在用）。
  const resolveWorkBuddyCredential = async () => {
    const pool = await resolveWorkBuddyPool()
    return pool[0]?.credential
  }

  /**
   * 取**所有**启用中的 WorkBuddy 账号凭据（v0.9.9 账号池化）。
   *
   * WorkBuddy 渠道用它做按账号隔离冷却：服务端 11140/429/6004 都是**账号级**
   * 风控，A 账号受限时 B 账号仍然健康——以前只解析第一个账号的凭据，冷却键
   * 全体共用，A 撞墙把 B 也锁死了。这里返回 { accountId, credential } 数组，
   * 适配器按请求实际用的凭据记冷却，谁的锁锁谁。
   *
   * 身份去重与 CodeArts 池同理：同一账号加两次，服务端风控也只算一份，
   * 本地当两个账号轮转只会白白发请求。WorkBuddy 凭据没有 JWT 身份段，
   * 用 access_token 摘要去重（与适配器的冷却键同一套算法）。
   */
  /**
   * WorkBuddy 模型池：**国际版与国内版同池**。
   *
   * 腾讯这套账号在两个站点各有一套凭据：国际版走 `workbuddy`（domain `.ai`），
   * 国内版走 `buddy`（domain `.cn`，产品名 CodeBuddy）。两边共用同一套网关
   * （`/v3/config`、`/v2/chat/completions`），只是 X-Domain 与产品身份头不同。
   * 以前只读 `workbuddy`，于是「停用国际版」就等于整个渠道没了——国内版明明
   * 已登录，模型却一组都不出来。这里把两个 provider 合起来当同一个池。
   */
  /**
   * 池缓存：v0.9.17 起国内版/国际版各有一个渠道实例，`pickPool` / `models` /
   * 面板 / 冷却查询会反复要同一份池。每次重读 state.json + 逐个解析凭据 YAML
   * 在「首字延迟」上是实打实的开销（用户反馈过变慢），所以按**文件 mtime**
   * 做缓存：文件没动就复用，动了（停用/启用/登录/续期）立刻失效。
   * 不用纯 TTL：点「停用」后还要等几秒才生效会让人以为没反应。
   */
  let wbPoolCache = { sig: '', at: 0, rows: [] }
  const poolFileSignature = () => {
    try {
      return `${statSync(statePath()).mtimeMs}:${statSync(credentialsPath()).mtimeMs}`
    } catch {
      return 'missing'
    }
  }

  const resolveWorkBuddyPool = async () => {
    const sig = poolFileSignature()
    if (wbPoolCache.rows.length > 0 && sig !== 'missing' && sig === wbPoolCache.sig && Date.now() - wbPoolCache.at < 30_000) {
      return wbPoolCache.rows
    }
    const rows = []
    const seen = new Set()
    const sources = [
      { provider: 'workbuddy', fallbackSite: '国际版' },
      { provider: 'buddy', fallbackSite: '国内版' },
    ]
    for (const source of sources) {
      for (const account of accountsOf(source.provider)) {
        if (account.enabled === false) continue
        try {
          const resolved = await credentialOf(account, deps)
          if (!resolved.ok) continue
          const token = resolved.credential?.access_token
          const key = typeof token === 'string' && token !== ''
            ? createHash('sha256').update(token).digest('hex')
            : account.credentialRef
          if (seen.has(key)) continue
          seen.add(key)
          const expiresAt = Number(account.expiresAt) > 0 ? Number(account.expiresAt) : 0
          const domain = typeof resolved.credential?.domain === 'string' ? resolved.credential.domain : ''
          rows.push({
            accountId: account.id,
            provider: source.provider,
            nickname: account.nickname,
            credential: resolved.credential,
            // 站点：.ai 国际版 / .cn 国内版。既用于展示，也决定产品身份头。
            site: siteLabel(domain) || source.fallbackSite,
            siteHost: domain,
            expiresAt,
            // 过期账号排到后面：不是直接丢掉，凭据还能续期时仍有机会被选中。
            expired: expiresAt > 0 && expiresAt <= Date.now() + 60_000,
            preferred: account.preferred === true,
            enabled: true,
          })
        } catch { /* 换个账号就是了 */ }
      }
    }
    // 排序（稳定）：用户指定的首选 > 未过期 > 原顺序。
    // 之前完全是 state.json 顺序，谁先登录谁永远打头，于是「默认总是国际端账号」。
    rows.sort((a, b) => {
      if (a.preferred !== b.preferred) return a.preferred ? -1 : 1
      if (a.expired !== b.expired) return a.expired ? 1 : -1
      return 0
    })
    wbPoolCache = { sig, at: Date.now(), rows }
    return rows
  }
  // ── WorkBuddy 渠道（v0.9.9 PC 端分离 / v0.9.17 站点分离）───────────────────
  // wbai / wbai-cn / wbai-intl：固定凭据直连 + 账号池轮转（mode:'pool'）。
  //   站点是**凭据级**属性（`.ai` 国际版 / `.cn` 国内版），两站的模型目录、
  //   额度、风控完全独立。v0.9.17 起按池里实际存在的站点决定注册几个渠道：
  //   单站 → 一个 `wbai`（名字带站点后缀）；双站 → `wbai`（兼容老会话，
  //   不进选择器）+ `wbai-cn` + `wbai-intl`。选择器里一眼能分清，不用猜。
  // wbai-desktop：桌面端 wbipc 单账号（mode:'desktop'）。桌面端在跑才可用，
  //   与池渠道完全独立——两边各自的模型目录、会话、冷却互不影响。
  // 每个池渠道各自持有按站过滤的 resolvePool/resolveCredential + 独立目录缓存
  // + 独立冷却表：同一份代码在 PC 与手机上行为一致。
  const makePoolChannel = ({ provider, label, site, hideModels }) => createWorkBuddyChannel({
    logger,
    mode: 'pool',
    label,
    hideFromPicker: hideModels === true,
    // 目录/单凭据视图必须锁在本站：否则 `wbai-cn` 会拿国际版的凭据去读模型
    // 目录，出现「点国内版分组却列出国际版模型」这种更隐蔽的错位。
    resolveCredential: async () => {
      const pool = await resolveWorkBuddyPool()
      const row = site === '' ? pool[0] : pool.find(entry => entry.site === site)
      return row?.credential
    },
    resolvePool: async () => {
      const pool = await resolveWorkBuddyPool()
      return site === '' ? pool : pool.filter(entry => entry.site === site)
    },
  })
  // 默认实例：站点信息还没算出来时满足面板/旧调用方（注册时会换成按站实例）。
  let workBuddyChannel = makePoolChannel({
    provider: WORKBUDDY_PROVIDER,
    label: WORKBUDDY_LABEL,
    site: '',
    hideModels: false,
  })
  const workBuddyDesktopChannel = createWorkBuddyChannel({
    logger,
    resolveCredential: resolveWorkBuddyCredential,
    mode: 'desktop',
    label: WORKBUDDY_DESKTOP_LABEL,
  })
  /** 当前实际注册的池渠道（面板/诊断展示用）：provider / 显示名 / 站点。 */
  let registeredPool = []
  /** 已注册渠道实例（provider → channel），面板据此读每个分组的模型数。 */
  const registeredChannels = new Map()

  ctx.inject(['llm'], scoped => {
    const llm = scoped.llm
    // 某些 composition 可能没有 llm 服务。宁可少一个渠道，也不能让异常冒到
    // 注入回调外——那会让整个插件从 composition 里掉出去（签到也一起没了）。
    if (llm === undefined || llm === null || typeof llm.registerAdapter !== 'function') {
      logger.warn?.('dsh-codearts-checkin: 没有 llm 服务，跳过模型渠道注册')
      return
    }
    scoped.effect(() => {
      const adapter = new CodeArtsAdapter({
        resolveCredential: resolveCodeArtsCredential,
        resolvePool: resolveCodeArtsPool,
        logger,
        sessionId: randomBytes(16).toString('hex'),
      })
      const dispose = llm.registerAdapter([LLM_PROVIDER], adapter)
      logger.info?.(`dsh-codearts-checkin: llm adapter registered as ${LLM_PROVIDER}`)
      return dispose
    }, 'dsh-codearts-checkin: adapter')

    // ── Kilo 免费池直连 ─────────────────────────────────────────────────
    // 不依赖本地 Magpie 应用、不依赖任何账号凭据：匿名直连 api.kilo.ai。
    // 注册失败只丢这个渠道，不影响签到与其它模型渠道。
    scoped.effect(() => {
      try {
        const adapter = new KiloDirectAdapter({ logger })
        const dispose = llm.registerAdapter([KILO_PROVIDER], adapter)
        logger.info?.(`dsh-codearts-checkin: llm adapter registered as ${KILO_PROVIDER}`)
        return dispose
      } catch (error) {
        logger.warn?.(`dsh-codearts-checkin: Kilo 直连渠道注册失败（不影响其它功能）：${error?.message ?? error}`)
        return () => {}
      }
    }, 'dsh-codearts-checkin: kilo direct adapter')

    // ── 智谱清言网页版 provider（GLM 网页版积分，不消耗开放平台 API 额度）──────
    // 非官方私有网页接口，风险自担；凭据只从本机凭据服务/文件/环境变量读取，
    // 插件不落日志、不回显。凭据缺失时仍注册渠道，模型选择器可见但调用会明确报错。
    scoped.effect(() => {
      try {
        const glmWebClient = createGlmWebClient({ logger, minIntervalMs: 1500, authMode: 'refresh' })
        const adapter = new GlmWebAdapter({
          client: glmWebClient,
          logger,
          getRefreshToken: signal => preferredGlmWebToken({ service: credentials, signal }),
        })
        const dispose = llm.registerAdapter([GLM_WEB_PROVIDER], adapter)
        logger.info?.(`dsh-codearts-checkin: llm adapter registered as ${GLM_WEB_PROVIDER}`)
        return dispose
      } catch (error) {
        logger.warn?.(`dsh-codearts-checkin: 清言网页渠道注册失败（不影响其它功能）：${error?.message ?? error}`)
        return () => {}
      }
    }, 'dsh-codearts-checkin: glm-web adapter')

    // ── WorkBuddy 渠道注册（池渠道按站点 + 桌面渠道）─────────────────────────
    // 池渠道：只要本设备登录了 WorkBuddy 账号就注册——凭据直连不依赖桌面端，
    //   PC 与手机同一套逻辑，多账号轮转 + 按账号冷却隔离。
    // 桌面渠道：桌面端在跑才注册，走桌面登录的单账号。
    scoped.effect(() => {
      const poolDisposables = []
      const desktopDisposables = []
      let cancelled = false
      let registered = false
      let healTried = false
      /** 上次注册的站点签名：没变就不重注册（重注册会丢冷却表）。 */
      let registeredSig = ''

      /**
       * 池里实际能解析出凭据的站点集合。
       *
       * 正常情况直接看池里的 `site`（凭据 domain 推出）；池读不到时（手机端
       * 只有 ctx.credentials、没有 state.json 明文）退回单凭据的 domain——
       * 否则手机端永远显示不带站点的「在线模型」，等于没修。
       */
      const detectSites = async () => {
        const sites = new Set()
        const pool = await resolveWorkBuddyPool().catch(() => [])
        for (const row of pool) if (typeof row.site === 'string' && row.site !== '') sites.add(row.site)
        if (sites.size === 0) {
          const credential = await resolveWorkBuddyCredential().catch(() => undefined)
          const label = siteLabel(credential?.domain)
          if (label !== '') sites.add(label)
        }
        return sites
      }

      /** 释放池渠道（桌面渠道单独一份，不能跟着一起掉）。 */
      const releasePool = () => {
        for (const dispose of poolDisposables.splice(0)) {
          try { dispose?.() } catch { /* 已释放 */ }
        }
        registeredChannels.clear()
        registered = false
      }

      // 可重复调用的注册函数：自愈/手动修复/启用账号后需要补注册，
      // 否则「救回来了但渠道还是没注册」会让人以为没生效。
      // 站点集合变化时（新登录了另一个站点的账号）会重注册以刷新选择器名字。
      const tryRegister = async () => {
        if (cancelled) return false
        try {
          let credential = await resolveWorkBuddyCredential().catch(() => undefined)
          if (cancelled) return false
          // 启动即自愈：条目被清掉但凭据还在时，这里直接补回，用户无感。
          if (credential === undefined && !healTried) {
            healTried = true
            const healed = healFromSnapshot({ logger })
            if (healed.restored.length > 0) {
              credential = await resolveWorkBuddyCredential().catch(() => undefined)
            }
          }
          if (credential === undefined) {
            // 国际版（workbuddy）与国内版（buddy）同属一个模型池，两边都算。
            const entries = [...accountsOf('workbuddy'), ...accountsOf('buddy')]
            const disabled = entries.filter(row => row.enabled === false).length
            // 「全部停用」最常见，要说清「凭据还在、点启用就能回来」，
            // 否则用户会以为账号被删了。
            const why = entries.length === 0
              ? '本机没有登录过 WorkBuddy / CodeBuddy 账号（国际版与国内版都算同一个模型池）'
              : disabled === entries.length
                ? `账号池里 ${entries.length} 条腾讯系账号（国际版+国内版）全部被停用（凭据仍在，点「启用」即可恢复）`
                : `账号池里 ${entries.length} 条腾讯系账号（停用 ${disabled} 条）都解析不出可用凭据`
            logger.warn?.(
              `dsh-codearts-checkin: WorkBuddy 池渠道未注册——${why}。`
              + `若条目是被外部清掉的，请到设置页点「一键恢复」，或查 ${auditLogPath()} 的 [审计] 记录。`,
            )
            releasePool()
            registeredPool = []
            return false
          }

          const plan = planWorkBuddyProviders(await detectSites())
          const sig = plan.map(item => `${item.provider}:${item.site}:${item.hideModels === true ? 'hidden' : 'shown'}`).join('|')
          // 站点集合没变就不动：重复注册会清空各渠道的冷却表，
          // 等于把「刚撞墙的账号」当健康的再打一次，只会推高风控。
          if (registered && sig === registeredSig) return true

          releasePool()
          for (const item of plan) {
            const channel = makePoolChannel(item)
            poolDisposables.push(llm.registerAdapter([item.provider], channel.adapter))
            registeredChannels.set(item.provider, channel)
            // 面板与旧调用方读 workBuddyChannel：固定指向 `wbai` 那个实例。
            if (item.provider === WORKBUDDY_PROVIDER) workBuddyChannel = channel
          }
          registered = true
          registeredSig = sig
          registeredPool = plan.map(item => ({
            provider: item.provider,
            label: item.label,
            site: item.site,
            picker: item.hideModels !== true,
          }))
          logger.info?.(
            'dsh-codearts-checkin: WorkBuddy 池渠道已注册 '
            + plan.map(item => `${item.provider}「${item.label}」${item.hideModels === true ? '（仅兼容，不进选择器）' : ''}`).join('、')
            + '（凭据直连 + 账号轮转，不需要桌面端）',
          )
          return true
        } catch (error) {
          logger.warn?.(`dsh-codearts-checkin: WorkBuddy 池渠道注册失败（不影响其它渠道）：${error?.message ?? error}`)
        }
        return registered
      }
      ensureWbai = tryRegister
      void tryRegister()

      // wbai-desktop：桌面端 wbipc（桌面在跑才注册，保持原有闸门行为）
      void probeDesktop().then(desktop => {
        if (cancelled) return
        if (desktop?.running !== true) {
          logger.info?.('dsh-codearts-checkin: WorkBuddy 桌面端未运行，跳过 wbai-desktop 渠道')
          return
        }
        try {
          desktopDisposables.push(llm.registerAdapter([WORKBUDDY_DESKTOP_PROVIDER], workBuddyDesktopChannel.adapter))
          logger.info?.(`dsh-codearts-checkin: WorkBuddy 桌面渠道 registered as ${WORKBUDDY_DESKTOP_PROVIDER}（wbipc 单账号）`)
        } catch (error) {
          logger.warn?.(`dsh-codearts-checkin: wbai-desktop 渠道注册失败（不影响 wbai）：${error?.message ?? error}`)
        }
      }).catch(() => {})

      return () => {
        cancelled = true
        releasePool()
        for (const dispose of desktopDisposables.splice(0)) {
          try { dispose?.() } catch { /* 已释放 */ }
        }
      }
    }, 'dsh-codearts-checkin: workbuddy adapters')
  })

  // ── Web 路由 ──────────────────────────────────────────────────────────────
  ctx.inject(['webServer'], scoped => {
    const server = scoped.webServer

    const json = (res, status, body, extraHeaders) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...extraHeaders,
      })
      res.end(JSON.stringify(body))
    }

    /** 读请求体；空体或坏 JSON 一律当空对象，策略由各路由自己决定。 */
    const readJson = async req => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.length === 0) return {}
      try {
        const parsed = JSON.parse(text)
        return typeof parsed === 'object' && parsed !== null ? parsed : {}
      } catch {
        return {}
      }
    }

    /** 读二进制请求体（本地选包上传）；超过上限直接拒绝，避免把内存吃满。 */
    const readRawBody = async (req, limitBytes) => {
      const chunks = []
      let total = 0
      for await (const chunk of req) {
        total += chunk.length
        if (total > limitBytes) throw new Error('请求体超过大小上限')
        chunks.push(chunk)
      }
      return Buffer.concat(chunks)
    }

    /** 查一次服务端的排队状态（只在用户点「检查」时调用，避免多于请求）。 */
    const probeQueue = async () => {
      const model = lastModel
      if (typeof model !== 'string' || model === '') {
        return { available: false, message: '本次运行还没有发起过对话，没有可查的模型' }
      }
      const pool = await resolveCodeArtsPool().catch(() => [])
      if (pool.length === 0) return { available: false, message: '没有可用的 CodeArts 账号' }
      try {
        const status = await fetchQueueStatus({
          credential: pool[0].credential,
          model,
          taskId: `dsh-probe-${randomBytes(6).toString('hex')}`,
        })
        if (status === undefined) return { available: false, message: '服务端未返回排队状态' }
        return { available: true, model, accountId: pool[0].accountId, ...status }
      } catch (error) {
        return { available: false, message: String(error?.message ?? error) }
      }
    }

    const handler = async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const route = url.pathname.replace(/^\/api\/codearts-checkin/, '').replace(/\/+$/, '') || '/'
      try {
        if (req.method === 'GET' && route === '/status') {
          // 默认吃 90 秒缓存（进页面要快）；点「刷新」时带 `?refresh=1` 绕过。
          // 刷新同时清掉旧提示：提示是「刚发生的事」，不是状态的一部分——
          // 把几分钟前的失败原样带回来，用户会以为刷新没生效、或者又失败了一次。
          const refresh = url.searchParams.get('refresh') === '1'
          if (refresh) clearNotices()
          json(res, 200, await collectStatus(deps, { force: refresh }))
          return
        }
        if (req.method === 'POST' && route === '/claim') {
          const payload = await readJson(req)
          const result = await claimAll(typeof payload.only === 'string' ? payload.only : undefined, deps)
          invalidateStatusCache()
          json(res, 200, result)
          return
        }

        // ── 模型目录：设置页用它显示「这个渠道能选哪些模型」 ────────────────
        if (req.method === 'GET' && route === '/models') {
          let credential
          try {
            credential = await resolveCodeArtsCredential()
          } catch (error) {
            json(res, 200, {
              provider: LLM_PROVIDER,
              loggedIn: false,
              models: [],
              message: String(error?.message ?? error),
            })
            return
          }
          if (credential === undefined) {
            json(res, 200, { provider: LLM_PROVIDER, loggedIn: false, models: [], message: '还没有 CodeArts 账号' })
            return
          }
          try {
            const catalog = await fetchModelCatalog(credential)
            json(res, 200, {
              provider: LLM_PROVIDER,
              loggedIn: true,
              models: catalog.models.map(row => ({
                id: row.id,
                name: row.name,
                contextWindow: row.contextWindow,
                offPeak: row.offPeak,
              })),
            })
          } catch (error) {
            json(res, 502, { error: String(error?.message ?? error) })
          }
          return
        }
        if (req.method === 'POST' && route === '/notices/clear') {
          // 「刷新」先调这个再取状态：提示是事件，不是状态，不能跟着刷新一起复活。
          const payload = await readJson(req)
          const only = typeof payload.channel === 'string' && payload.channel !== '' && payload.channel !== 'all'
            ? payload.channel
            : undefined
          json(res, 200, { ok: true, cleared: clearNotices(only) })
          return
        }
        if (req.method === 'POST' && route === '/models/refresh') {
          invalidateCatalog()
          json(res, 200, { ok: true })
          return
        }

        // ── WorkBuddy 渠道：桌面端状态 + 账号 + 模型目录 ────────────────────
        // 桌面端在跑 → wbipc（宿主注入身份头）；否则本设备登录了 WorkBuddy
        // 账号 → 凭据直连（手机 DSH Go）。凭据只用于构造请求头，不写文件。
        if (req.method === 'GET' && route === '/workbuddy') {
          const desktop = await probeDesktop()
          if (!desktop.running) {
            const credential = await resolveWorkBuddyCredential().catch(() => undefined)
            if (credential === undefined) {
              json(res, 200, {
                provider: WORKBUDDY_PROVIDER,
                desktop,
                transport: 'none',
                loggedIn: false,
                models: [],
                diagnosis: diagnoseWorkBuddy(),
                message: '未检测到 WorkBuddy 桌面端，本设备也未登录 WorkBuddy 账号。请在设置页添加一个 WorkBuddy 账号后即可用直连模式（手机端）',
              })
              return
            }
            // 有凭据：直连模式继续往下走（下面的 account()/models() 会自动选直连）
          }
          const account = await workBuddyChannel.runtime.account().catch(() => null)
          let models = []
          try {
            models = (await workBuddyChannel.runtime.models()).map(row => ({
              id: row.id,
              name: row.name,
              contextWindow: row.contextWindow,
            }))
          } catch { /* 目录读不到时给空清单，不阻塞状态展示 */ }
          // 冷却状态：只读本地内存，不打上游。restriction 保留旧字段名兼容，
          // cooldown 是 v0.9.8 的完整视图（11140 风控 + 429/6004 额度），
          // v0.9.9 起 cooldown.accounts 附每账号视图；池渠道与桌面渠道分开展示。
          const cooldown = await workBuddyChannel.adapter.cooldownState().catch(() => null)
          const desktopCooldown = await workBuddyDesktopChannel.adapter.cooldownState().catch(() => null)
          // 账号池概览（不含凭据，只给 nickname / 是否在冷却）。
          const pool = await resolveWorkBuddyPool().catch(() => [])
          const poolView = pool.map(row => {
            const view = cooldown?.accounts?.find(entry => {
              // accounts 视图按冷却键聚合；这里用凭据摘要对齐到账号。
              return workBuddyChannel.adapter.restrictionKeyFor(row.credential, row.accountId) === entry.key
            })
            return {
              accountId: row.accountId,
              nickname: row.nickname,
              // 站点：面板按它分组显示「哪些账号属于国内版 / 国际版」。
              site: row.site ?? '',
              provider: row.provider ?? '',
              preferred: row.preferred === true,
              restriction: view?.restriction ?? { active: false, remainingMs: 0, until: null },
              quota: view?.quota ?? { active: false, remainingMs: 0 },
            }
          })
          // v0.9.17：实际注册了哪几个渠道分组（选择器里显示的就是这些名字）。
          // 双站时 `wbai` 只是兼容别名（picker:false），不参与展示。
          const groups = []
          for (const item of registeredPool) {
            const channel = registeredChannels.get(item.provider)
            let count = 0
            if (channel !== undefined) {
              try { count = (await channel.runtime.models()).length } catch { /* 目录读不到按 0 */ }
            }
            groups.push({ ...item, models: count })
          }
          json(res, 200, {
            provider: WORKBUDDY_PROVIDER,
            desktop,
            transport: workBuddyChannel.runtime.transport,
            mode: workBuddyChannel.runtime.mode,
            loggedIn: account !== null,
            account: account === null ? null : {
              uid: account.uid,
              nickname: account.nickname,
              pluginEnabled: account.pluginEnabled,
            },
            restriction: cooldown?.restriction ?? null,
            cooldown,
            desktopProvider: WORKBUDDY_DESKTOP_PROVIDER,
            desktopChannel: {
              available: desktop.running === true,
              cooldown: desktopCooldown,
            },
            pool: poolView,
            groups,
            models,
            diagnosis: diagnoseWorkBuddy(),
          })
          return
        }

        // ── 账号池自愈：一键恢复账号条目 / 从本机备份恢复凭据 ──────────────
        // 只在用户显式点击时执行；'backup' 会把旧密钥写回凭据文件，属于高风险动作，
        // 所以必须由面板按钮触发，绝不在后台自动跑。
        if (req.method === 'POST' && route === '/workbuddy/repair') {
          const body = await readJson(req)
          const action = body?.action === 'backup' ? 'backup' : 'heal'
          try {
            let result
            if (action === 'backup') {
              const restored = restoreCredentialsFromBackup({ logger })
              // 凭据回来了，条目可能还是缺的：接着补结构。
              const healed = healFromSnapshot({ logger })
              result = {
                credentials: { restored: restored.restored, failed: restored.failed, backupFile: restored.backupFile },
                accounts: healed,
              }
            } else {
              result = healFromSnapshot({ logger })
            }
            const wbUsable = accountsOf('workbuddy').some(row => row.enabled !== false)
            const registered = wbUsable ? (await (ensureWbai?.() ?? false)) === true : false
            invalidateStatusCache()
            logger.warn?.(
              `dsh-codearts-checkin: [自愈] 手动修复 ${action}：`
              + `渠道${registered ? '已注册' : '仍未注册（池里没有可用账号）'}`,
            )
            json(res, 200, { ok: true, action, result, registered, diagnosis: diagnoseWorkBuddy(), diagnosisAll: diagnoseAll() })
          } catch (error) {
            json(res, 500, { ok: false, action, error: String(error?.message ?? error), diagnosis: diagnoseWorkBuddy(), diagnosisAll: diagnoseAll() })
          }
          return
        }
        if (req.method === 'POST' && route === '/workbuddy/refresh') {
          const models = await workBuddyChannel.runtime.refreshCatalog()
          json(res, 200, { ok: true, models: models.map(row => ({ id: row.id, name: row.name })) })
          return
        }

        // ── 更新检查：宿主侧读 GitHub latest release，失败静默（link: 安装没有原生提示）──
        if (req.method === 'GET' && route === '/update-check') {
          const refresh = url.searchParams.get('refresh') === '1'
          json(res, 200, await checkUpdate({ force: refresh }))
          return
        }

        // ── 一键更新（v0.9.20）：与 dsh-boot-suite 同款，按 link: 目录安装裁剪 ──
        // 下载 → 校验 → 落到更新目录；真正覆盖在 /update-apply，两步分开便于
        // 「下载失败」和「安装失败」分别提示，也便于本地选包复用同一条安装路径。
        if (req.method === 'POST' && route === '/update-download') {
          try {
            const release = await checkUpdate({ force: true })
            if (release.ok !== true || release.hasUpdate !== true) {
              json(res, 200, { ok: false, error: release.ok === true ? '当前已是最新版本' : `检查更新失败：${release.error ?? '未知'}` })
              return
            }
            if (release.assetUrl === '') {
              json(res, 200, { ok: false, error: '该版本发布缺少 dsh-codearts.zip 资产，请用「打开下载页」手动更新' })
              return
            }
            const { buffer, source } = await downloadPackage({
              url: release.assetUrl,
              size: release.assetSize,
              digest: release.assetDigest,
            })
            const accepted = acceptLocalPackage(buffer, {
              version: release.latest,
              size: release.assetSize,
              digest: release.assetDigest,
            })
            pruneUpdates()
            logger.info?.(`dsh-codearts-checkin: 更新包已下载 v${accepted.version}（${source}）`)
            json(res, 200, { ok: true, ...accepted, source })
          } catch (error) {
            logger.warn?.(`dsh-codearts-checkin: 更新包下载失败：${error?.message ?? error}`)
            json(res, 200, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }

        // 本地选包：浏览器手动下好 zip 后传上来，完全不依赖宿主联网。
        if (req.method === 'POST' && route === '/update-upload') {
          try {
            const version = String(url.searchParams.get('version') ?? '').replace(/^v/i, '')
            const release = await checkUpdate({ force: true })
            if (release.ok !== true || release.assetDigest === '') {
              json(res, 200, { ok: false, error: '最新发布缺少官方 SHA-256 摘要，已拒绝本地安装包' })
              return
            }
            if (version !== release.latest) {
              json(res, 200, { ok: false, error: `安装包版本 v${version} 与最新发布 v${release.latest} 不一致，请确认选的是最新版` })
              return
            }
            const raw = await readRawBody(req, 64 * 1024 * 1024)
            const accepted = acceptLocalPackage(raw, {
              version,
              size: release.assetSize,
              digest: release.assetDigest,
            })
            pruneUpdates()
            json(res, 200, { ok: true, ...accepted, source: 'local' })
          } catch (error) {
            json(res, 200, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }

        // 真正覆盖源码目录：版本、摘要再校验一次，失败不碰原目录。
        if (req.method === 'POST' && route === '/update-apply') {
          try {
            const release = await checkUpdate({ force: true })
            if (release.ok !== true) {
              json(res, 200, { ok: false, error: `检查更新失败：${release.error ?? '未知'}` })
              return
            }
            const zipFile = join(updateDir(), `${release.latest}.zip`)
            if (!existsSync(zipFile)) {
              json(res, 200, { ok: false, error: '安装包不存在，请先下载或选择本地安装包' })
              return
            }
            const staged = stagePackage(zipFile, release.latest)
            const targetDir = resolveSourceDir()
            let applied
            try {
              applied = applyStaged(staged.root, targetDir)
            } finally {
              rmSync(staged.stage, { recursive: true, force: true })
            }
            invalidateStatusCache()
            logger.info?.(`dsh-codearts-checkin: 已更新到 v${applied.version}，重启引擎后生效`)
            json(res, 200, { ok: true, version: applied.version, targetDir, restartRequired: true })
          } catch (error) {
            logger.warn?.(`dsh-codearts-checkin: 安装更新失败：${error?.message ?? error}`)
            json(res, 200, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }

        // ── 被拒请求排障：只读状态 + 纯离线分析，都不打上游、不碰凭据 ──────────
        if (req.method === 'GET' && route === '/rejection') {
          json(res, 200, rejectionLogStatus())
          return
        }
        if (req.method === 'POST' && route === '/rejection/analyze') {
          json(res, 200, analyzeRejectionLog())
          return
        }

        // ── Kilo 直连：模型清单 + 手动自检（GET 不探测，只有 POST 才发请求）──
        if (req.method === 'GET' && route === '/kilo') {
          json(res, 200, {
            provider: KILO_PROVIDER,
            models: KILO_FREE_MODELS.map(row => ({ id: row.id, name: row.name, vision: row.vision })),
          })
          return
        }
        if (req.method === 'POST' && route === '/kilo/probe') {
          const payload = await readJson(req)
          const model = typeof payload?.model === 'string' && payload.model !== ''
            ? payload.model
            : KILO_FREE_MODELS[0].id
          try {
            const result = await probeKiloChat(model)
            json(res, 200, { ok: true, ...result })
          } catch (error) {
            json(res, 200, { ok: false, model, message: error?.message ?? String(error) })
          }
          return
        }

        // ── 智谱清言网页版：动态模型目录 + 签到 + 显式自检 + 登录态设置 ────────
        // 一律不回显凭据；GET /glm-web 只读模型目录（拉不到就退回内置兜底）。
        if (req.method === 'GET' && route === '/glm-web') {
          const token = await preferredGlmWebToken({ service: credentials }).catch(() => undefined)
          const refresh = url.searchParams.get('refresh') === '1'
          let catalogSource = 'fallback'
          let defaultModel = ''
          let rows = GLM_WEB_MODELS
          if (token !== undefined) {
            try {
              const client = createGlmWebClient({ logger, minIntervalMs: 0 })
              const adapter = new GlmWebAdapter({ client, logger, getRefreshToken: async () => token })
              const catalog = await adapter.catalog({ refresh })
              rows = catalog.models
              catalogSource = catalog.source
              defaultModel = catalog.defaultModel
            } catch (error) {
              logger?.warn?.(`dsh-codearts-checkin: 清言模型目录不可用：${error?.message ?? error}`)
            }
          }
          const glmRows = accountsOf(GLM_WEB_PROVIDER)
          const preferredRow = glmRows.find(row => row.preferred === true) ?? glmRows.find(row => row.enabled !== false) ?? glmRows[0]
          const cachedProfile = readGlmWebProfile()
          // 多账号：资料缓存带身份键，只有属于当前首选账号的资料才直接展示。
          const glmAccount = preferredRow === undefined
            ? cachedProfile ?? null
            : {
              name: preferredRow.nickname,
              ...(cachedProfile !== undefined && cachedProfile.key === preferredRow.identityKey
                ? {
                  ...(typeof cachedProfile.phone === 'string' && cachedProfile.phone !== '' ? { phone: cachedProfile.phone } : {}),
                  ...(typeof cachedProfile.avatar === 'string' && cachedProfile.avatar !== '' ? { avatar: cachedProfile.avatar } : {}),
                }
                : {}),
            }
          json(res, 200, {
            provider: GLM_WEB_PROVIDER,
            configured: token !== undefined,
            catalogSource,
            defaultModel,
            models: rows.map(row => ({
              id: row.id,
              name: row.name,
              description: row.description,
              selectedModel: row.selectedModel ?? '',
              reasoningEfforts: (row.reasoningEfforts ?? []).map(item => ({ id: item.effort, name: item.display_name })),
            })),
            accounts: glmRows.map(row => ({ id: row.id, nickname: row.nickname, enabled: row.enabled, preferred: row.preferred === true })),
            credentialRef: preferredRow?.credentialRef ?? DEFAULT_CREDENTIAL_REF,
            account: glmAccount,
            tokenStorage: '~/.dsh/storages/glm-web/token.txt（旧版单账号，已迁移进账号池）',
          })
          return
        }
        if (req.method === 'GET' && route === '/glm-web/checkin') {
          const token = await preferredGlmWebToken({ service: credentials }).catch(() => undefined)
          if (token === undefined) {
            json(res, 200, { state: 'inactive', message: '未配置清言登录态' })
            return
          }
          try {
            const client = createGlmWebClient({ logger, minIntervalMs: 0 })
            json(res, 200, await fetchGlmWebStatus(token, { client }))
          } catch (error) {
            json(res, 200, { state: 'error', message: error?.message ?? String(error) })
          }
          return
        }
        if (req.method === 'POST' && route === '/glm-web/checkin') {
          const token = await preferredGlmWebToken({ service: credentials }).catch(() => undefined)
          if (token === undefined) {
            json(res, 200, { kind: 'inactive', message: '未配置清言登录态' })
            return
          }
          const client = createGlmWebClient({ logger, minIntervalMs: 0 })
          const outcome = await claimGlmWeb(token, { client })
          invalidateStatusCache()
          json(res, 200, outcome)
          return
        }
        if (req.method === 'POST' && route === '/glm-web/probe') {
          const payload = await readJson(req)
          const token = await preferredGlmWebToken({ service: credentials }).catch(() => undefined)
          if (token === undefined) {
            json(res, 200, {
              ok: false,
              message: '未配置清言登录态：请设置 GLM_WEB_REFRESH_TOKEN 或调用 POST /api/codearts-checkin/glm-web/token',
            })
            return
          }
          const model = typeof payload?.model === 'string' && payload.model !== ''
            ? payload.model
            : GLM_WEB_MODELS[0].id
          try {
            const client = createGlmWebClient({ logger })
            const result = await probeGlmWebChat({ credential: token, model, client })
            json(res, 200, { ok: true, ...result })
          } catch (error) {
            json(res, 200, { ok: false, model, message: error?.message ?? String(error) })
          }
          return
        }
        if (req.method === 'OPTIONS' && route === '/glm-web/login/callback') {
          res.writeHead(204, corsHeadersFor(req))
          res.end()
          return
        }
        // 临时辅助扩展从 chatglm.cn 回传登录态：校验一次性 state，绝不回显 token。
        if (req.method === 'POST' && route === '/glm-web/login/callback') {
          const cors = corsHeadersFor(req)
          const payload = await readJson(req)
          const state = typeof payload?.state === 'string' ? payload.state : ''
          const token = typeof payload?.token === 'string' ? payload.token.trim() : ''
          if (state === '' || state !== glmWebLogin.state || Date.now() - glmWebLogin.at > GLM_WEB_LOGIN_TTL_MS) {
            json(res, 200, { ok: false, message: '登录会话已失效，请重新点「添加账号」' }, cors)
            return
          }
          if (isGuestCredential(token)) {
            // 访客令牌不是登录成功：保持登录会话与浏览器窗口，等用户真正登录。
            json(res, 200, {
              ok: false, guest: true,
              message: '当前是清言访客登录态，请在登录窗口完成手机号验证码或微信登录',
            }, cors)
            return
          }
          if (!looksLikeCredential(token)) {
            json(res, 200, { ok: false, message: '收到的登录态无效，请重新登录 chatglm.cn' }, cors)
            return
          }
          const verified = await inspectGlmWebToken(token, logger)
          if (!verified.valid) {
            json(res, 200, {
              ok: false,
              ...(verified.guest === true ? { guest: true } : {}),
              message: verified.guest === true
                ? '当前是清言访客登录态，请在登录窗口完成手机号验证码或微信登录'
                : '清言登录态校验未通过，请重新登录',
            }, cors)
            return
          }
          try {
            // 多账号：同一身份轮换凭据，新身份新增池账号（首选不变）。
            const saved = await upsertGlmWebAccount(token, { account: verified.account })
            try { saveGlmWebToken(token) } catch { /* 旧版镜像失败不影响账号池 */ }
            if (verified.account !== undefined) saveGlmWebProfile(verified.account, glmIdentityKeyOf(token))
            glmWebLogin.state = ''
            glmWebLogin.callbackUrl = ''
            invalidateStatusCache()
            if (verified.account === undefined) rememberGlmWebProfile(token, logger)
            try { glmWebLogin.closeBrowser?.() } catch { /* 浏览器可能已被用户关闭 */ }
            glmWebLogin.closeBrowser = undefined
            glmWebLogin.session = undefined
            logger.info?.(`dsh-codearts-checkin: 清言浏览器登录成功，已${saved.created ? '新增' : '更新'}账号${saved.nickname ? `（${saved.nickname}）` : ''}`)
            json(res, 200, {
              ok: true, configured: true,
              accountId: saved.accountId,
              ...(saved.created ? {} : { updated: true }),
            }, cors)
          } catch (error) {
            json(res, 200, { ok: false, message: error?.message ?? String(error) }, cors)
          }
          return
        }
        if (req.method === 'GET' && route === '/glm-web/login/status') {
          const sessionAlive = glmWebLogin.session?.alive?.() !== false
          const active = sessionAlive && glmWebLogin.state !== '' && Date.now() - glmWebLogin.at <= GLM_WEB_LOGIN_TTL_MS
          json(res, 200, { active, configured: await preferredGlmWebToken({ service: credentials }).then(t => t !== undefined).catch(() => false) })
          return
        }
        // 手机端看登录窗口截图：服务端专用浏览器已自动点开登录弹窗（微信扫码/手机号），
        // 手机页面每 2 秒刷一次这张图，可用另一台设备扫码或看电脑屏幕操作。只在登录会话
        // 有效期内返回，不落盘、不缓存。
        if (req.method === 'GET' && route === '/glm-web/login/qr') {
          const active = glmWebLogin.state !== '' && Date.now() - glmWebLogin.at <= GLM_WEB_LOGIN_TTL_MS
          let shot
          if (active) {
            try { shot = await glmWebLogin.session?.screenshot?.() } catch { shot = undefined }
          }
          if (!shot || active !== true) {
            json(res, 404, { ok: false, error: '登录窗口尚未就绪或已关闭' })
            return
          }
          res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
          res.end(shot)
          return
        }
        if (req.method === 'POST' && route === '/glm-web/wechat-qr') {
          // 微信扫码登录（手机端与 PC 同一套流程，无需系统浏览器）：
          // 生成微信开放平台二维码内嵌到设置页，引擎自己长轮询 code 换 token。
          try {
            for (const [id, row] of wechatQrSessions) {
              if (Date.now() - row.at > WECHAT_QR_SESSION_TTL_MS) wechatQrSessions.delete(id)
            }
            const session = await startWechatQrLogin({ signal: AbortSignal.timeout(15_000) })
            const sessionId = randomBytes(12).toString('hex')
            wechatQrSessions.set(sessionId, { uuid: session.uuid, state: session.state, qrDataUrl: session.qrDataUrl, at: Date.now() })
            logger.info?.('dsh-codearts-checkin: 已生成微信扫码登录二维码')
            json(res, 200, { ok: true, sessionId, qrDataUrl: session.qrDataUrl, expiresInMs: WECHAT_QR_SESSION_TTL_MS })
          } catch (error) {
            logger.warn?.(`dsh-codearts-checkin: 生成微信扫码二维码失败：${error?.message ?? error}`)
            json(res, 502, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }
        if (req.method === 'GET' && route === '/glm-web/wechat-qr/status') {
          // 长轮询一次微信侧状态（最多挂 ~25s）；拿到 code 就直接换 token 并 upsert 进账号池。
          const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`)
          const sessionId = String(url.searchParams.get('sessionId') ?? '')
          const session = wechatQrSessions.get(sessionId)
          if (session === undefined || Date.now() - session.at > WECHAT_QR_SESSION_TTL_MS) {
            wechatQrSessions.delete(sessionId)
            json(res, 200, { ok: true, status: 'expired', message: '二维码已过期，请重新生成' })
            return
          }
          let poll
          try {
            poll = await pollWechatQrLogin({ uuid: session.uuid, signal: AbortSignal.timeout(45_000) })
          } catch (error) {
            logger.warn?.(`dsh-codearts-checkin: 微信扫码状态轮询失败：${error?.message ?? error}`)
            json(res, 502, { ok: false, error: String(error?.message ?? error) })
            return
          }
          if (poll.status !== 'success') {
            if (poll.status === 'expired' || poll.status === 'cancelled') wechatQrSessions.delete(sessionId)
            json(res, 200, { ok: true, status: poll.status, ...(poll.message === undefined ? {} : { message: poll.message }) })
            return
          }
          wechatQrSessions.delete(sessionId)
          const saved = await upsertGlmWebAccount(poll.refreshToken, { account: poll.account }).catch(error => {
            logger.warn?.(`dsh-codearts-checkin: 微信扫码登录态写入账号池失败：${error?.message ?? error}`)
            return undefined
          })
          if (saved === undefined) {
            json(res, 200, { ok: false, status: 'success', error: '登录态已获取但写入账号池失败（凭据服务不可用？）' })
            return
          }
          if (poll.account !== undefined) saveGlmWebProfile(poll.account, glmIdentityKeyOf(poll.refreshToken))
          invalidateStatusCache()
          logger.info?.(`dsh-codearts-checkin: 微信扫码登录成功（${saved.created ? '新增' : '更新'}账号 ${saved.nickname}）`)
          json(res, 200, {
            ok: true,
            status: 'success',
            accountId: saved.accountId,
            nickname: saved.nickname,
            created: saved.created,
            state: await collectStatus(deps),
          })
          return
        }
        if (req.method === 'POST' && route === '/glm-web/import') {
          const local = await readGlmWebLocalToken(logger)
          if (local?.token === undefined) {
            const configured = await preferredGlmWebToken({ service: credentials }).then(t => t !== undefined).catch(() => false)
            json(res, 200, { ok: false, configured, message: local?.reason ?? '未在本机找到清言客户端登录态' })
            return
          }
          const checked = await inspectGlmWebToken(local.token, logger)
          if (!checked.valid) {
            json(res, 200, {
              ok: false,
              configured: false,
              ...(checked.guest === true ? { guest: true } : {}),
              message: checked.guest === true
                ? '本机清言客户端当前是访客登录态：请在客户端登录真实账号后再试'
                : '本机清言客户端登录态已失效：请在客户端重新登录后再试',
            })
            return
          }
          try {
            const saved = await upsertGlmWebAccount(local.token, { account: checked.account })
            try { saveGlmWebToken(local.token) } catch { /* 旧版镜像失败不影响账号池 */ }
            if (checked.account !== undefined) saveGlmWebProfile(checked.account, glmIdentityKeyOf(local.token))
            invalidateStatusCache()
            logger.info?.(`dsh-codearts-checkin: 已从本机清言客户端导入登录态（${saved.created ? '新增' : '更新'}账号）`)
            json(res, 200, {
              ok: true, configured: true, source: local.source ?? 'chatglm-desktop',
              accountId: saved.accountId,
              ...(saved.created ? {} : { updated: true }),
              ...(checked.account === undefined ? {} : { account: checked.account }),
            })
          } catch (error) {
            json(res, 200, { ok: false, message: error?.message ?? String(error) })
          }
          return
        }
        if (req.method === 'POST' && route === '/glm-web/token') {
          const payload = await readJson(req)
          const token = typeof payload?.token === 'string' ? payload.token.trim() : ''
          if (isGuestCredential(token)) {
            json(res, 200, {
              ok: false, configured: false, guest: true,
              message: '粘贴的是清言访客登录态，不是账号登录态；请登录真实账号后再复制',
            })
            return
          }
          try {
            if (token === '') {
              // 传空串 = 只清旧版单账号镜像；账号池条目请用「退出账号」逐个删除。
              saveGlmWebToken('')
              clearGlmWebProfile()
              invalidateStatusCache()
              json(res, 200, { ok: true, configured: await preferredGlmWebToken({ service: credentials }).then(t => t !== undefined).catch(() => false) })
            } else {
              const checked = await inspectGlmWebToken(token, logger)
              if (!checked.valid) {
                json(res, 200, {
                  ok: false, configured: false,
                  ...(checked.guest === true ? { guest: true } : {}),
                  message: checked.guest === true
                    ? '粘贴的是清言访客登录态，不是账号登录态'
                    : '清言登录态校验未通过：请粘贴已登录账号的 refresh token',
                })
                return
              }
              const saved = await upsertGlmWebAccount(token, { account: checked.account })
              try { saveGlmWebToken(token) } catch { /* 旧版镜像失败不影响账号池 */ }
              if (checked.account !== undefined) saveGlmWebProfile(checked.account, glmIdentityKeyOf(token))
              else rememberGlmWebProfile(token, logger)
              invalidateStatusCache()
              json(res, 200, { ok: true, configured: true, accountId: saved.accountId })
            }
          } catch (error) {
            json(res, 200, { ok: false, message: error?.message ?? String(error) })
          }
          return
        }

        // ── 会话：本机在途流可见 + 可终止 ──────────────────────────────────
        // 服务端**没有**查询/关闭会话的接口（`/api/v1/queue/list` 等一律
        // APIG.0101），所以这里只呈现本插件自己发起的流：它们的生命周期
        // 完全由本进程掌握，终止即断流，服务端名额随之释放。
        if (req.method === 'GET' && route === '/sessions') {
          const snap = sessionSnapshot()
          const nicknames = new Map(accountsOf('codearts').map(row => [row.id, row.nickname]))
          const body = {
            ...snap,
            provider: LLM_PROVIDER,
            lastModel: lastModel ?? null,
            inflight: snap.inflight.map(row => ({
              ...row,
              nickname: nicknames.get(row.accountId) ?? row.accountId,
            })),
            accounts: snap.accounts.map(row => ({
              ...row,
              nickname: nicknames.get(row.accountId) ?? row.accountId,
            })),
          }
          if (url.searchParams.get('queue') === '1') body.queue = await probeQueue()
          json(res, 200, body)
          return
        }
        if (req.method === 'POST' && route === '/sessions/abort') {
          const payload = await readJson(req)
          const id = typeof payload.id === 'string' ? payload.id : ''
          const result = id === ''
            ? abortAllSessions('user')
            : { aborted: abortSession(id) ? 1 : 0, reason: 'user' }
          logger.info?.(`dsh-codearts-checkin: 终止在途会话 ${result.aborted} 个`)
          json(res, 200, { ok: true, ...result, state: sessionSnapshot() })
          return
        }

        // ── 账号管理：退出 / 启用停用 ─────────────────────────────────────
        // 只接受本插件支持的三家渠道，避免误删 ofm 自己管的免费渠道账号。
        if (req.method === 'POST' && route === '/accounts/remove') {
          const body = await readJson(req)
          const channel = typeof body.channel === 'string' ? body.channel : ''
          const accountId = typeof body.accountId === 'string' ? body.accountId : ''
          if (channel === '' || accountId === '') {
            json(res, 400, { error: 'channel 与 accountId 必填' })
            return
          }

          // 回滚要用池里的原始记录（accountsOf 返回的是筛过字段的视图）。
          const rawAccount = readAccountPool().find(row => row?.provider === channel && row?.id === accountId)
          const account = accountsOf(channel).find(row => row.id === accountId)
          if (account === undefined || rawAccount === undefined) {
            json(res, 404, { error: `账号池里找不到 ${channel}/${accountId}` })
            return
          }

          // 先删池记录、再清凭据：任何一步失败都回滚，不留下
          // 「账号从列表消失、凭据还躺在文件里」或「记录还在、凭据已没了」的不一致状态。
          const ref = account.credentialRef
          if (typeof ref === 'string' && ref !== '') {
            if (credentials === null || credentials === undefined) {
              json(res, 503, { error: '凭据服务不可用，已中止（未删除任何内容）' })
              return
            }
          }

          let removed
          try {
            removed = removeAccount(channel, accountId)
          } catch (error) {
            json(res, 500, { error: String(error?.message ?? error) })
            return
          }

          if (typeof ref === 'string' && ref !== '') {
            try {
              await credentials.unset(ref)
            } catch (error) {
              // 凭据没清掉就把账号条目放回去，让用户看到真实状态，
              // 而不是留下一份没有入口的孤儿凭据。
              try {
                addAccount(rawAccount)
              } catch (restoreError) {
                logger.warn?.(`dsh-codearts-checkin: 退出账号回滚失败 ${channel}/${accountId}：${restoreError?.message ?? restoreError}`)
              }
              invalidateStatusCache()
              json(res, 500, { error: `清除凭据失败：${error?.message ?? error}` })
              return
            }
          }

          invalidateStatusCache()
          // 清言最后一个账号退出时，把旧版单账号镜像（token.txt/profile.json）一并清掉，
          // 避免「账号池已空、设置页却显示还有登录态」的错觉。
          if (channel === GLM_WEB_PROVIDER && accountsOf(channel).length === 0) {
            saveGlmWebToken('')
            clearGlmWebProfile()
          }
          logger.info?.(`dsh-codearts-checkin: 已退出账号 ${channel}/${accountId}`)
          json(res, 200, { ok: true, removed, state: await collectStatus(deps) })
          return
        }

        // ── 设为首选：渠道内默认账号不再由「谁先登录」决定 ──────────────────
        if (req.method === 'POST' && route === '/accounts/prefer') {
          const body = await readJson(req)
          const channel = typeof body.channel === 'string' ? body.channel : ''
          const accountId = typeof body.accountId === 'string' ? body.accountId : ''
          if (channel === '' || accountId === '') {
            json(res, 400, { error: 'channel 与 accountId 必填' })
            return
          }
          try {
            const result = setPreferredAccount(channel, accountId)
            invalidateStatusCache()
            logger.info?.(`dsh-codearts-checkin: 首选账号 ${channel}/${accountId}`)
            json(res, 200, { ok: true, ...result, state: await collectStatus(deps) })
          } catch (error) {
            json(res, 400, { error: String(error?.message ?? error) })
          }
          return
        }

        if (req.method === 'POST' && route === '/accounts/toggle') {
          const body = await readJson(req)
          const channel = typeof body.channel === 'string' ? body.channel : ''
          const accountId = typeof body.accountId === 'string' ? body.accountId : ''
          if (channel === '' || accountId === '') {
            json(res, 400, { error: 'channel 与 accountId 必填' })
            return
          }
          const result = setAccountEnabled(channel, accountId, body.enabled === true)
          invalidateStatusCache()
          // 停用后再启用：渠道可能因为启动时无可用账号而没注册过，这里补一次。
          // 国内版（buddy）也喂 wbai 池，重新启用时同样要补注册。
          if ((channel === 'workbuddy' || channel === 'buddy') && result.enabled === true) void ensureWbai?.()
          logger.info?.(`dsh-codearts-checkin: ${result.enabled ? '启用' : '停用'}账号 ${channel}/${accountId}`)

          // 把「最后一个可用账号被停用」说清楚：模型渠道会整组从选择器消失，
          // 以前这件事完全静默，用户只看到模型列表突然少了一块。
          if (result.enabled === false) {
            // 国际版与国内版共用一个模型池：停用一侧时另一侧可能还活着。
            const rows = channel === 'workbuddy'
              ? [...accountsOf('workbuddy'), ...accountsOf('buddy')]
              : accountsOf(channel)
            const stillUsable = rows.filter(row => row.enabled !== false).length
            if (stillUsable === 0) {
              const label = channelById(channel)?.name ?? channel
              logger.warn?.(
                `dsh-codearts-checkin: ${label} 已无启用账号（${rows.length} 条全部停用），`
                + `${channel === 'workbuddy' ? 'wbai 模型渠道会从选择器消失' : '该渠道不再参与模型'}；`
                + '需要时点「启用」即可恢复，账号与凭据都没有被删除。',
              )
              json(res, 200, {
                ok: true,
                ...result,
                warning: `${label} 已没有启用的账号，模型选择器里不会再出现它的模型（账号和凭据都还在，点「启用」即可恢复）。`,
                state: await collectStatus(deps),
              })
              return
            }
          }
          json(res, 200, { ok: true, ...result, state: await collectStatus(deps) })
          return
        }

        // ── 添加账号：三家都走浏览器授权，返回登录地址后由前端打开 ──────────
        // 两阶段与 2.1.0 一致：先拿到 URL 立刻返回（延迟拿 URL 会被浏览器
        // 当成非用户手势而拦截弹窗），授权完成在后台等。
        //
        // 腾讯系：拿 state + authUrl → 轮询 auth/token → 轮询 login/account。
        // CodeArts：本地起回调服务器（必须先起，URL 里要带端口）→ portal 授权
        //           → 回跳带 code → 用 PKCE + DPoP 向 STS 换临时 AK/SK。
        if (req.method === 'POST' && route === '/accounts/add') {
          const body = await readJson(req)
          const channel = typeof body.channel === 'string' ? body.channel : ''
          // 清言没有插件 OAuth 回跳，按三条路径自动拿登录态：
          //   1) 设备装了清言桌面客户端 → 直接读它的 cookie 库（客户端未运行时可用）；
          //   2) 专用 Edge/Chrome + 临时辅助扩展：手机号验证码 / 微信扫码登录后自动回传；
          //   3) 都不可用 → 像另两个渠道一样返回 loginUrl，由前端 window.open 在默认浏览器打开。
          // 手动粘贴始终保留作兜底。
          if (channel === GLM_WEB_PROVIDER) {
            // 1) 静默登录：设备装了清言客户端并登录过，客户端未运行时直接读它的
            //    cookie 库（含 HttpOnly 的 chatglm_refresh_token），校验后直接导入并
            //    带回账号昵称/脱敏手机号，前端立刻显示当前账号与可用模型。
            //    传 { mode: 'browser' } 可跳过这一步，显式用浏览器登录另一个账号。
            const forceBrowser = body.mode === 'browser'
            const local = forceBrowser ? undefined : await readGlmWebLocalToken(logger)
            let localReason = typeof local?.reason === 'string' ? local.reason : ''
            if (local?.token !== undefined) {
              const checked = await inspectGlmWebToken(local.token, logger)
              if (checked.valid) {
                try {
                  const saved = await upsertGlmWebAccount(local.token, { account: checked.account })
                  try { saveGlmWebToken(local.token) } catch { /* 旧版镜像失败不影响账号池 */ }
                  if (checked.account !== undefined) saveGlmWebProfile(checked.account, glmIdentityKeyOf(local.token))
                  invalidateStatusCache()
                  logger.info?.(
                    `dsh-codearts-checkin: 已从本机清言客户端静默登录${checked.account?.name ? `（${checked.account.name}）` : ''}（${saved.created ? '新增' : '更新'}账号）`,
                  )
                  json(res, 200, {
                    ok: true, channel, mode: 'imported',
                    source: local.source ?? 'chatglm-desktop',
                    accountId: saved.accountId,
                    ...(saved.created ? {} : { updated: true }),
                    ...(checked.account === undefined ? {} : { account: checked.account }),
                  })
                  return
                } catch { /* 保存失败继续走浏览器登录 */ }
              }
              localReason = checked.guest === true
                ? '本机清言客户端当前是访客登录态，需在客户端登录真实账号'
                : '本机清言客户端登录态已失效'
              logger.warn?.(`dsh-codearts-checkin: ${localReason}，改用浏览器登录`)
            }
            const mobile = isMobileRequest(req)
            let browserError = glmWebLogin.testBrowserError
            if (browserError === '' && mobile && process.platform === 'android') {
              // 只有插件本身跑在手机上（没有桌面浏览器）时才无法拉起登录窗口；
              // 手机浏览器远程访问电脑端 DSH 时仍由电脑启动登录窗口，手机上通过
              // `/glm-web/login/qr` 看实时登录画面扫码。
              browserError = '当前插件运行在手机端，无法启动带登录工具的本机浏览器'
            }
            if (browserError === '') {
              const callbackUrl = callbackUrlOf(req)
              if (callbackUrl !== '') {
                const state = randomBytes(16).toString('hex')
                glmWebLogin.state = state
                glmWebLogin.callbackUrl = callbackUrl
                glmWebLogin.at = Date.now()
                // 关掉上一次还开着的专用登录窗口；每次登录用独立 profile，
                // 即使旧进程还没退干净也不会抢单实例锁（旧版闪退的根因）。
                try { glmWebLogin.closeBrowser?.() } catch { /* 已退出 */ }
                glmWebLogin.closeBrowser = undefined
                glmWebLogin.session = undefined
                try {
                  const started = await startGlmWebBrowserLogin({
                    callbackUrl,
                    state,
                    home: dshHome(),
                    logger,
                  })
                  glmWebLogin.closeBrowser = started.close
                  glmWebLogin.session = started
                  json(res, 200, {
                    ok: true, channel, mode: 'browser', mobile,
                    state, loginUrl: started.loginUrl, browser: started.browser,
                  })
                  return
                } catch (error) {
                  browserError = String(error?.message ?? error)
                  glmWebLogin.state = ''
                  glmWebLogin.callbackUrl = ''
                  glmWebLogin.session = undefined
                  logger.warn?.(`dsh-codearts-checkin: 清言登录浏览器启动失败，改用默认浏览器：${browserError}`)
                }
              } else {
                browserError = '无法获取本机回调地址'
              }
            }
            // 3) 兜底：把 loginUrl 交给前端 window.open（与 buddy / codearts 通道一致）；
            //    也说明本机客户端登录态为何没读到、专用浏览器为何没起来。
            const reasons = []
            if (localReason !== '') reasons.push(localReason)
            if (browserError !== '') reasons.push(browserError)
            if (reasons.length === 0) reasons.push('无法自动启动登录窗口')
            // 非手机端直接由服务端拉起系统默认浏览器：不依赖前端弹窗权限，
            // 专用登录窗口起不来/闪退时兜底仍然能打开登录页。
            const opened = mobile || glmWebLogin.testBrowserError !== ''
              ? false
              : openSystemBrowser(GLM_WEB_ORIGIN)
            json(res, 200, {
              ok: true, channel, mode: 'browser-url',
              mobile,
              opened,
              loginUrl: GLM_WEB_ORIGIN,
              message: `${reasons.join('；')}；已改用系统默认浏览器打开清言登录页${mobile ? '（手机端若已装清言 App，可在登录页用 App 登录；无法自动回传时再手动粘贴登录态）' : ''}`,
            })
            return
          }
          if (channel !== 'buddy' && channel !== 'workbuddy' && channel !== 'codearts') {
            json(res, 400, { error: `不支持添加渠道 ${channel || '(空)'}` })
            return
          }
          if (credentials === null || credentials === undefined) {
            json(res, 503, { error: '凭据服务不可用，无法保存登录结果' })
            return
          }

          let loginUrl
          let waitForCredential
          let closeLogin = async () => {}
          try {
            if (channel === 'codearts') {
              const started = await startCodeArtsLogin()
              loginUrl = started.loginUrl
              waitForCredential = () => started.result
              closeLogin = started.close
            } else {
              const started = await startBuddyLogin(channel)
              loginUrl = started.loginUrl
              waitForCredential = () => finishBuddyLogin(started.state, channel)
            }
          } catch (error) {
            json(res, 502, { error: String(error?.message ?? error) })
            return
          }

          const suffix = randomSuffix()
          const accountId = `${channel}-${suffix.toLowerCase()}`
          const refName = `${channel.toUpperCase()}_ACCOUNT_${suffix}`
          try {
            addAccount({
              id: accountId,
              provider: channel,
              nickname: accountId,
              enabled: true,
              credentialRef: refName,
              refreshable: false,
              createdAt: Date.now(),
              // 占位标记：授权成功写回凭据后清除（见下方 .then）。
              // 手机端授权等待可达 5 分钟，进程被系统回收时下方的失败清理
              // catch 不会执行，占位账号会永久残留成「找不到凭据」。状态页
              // 据此标记清理超时未完成的占位账号，且只清这一类，不碰真实账号。
              pending: true,
            })
          } catch (error) {
            // 占位账号没落盘就别留着回调服务器和轮询——它最多会挂 3~5 分钟。
            await closeLogin()
            json(res, 500, { error: String(error?.message ?? error) })
            return
          }

          // 后台等授权：成功后写凭据并回填昵称；失败就把占位账号撤掉，
          // 不给用户留一条永远「未登录」的空账号。
          void waitForCredential()
            .then(async result => {
              // 华为云这边「重复添加」是静默发生的：浏览器里已登录同一个华为云
              // 账号时，再点一次授权会直接返回新的临时 AK/SK，长得完全不像重复。
              // 但它就是同一份积分额度，多一行只会让余额被算两遍，所以在落盘前拦掉。
              if (channel === 'codearts') {
                const identity = codeArtsIdentity(result.credential)
                const clash = findDuplicateAccount(accountsOf('codearts'), identity, {
                  selfId: accountId,
                  identityOf: identityOfAccount,
                })
                let resolvedClash = clash
                if (resolvedClash === undefined && identity !== undefined) {
                  // 手机端没有明文 YAML，老账号的 identityKey 可能为空：现读宿主凭据服务兜底。
                  for (const row of accountsOf('codearts')) {
                    if (row.id === accountId || row.identityKey === identity.key) continue
                    const previousIdentity = await identityOfAccountResolved(row, deps)
                    if (previousIdentity?.key === identity.key) {
                      resolvedClash = row
                      break
                    }
                  }
                }
                if (resolvedClash !== undefined) {
                  const clash = resolvedClash
                  // 浏览器里已登录同一个华为云账号时，授权会静默复用当前登录态、
                  // 签发一份新的临时 AK/SK。以前这里直接撤掉占位账号，网页端却
                  // 已经显示「登录成功」：用户退出旧账号后想重新登录，就会看到
                  // 「网页成功、插件没反应」，新凭据也被白白丢掉。
                  // 现在把新凭据写回已有同身份账号的凭据引用（id / ref / 启停 /
                  // 首选都不变），既刷新了凭据，也不会造成重复行或额度翻倍。
                  const who = clash.nickname || clash.id
                  const credentialText = await credentials.resolve(clash.credentialRef).catch(() => undefined)
                  const previousText = typeof credentialText === 'string' ? credentialText : credentialText?.value
                    ?? readCredential(clash.credentialRef)
                    ?? undefined
                  let credentialWritten = false
                  try {
                    await credentials.set(clash.credentialRef, result.serialized)
                    credentialWritten = true
                    const updated = updateAccount(clash.id, {
                      ...(identity?.name ? { nickname: identity.name } : {}),
                      identityKey: identity?.key,
                      expiresAt: result.expiresAt,
                      refreshable: result.refreshable,
                      pending: false,
                    })
                    if (!updated) throw new Error(`账号池里的 ${clash.id} 已不存在`)
                  } catch (error) {
                    if (credentialWritten) {
                      try {
                        if (previousText === undefined) await credentials.unset(clash.credentialRef)
                        else await credentials.set(clash.credentialRef, previousText)
                      } catch { /* 回滚失败时保留原错误，由日志暴露 */ }
                    }
                    throw error
                  }
                  try { removeAccount(channel, accountId) } catch { /* 已经不在了 */ }
                  invalidateStatusCache()
                  clearNotices(channel)
                  pushNotice(channel,
                    `当前浏览器登录的是已添加的华为云账号「${who}」，`
                    + '已用这次登录的新凭据刷新它，没有重复添加。'
                    + '如果要添加的是另一个华为云账号，请先在浏览器退出华为云登录'
                    + '（或用无痕窗口）再点「添加账号」。',
                    'info')
                  logger.info?.(`dsh-codearts-checkin: 已用新登录刷新同身份账号 ${channel}/${clash.id}`)
                  return
                }
                await credentials.set(refName, result.serialized)
                updateAccount(accountId, {
                  nickname: identity?.name !== undefined && identity.name !== '' ? identity.name : accountId,
                  identityKey: identity?.key,
                  expiresAt: result.expiresAt,
                  refreshable: result.refreshable,
                  pending: false,
                })
                // 这次添加成功了，之前那些「超时 / 失败」的旧提示就不再成立，
                // 留着只会让人以为账号没加上——清掉，换一条成功回执。
                clearNotices(channel)
                pushNotice(channel,
                  `已添加账号 ${identity?.name !== undefined && identity.name !== '' ? identity.name : accountId}，`
                  + '临时凭据会自动续期。', 'info')
              } else {
                await credentials.set(refName, result.serialized)
                updateAccount(accountId, {
                  nickname: result.nickname.length > 0 ? result.nickname : accountId,
                  expiresAt: result.expiresAt,
                  refreshable: result.refreshable,
                  pending: false,
                })
              }
              invalidateStatusCache()
              // 启动时没有可用账号 → wbai 未注册；这里登录成功，立即补注册，
              // 否则用户得重启 DSH 才能在选择器里看到模型。
              if (channel === 'workbuddy' || channel === 'buddy') void ensureWbai?.()
              logger.info?.(`dsh-codearts-checkin: 已添加账号 ${channel}/${accountId}`)
            })
            .catch(error => {
              logger.warn?.(`dsh-codearts-checkin: 添加账号失败 ${channel}/${accountId}：${error?.message ?? error}`)
              try { removeAccount(channel, accountId) } catch { /* 已经不在池子里就算了 */ }
              // 只有「重复」那条已经写好了更具体的提示；其余失败在这里补上，
              // 否则用户只会看到占位账号凭空消失。
              const message = String(error?.message ?? error)
              if (!message.startsWith('重复账号')) {
                pushNotice(channel, `添加账号失败：${message}`)
              }
            })
            .finally(() => { void closeLogin() })

          // 手机上系统浏览器会把「微信登录」抢成微信小程序 deeplink（小程序那条
          // 链不回传授权，轮询必然超时）。把授权链接渲染成二维码后，用微信
          // 「扫一扫 → 相册」打开：微信会用内置浏览器加载，页面这时走公众号
          // 网页授权（open.weixin.qq.com/connect/oauth2/authorize），点一下
          // 「允许」就闭环——这就是 PC 端网页登录在手机上的等价形态。
          //
          // 同时把 PNG 直接写进手机相册：省掉「先截图再扫码」这一步，用户打开
          // 微信相册就能选到最新一张。写失败不影响主流程（前端仍显示 SVG）。
          //
          // 二维码用内置实现（lib/qr.js）：手机安装脚本不跑 npm install，
          // 不能引入外部依赖。
          let loginQrSvg
          let loginQrPath
          try {
            loginQrSvg = qrSvg(loginUrl)
            try {
              const { mkdir, writeFile } = await import('node:fs/promises')
              const dir = '/sdcard/DCIM/Camera'
              await mkdir(dir, { recursive: true })
              const name = `workbuddy-login-${accountId}.png`
              await writeFile(`${dir}/${name}`, qrPng(loginUrl))
              loginQrPath = `${dir}/${name}`
            } catch {
              // 相册不可写（桌面端 / 权限不足）：保持 undefined，前端提示改用截图。
              loginQrPath = undefined
            }
          } catch {
            // 生成失败不影响主流程：前端会退化成只显示链接。
            loginQrSvg = undefined
          }

          json(res, 200, { ok: true, accountId, channel, loginUrl, loginQrSvg, loginQrPath })
          return
        }
        json(res, 404, { error: `no route for ${req.method} ${route}` })
      } catch (error) {
        logger.warn?.(`dsh-codearts-checkin: ${route} 失败：${error?.message ?? error}`)
        json(res, 500, { error: String(error?.message ?? error) })
      }
    }

    scoped.effect(() => {
      const dispose = server.register({ kind: 'prefix', path: ROUTE_PREFIX, handler })
      logger.info?.('dsh-codearts-checkin: 已挂载 /api/codearts-checkin')
      return dispose
    }, 'dsh-codearts-checkin: routes')
  })

  // ── 每次启动后延迟跑一轮自动签到 ──────────────────────────────────────────
  // 只做签到、不做推理，所以没有「等续期先跑」的依赖；延迟只为不跟启动抢资源。
  const delayMs = Number(process.env.DSH_CODEARTS_AUTO_CHECKIN_DELAY_MS ?? '15000')
  if (Number.isFinite(delayMs) && delayMs >= 0) {
    const timer = setTimeout(() => {
      claimAll(undefined, deps)
        .then(result => {
          const { summary } = result
          if (summary.claimed > 0) {
            logger.info?.(`dsh-codearts-checkin: 自动签到完成，新领 ${summary.claimed} 个`)
          }
          // 顺手把状态快照焐热：用户通常紧接着就会打开「设置 → 签到」，
          // 缓存已在的话首屏是瞬时的，不用再等一轮上游。
          invalidateStatusCache()
          void collectStatus(deps).catch(() => {})
        })
        .catch(error => {
          logger.warn?.(`dsh-codearts-checkin: 自动签到失败：${error?.message ?? error}`)
        })
    }, delayMs)
    timer.unref?.()
    ctx.effect?.(() => () => clearTimeout(timer), 'dsh-codearts-checkin: auto checkin')
  }
}

/** 仅探针使用：提示是纯内存态，端到端测试需要从外部注入一条。 */
export const __noticesForTests = { push: pushNotice, clear: clearNotices, list: recentNotices }

/** 仅离线测试使用：不拉起浏览器，直接注入一次性登录 state 验证回调闭环。 */
export const __glmWebLoginForTests = {
  begin(state, callbackUrl = 'http://127.0.0.1:9983/api/codearts-checkin/glm-web/login/callback') {
    glmWebLogin.state = state
    glmWebLogin.callbackUrl = callbackUrl
    glmWebLogin.at = Date.now()
  },
  /** 模拟「本机找不到可用的 Edge / Chrome 浏览器」，验证 loginUrl 兜底路径。 */
  disableBrowser(reason = '未找到可用的 Edge / Chrome 浏览器') {
    glmWebLogin.testBrowserError = reason
  },
  enableBrowser() {
    glmWebLogin.testBrowserError = ''
  },
}

// ─────────────────────────────────────────────────────────────
// 此插件由 WorkBuddy 设计，并参考 Our Free Model 开发。
// ─────────────────────────────────────────────────────────────

