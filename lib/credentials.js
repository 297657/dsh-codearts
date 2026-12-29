/**
 * 读取宿主凭据库（`~/.dsh/.credentials.yaml`）与频道账号池（`~/.dsh/channel-pack/state.json`）。
 *
 * 为什么直接读文件而不是用 `ctx.credentials`：本插件只做签到这一件只读操作，
 * 走 Service 需要 `ctx.inject(['credentials'])` 并处理异步解析/描述两条路径，
 * 而凭据本身就是本机 YAML 明文。读文件让插件在 credentials 服务缺席时
 * 依然可用，也让「签到失败是因为凭据过期」这类原因能直接呈现给用户。
 *
 * ⚠️ 凭据只在本进程内使用，绝不写日志、绝不回传给浏览器。
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function dshHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

export function credentialsPath() {
  return join(dshHome(), '.credentials.yaml')
}

export function statePath() {
  return join(dshHome(), 'channel-pack', 'state.json')
}

/**
 * 解析 YAML 的 single-quoted 标量。
 *
 * 凭据文件是逐条 `KEY: '<json>'` 的形态，JSON 内部含换行（如 `scope` 字段），
 * YAML 会把单个换行折叠成空格。手写解析只覆盖这一种形态，不追求通用性：
 * 引入 YAML 依赖只为读六个字段不值得。
 */
function yamlSingleQuoted(text, key) {
  const marker = `\n  ${key}: '`
  const start = text.indexOf(marker)
  if (start < 0) return undefined
  let i = start + marker.length
  let out = ''
  for (; i < text.length; i++) {
    const ch = text[i]
    if (ch === "'") {
      if (text[i + 1] === "'") { out += "'"; i++; continue }
      break
    }
    out += ch
  }
  return out.replace(/[ \t]*\r?\n[ \t]*/g, ' ')
}

/** 读取单条凭据并解析为对象；不存在或无法解析时返回 undefined。 */
export function readCredential(refName) {
  let text
  try {
    text = readFileSync(credentialsPath(), 'utf8')
  } catch {
    return undefined
  }
  const raw = yamlSingleQuoted(text, refName)
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/**
 * 跨平台的凭据读取（手机 DSH Go 与桌面通用）。
 *
 * 与同步的 {@link readCredential} 的区别：这里优先走宿主提供的 `ctx.credentials`
 * 标准服务——凭据存在哪、怎么解密都由宿主决定，插件不关心文件路径。这正是
 * Our Free Model 在多种内核上通用的做法（`ctx.credentials.resolve(ref)` →
 * `JSON.parse(resolved.value)`）。手机上的 DSH Go 本机引擎没有桌面端的
 * `~/.dsh/.credentials.yaml` 明文文件，只有这套服务，所以这是手机端能读到
 * 凭据的唯一通道。
 *
 * 服务缺席、抛错或没返回可用值时，回退到同步的明文文件读取——桌面端老行为
 * 完全不变（那套凭据本来就是本机 YAML 明文）。因此一份代码两端都能跑。
 *
 * `service` 就是 `ctx.inject(['credentials'])` 里拿到的 `scoped.credentials`。
 * 不 import `@deepseek-ai/dsh-credentials` 的 `credentialRef`：它运行时只是
 * 校验命名格式后原样返回字符串（ref 形如 `CODEARTS_ACCOUNT_XXXX`，本来就
 * 匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/`），直接把字符串传进去即可，避免把插件
 * 钉死在某个内核版本上。
 *
 * @returns {Promise<object|undefined>} 凭据对象；读不到返回 undefined。
 */
export async function resolveCredential(refName, service) {
  if (service !== null && service !== undefined && typeof service.resolve === 'function') {
    try {
      const resolved = await service.resolve(refName)
      const value = typeof resolved === 'string' ? resolved : resolved?.value
      if (typeof value === 'string' && value !== '') {
        const parsed = JSON.parse(value)
        if (typeof parsed === 'object' && parsed !== null) return parsed
      }
    } catch {
      /* 服务不可用 / 凭据不存在 → 下面回退文件 */
    }
  }
  return readCredential(refName)
}

/**
 * 频道账号池（`channel-pack/state.json`）。
 *
 * 只用来把 `credentialRef` 映射到 provider / nickname，好让界面按渠道分组展示。
 * 读不到时退化为「按凭据名前缀猜 provider」，不影响签到本身。
 */
export function readAccountPool() {
  try {
    const doc = JSON.parse(readFileSync(statePath(), 'utf8'))
    return Array.isArray(doc?.accounts) ? doc.accounts : []
  } catch {
    return []
  }
}

/**
 * 站点标签：腾讯这套账号分国内端 / 国际端两个站点（`.cn` / `.ai`），
 * 两个站点的模型目录、额度、风控都是独立的，面板上必须能一眼分清，
 * 否则「停用了国际端结果模型全没了」这种情况根本看不出来。
 *
 * 只做展示，不参与任何路由判断——真正的站点由凭据里的 `domain` 决定。
 *
 * @param {unknown} domain 凭据里的 `domain` 字段
 * @returns {string} `'国际版'` / `'国内版'` / `''`（认不出站点时为空）
 */
export function siteLabel(domain) {
  const host = typeof domain === 'string' ? domain.toLowerCase() : ''
  if (host === '') return ''
  if (host.endsWith('.ai') || host.includes('.ai:')) return '国际版'
  if (host.endsWith('.cn') || host.includes('.cn:')) return '国内版'
  return ''
}

/**
 * 本插件支持的渠道。
 *
 * - `buddy`（CodeBuddy 中国版，copilot.tencent.com）——每日签到；
 * - `workbuddy`（WorkBuddy，站点取自凭据 domain）——与 CodeBuddy 同一套端点，
 *   但**是否存在签到活动由服务端决定**：实测 `.ai` 站点账号返回 `active:false`，
 *   此时状态如实报 inactive，不发领取请求；
 * - `codearts`（华为云 CodeArts）——`/v1/ops/delivery` 的 USER_LOGIN 活动；
 * - `glm-web`（智谱清言网页版）——`/chatglm/member-api/member/daily_login_score`
 *   每日登录积分（幂等，status=10001 即今日已领），登录态来自凭据服务 /
 *   token.txt，真实账号池条目（v0.9.21 起进 channel-pack 账号池）。
 *
 * 各渠道按 `provider` 从账号池筛选，账号没登录就自然跳过。
 */
export const CHANNELS = [
  {
    id: 'buddy',
    name: 'CodeBuddy',
    org: '腾讯',
    endpoint: 'https://copilot.tencent.com',
    apiDomain: 'copilot.tencent.com',
    productCode: 'codebuddy',
    userAgent: 'CodeBuddyIDE/1.106.1',
  },
  {
    // WorkBuddy 与 CodeBuddy 共用同一套签到端点，差异只在「打到哪个域名」和身份头。
    // 域名不能写死：凭据里的 `domain` 是登录时的站点（.ai / .cn 都有），
    // 跟着凭据走才不会把请求发到没有该账号的另一侧（发错侧会 401）。
    // 是否存在签到活动由服务端 `active` 决定——本插件如实呈现，不猜测。
    // UA 取自 2.1.0 `WORKBUDDY_UA_INTL`，与它的 checkinHeaders 一致。
    id: 'workbuddy',
    name: 'WorkBuddy',
    org: '腾讯',
    endpointFrom: 'domain',
    apiDomain: 'www.workbuddy.ai',
    productCode: 'workbuddy',
    userAgent: 'WorkBuddy/5.5.2 WorkBuddy AI/5.5.2 CLI/5.5.2',
  },
  {
    id: 'codearts',
    name: 'CodeArts',
    org: '华为云',
    endpoint: 'https://snap-access.cn-north-4.myhuaweicloud.com',
  },
  {
    id: 'glm-web',
    name: '智谱清言',
    org: '智谱',
    endpoint: 'https://chatglm.cn',
  },
]

export function channelById(id) {
  return CHANNELS.find(channel => channel.id === id)
}

/** 账号池里属于指定渠道的账号（含已停用账号——签到与「是否参与自动选择」无关）。 */
export function accountsOf(provider) {
  return readAccountPool()
    .filter(entry => entry?.provider === provider && typeof entry.credentialRef === 'string')
    .map(entry => ({
      id: entry.id,
      provider: entry.provider,
      nickname: entry.nickname ?? entry.id,
      credentialRef: entry.credentialRef,
      enabled: entry.enabled !== false,
      // 登录占位标记与创建时间：状态页据此清理「授权超时、进程被回收」
      // 留下的孤儿占位账号。读原始池字段，不在这里做默认值假设。
      ...(entry.pending === true ? { pending: true } : {}),
      ...(typeof entry.createdAt === 'number' ? { createdAt: entry.createdAt } : {}),
      ...(typeof entry.expiresAt === 'number' ? { expiresAt: entry.expiresAt } : {}),
      ...(entry.preferred === true ? { preferred: true } : {}),
      ...(typeof entry.identityKey === 'string' ? { identityKey: entry.identityKey } : {}),
    }))
}
