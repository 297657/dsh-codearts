/**
 * 更新检查（v0.9.8；v0.9.20 扩展为带资产信息的一键更新）
 *
 * DSH 插件管理器只会给 registry 包或 Git commit 安装的插件弹原生更新提示；
 * 本插件是 `link:` 安装，所以照 dsh-boot-suite 的做法自己检查：
 * 宿主侧读 GitHub releases/latest（避开浏览器 CORS），设置页进页面自动看一次。
 *
 * 约束：
 * - 只读，10 秒超时、响应上限 256KB、成功结果缓存 10 分钟；
 * - 网络失败返回 ok:false，界面静默，绝不影响插件功能；
 * - 版本号只接受 `数字开头` 的短串，避免把 release 标题当版本；
 * - 可用 DSH_CODEARTS_UPDATE_URL 覆盖（离线桩验证 / 自建镜像），默认官方仓库。
 *
 * v0.9.20：除版本号外还带回发布资产（`dsh-codearts.zip`）的大小与
 * 官方 SHA-256 摘要，供一键更新按 size + digest 双重校验下载包。
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_URL = 'https://api.github.com/repos/297657/dsh-codearts/releases/latest'
const CACHE_MS = 10 * 60 * 1000
const TIMEOUT_MS = 10_000
const MAX_BYTES = 256 * 1024
/**
 * v0.9.10：GitHub 匿名 API 限流（60 次/小时/IP）退避。
 * 限流/服务端错误后不再每次进设置页都重试——那只会让共享出口 IP 的
 * 限流窗口一直续期。失败结果也缓存半小时，期间 /update-check 直接
 * 返回上一次的 ok:false，不打 GitHub。
 */
const FAILURE_BACKOFF_MS = 30 * 60 * 1000

/** 发布资产名固定，与 tools/build-release.mjs 的产物保持一致。 */
export const ASSET_NAME = 'dsh-codearts.zip'

let cache = { at: 0, data: null }
let failureCache = { at: 0, error: null }

function isRateLimited(status) {
  return status === 403 || status === 429
}

/** 版本号从仓库 package.json 读，避免和发布 tag 各写一份。 */
function currentVersion() {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const manifest = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))
    return String(manifest.version ?? '0.0.0')
  } catch {
    return '0.0.0'
  }
}

function versionParts(value) {
  return String(value ?? '').replace(/^v/i, '').split(/[.+-]/).map(part => parseInt(part, 10) || 0)
}

export function compareVersions(a, b) {
  const left = versionParts(a)
  const right = versionParts(b)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const delta = (left[index] || 0) - (right[index] || 0)
    if (delta !== 0) return delta
  }
  return 0
}

/**
 * 从 GitHub 的 `digest` 字段取 SHA-256 十六进制（形如 `sha256:abcd…`）。
 * 没有 digest 的旧发布返回空串，调用方据此决定是否放宽校验。
 */
export function parseDigest(digest) {
  const text = String(digest ?? '').trim().toLowerCase()
  const match = text.match(/^sha256:([0-9a-f]{64})$/)
  return match === null ? '' : match[1]
}

async function fetchText(url) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'dsh-codearts-update-check',
      },
    })
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`)
      // 把状态码带给调用方：只有限流类失败才值得退避，网络抖动不必
      error.status = response.status
      throw error
    }
    const text = await response.text()
    if (text.length > MAX_BYTES) throw new Error('响应过大')
    return text
  } finally {
    clearTimeout(timer)
  }
}

/**
 * @param {{force?: boolean, url?: string}} options
 * @returns {Promise<object>} 永远 resolve；失败用 ok:false 表达
 */
export async function checkUpdate({ force = false, url = process.env.DSH_CODEARTS_UPDATE_URL || DEFAULT_URL } = {}) {
  const current = currentVersion()
  const now = Date.now()
  if (!force && cache.data !== null && now - cache.at < CACHE_MS) {
    return { ok: true, current, ...cache.data, cached: true }
  }
  // 限流退避：上次因 403/429 失败且还在退避窗口内，直接返回缓存失败，不打 GitHub。
  // force（用户点「刷新」）绕过退避——用户主动要求重试时应该照做。
  if (!force && failureCache.error !== null && now - failureCache.at < FAILURE_BACKOFF_MS) {
    return { ok: false, current, error: failureCache.error, backoff: true }
  }
  try {
    const payload = JSON.parse(await fetchText(url))
    const latest = String(payload.tag_name ?? '').replace(/^v/i, '')
    if (!/^[0-9][0-9A-Za-z.+-]{0,39}$/.test(latest)) throw new Error('发布版本号不合法')
    const data = {
      latest,
      hasUpdate: compareVersions(latest, current) > 0,
      url: String(payload.html_url ?? ''),
      publishedAt: String(payload.published_at ?? ''),
      ...readAsset(payload),
    }
    cache = { at: now, data }
    failureCache = { at: 0, error: null }
    return { ok: true, current, ...data, cached: false }
  } catch (error) {
    const message = String(error?.message ?? error)
    // 只有限流类失败进入退避缓存；其它错误（网络抖动等）保持原有「每次重试」行为
    if (isRateLimited(error?.status)) failureCache = { at: now, error: message }
    return { ok: false, current, error: message }
  }
}

/** 取 `dsh-codearts.zip` 资产的大小 / 摘要 / 下载地址；没有该资产时三个字段为空。 */
function readAsset(payload) {
  const assets = Array.isArray(payload?.assets) ? payload.assets : []
  const hit = assets.find(row => String(row?.name ?? '') === ASSET_NAME)
  if (hit === undefined) return { assetSize: 0, assetDigest: '', assetUrl: '' }
  return {
    assetSize: Number(hit.size) || 0,
    assetDigest: parseDigest(hit.digest),
    assetUrl: String(hit.browser_download_url ?? ''),
  }
}
