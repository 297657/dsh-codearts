/**
 * 更新检查（v0.9.8）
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
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_URL = 'https://api.github.com/repos/297657/dsh-codearts/releases/latest'
const CACHE_MS = 10 * 60 * 1000
const TIMEOUT_MS = 10_000
const MAX_BYTES = 256 * 1024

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

let cache = { at: 0, data: null }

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
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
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
  try {
    const payload = JSON.parse(await fetchText(url))
    const latest = String(payload.tag_name ?? '').replace(/^v/i, '')
    if (!/^[0-9][0-9A-Za-z.+-]{0,39}$/.test(latest)) throw new Error('发布版本号不合法')
    const data = {
      latest,
      hasUpdate: compareVersions(latest, current) > 0,
      url: String(payload.html_url ?? ''),
      publishedAt: String(payload.published_at ?? ''),
    }
    cache = { at: now, data }
    return { ok: true, current, ...data, cached: false }
  } catch (error) {
    return { ok: false, current, error: String(error?.message ?? error) }
  }
}
