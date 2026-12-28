/**
 * 离线回归：CodeArts 重新登录时的账号判重与凭据回写（多场景）。
 *
 *   场景 A：退出旧条目后，池里仍有同身份账号 → 新凭据刷回原账号，不重复、不留占位；
 *   场景 B：退出后池里已无同身份账号 → 正常新增一行；
 *   场景 C：手机端只有 ctx.credentials、没有明文 YAML → 判重仍能命中并刷新；
 *   场景 D：凭据已写入但账号池更新失败 → 旧凭据回滚、占位被撤、给出失败提示。
 *
 * 每个场景在独立的子进程里跑：插件模块有模块级状态（通知、缓存、回调服务器），
 * 同进程里重复 import 会互相污染。
 *
 * 全程使用临时 DSH_HOME 与假 STS 响应，不读写真实账号池与凭据。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url)

async function runCase(name) {
  const child = await import(`./codearts-relogin-cases.mjs?case=${name}`)
  return child.run(name)
}

const cases = ['same-identity', 'no-same-identity', 'mobile-service-only', 'rollback-on-failure']
for (const name of cases) {
  await runCase(name)
}
process.exit(0)
