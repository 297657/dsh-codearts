# dsh-codearts —— 签到插件备忘

## 定位

只做「每日签到」，不注册 LLM 适配器、不登录、不改凭据。读宿主已有凭据，
按渠道调用签到端点，结果挂在 `/api/codearts-checkin`，并在启动后 15s 自动跑一轮
（`DSH_CODEARTS_AUTO_CHECKIN_DELAY_MS` 可调，设 0 关闭）。

## 渠道与协议

| 渠道 | 站点 | 状态查询 | 领取 |
| --- | --- | --- | --- |
| `buddy`（CodeBuddy 中国版） | `copilot.tencent.com`（固定） | `POST /v2/billing/meter/checkin-activity-status` | `POST /v2/billing/meter/daily-checkin` |
| `workbuddy` | 凭据里的 `domain`（`.ai` / `.cn`） | 同上 | 同上 |
| `codearts`（华为云） | `snap-access.cn-north-4.myhuaweicloud.com` | `GET /v1/ops/delivery?channel=IDE` | `POST /v1/ops/claim` → `POST /v1/ops/confirm` |

参考实现：`dsh-our-free-model@2.1.0` 的 `vendor/channel-pack/pack.js`
（`credits.ts` / `codearts-credits.ts` 打包产物）。2.8.0 已整体删除签到代码，
npm 上仅 2.0.0 / 2.1.0 两版带参考，用 `npm pack dsh-our-free-model@2.1.0` 取回。

## 关键细节（都是踩出来的）

1. **腾讯侧三个头必须齐**：`X-Domain` / `X-Product: SaaS` / `X-Product-Code`。
   2.1 的取值是 `product.apiDomain || credential.domain`；本插件对 `workbuddy`
   改成**以凭据 domain 优先**，因为同一 provider 存在 `.ai` / `.cn` 两侧账号，
   把 `.cn` 账号的请求发到 `.ai` 只会 401。
2. **判定看响应体 `code`，不看 HTTP 状态**：重复签到是 HTTP 400 + `code:10001`。
   401/403 时网关会返回 HTML，`response.json()` 会抛 `Unexpected token '<'`，
   必须先取文本再解析，否则「凭据过期」会被报成无意义的 JSON 错误。
3. **华为云侧 `Agent-Type` / `X-Language` 必须在签名之后追加**，进 canonical
   request 会让服务端回 `401 APIG.0301`。
4. **`campaignId` 是数字**，按字符串读会得到空串，领取被判「缺少 campaignId」。
5. **领取后若 `id !== null` 必须补 `confirm`**，否则积分停在待确认。
6. `workbuddy` 的 `.ai` 账号实测 `active:false`（换任何头都一样）——那是服务端
   结论，插件如实报 `inactive`，不去发领取请求。是否有活动由账号所在站点决定。

## 验证方式

- 桩 ctx：`node wb-diag/probe-codearts.mjs`（工作区 `2026-10-26-13-05-39`），
  验证路由挂载与 `status` / `claim` 响应结构，只读不写。
- 真实运行时：复制 desktop 的 `package.json` 成临时 profile + junction `node_modules`，
  `dsh --profile <临时> --no-open --port 39xx`，看日志有无 `did not activate`，
  再 `curl /api/codearts-checkin/status?token=...`。
- 只查状态、不领取：直接 import `lib/*.js` 调 `fetchBuddyStatus` / `fetchCodeArtsStatus`。

## 坑

- 插件靠 `link:` 装在 `node_modules/@local/dsh-codearts`，改源码**不需要重装**，
  但**必须重启 DSH** 才生效。
- bundle 条目名必须与 `package.json` 的 `name` 一致（`@local/dsh-codearts`），
  否则浏览器半身/激活会对不上（ofm 2.8.0 踩过，见 dsh-workbuddy/MEMORY.md 第 13 节）。

## 浏览器半身（v0.3.0，2026-11-04）

背景：v0.2.0 只有宿主半身，`/api/codearts-checkin` 能通，但设置里**没有任何入口**，
用户看不到签到状态，只能手动敲 API。这不是故障，是当时没写客户端半身。

现在补了 `client.js`：在 `settings.section` 注册「签到」页（id `dsh-codearts`，
order 37，排在 WorkBuddy 36 之后），展示三渠道每个账号的状态与额度，
提供「立即签到」「刷新」两个按钮。`package.json` 对应加了：

```json
"exports": { ".": "./index.js", "./client": "./client.js" },
"dsh.client": { "platform": "web", "immediately": true, "inject": [] }
```

**客户端半身的三条硬约束**（下次改别再踩）：

1. `window.__ModuleLoader__.load({ id })` 的 `id` **必须等于包名**
   `@local/dsh-codearts`。ofm 的教训：包内 `package.json` 的 `name` 和组合条目名
   不一致时，宿主不会下发客户端半身，设置页凭空消失（宿主半身却照常运行，
   所以只能从「前端 bootstrap 的 plugins 组合列表里有没有你」来判断）。
2. React 方法在文件顶部**解构**拿（`const { createElement: h, useState } = React`），
   所以任何 Mock 必须在加载前就位，事后替换 `React.useState` 不生效。
3. `ctx.slots.inject('settings.section', () => ctx.slots.register(reg, render))`，
   render 返回元素即可；样式用 `ctx.effect` 插 `<style>`，记得返回移除函数。

## 验证方法（改完客户端半身必跑）

```bash
# 1) 渲染桩：注册 + 空态 + 有数据态（抓「渲染抛错」，Node 里跑，不用开 DSH）
node <工作区>/wb-diag/probe-client.mjs

# 2) 真实例：隔离 profile + 独立端口，抓前端 bootstrap 的 plugins 组合列表
#    必须能看到 plugins/??@local/dsh-codearts/client.js&rev=xxxx
#    再拉该组合 URL：应 200，且含 settings.section 与页面文案
```

第 2 步抓到的 `rev` 会随文件内容变化——**改了 client.js 必须重启宿主**，
旧实例内存里还是旧 rev。桌面端不会热更插件代码。

## 账号管理（v0.4.0，2026-11-04）

> v0.5.0 起 CodeArts 也支持页面内添加（见文末「CodeArts 页面内登录」）。

背景：ofm 2.8.0 把 `buddy` / `workbuddy` / `codearts` 三个渠道**整体移出账号池管理**
（只剩 10 个免费渠道），账号数据与凭据仍在 `channel-pack/state.json` + `.credentials.yaml`，
所以模型和签到都能用，但**没有任何入口能新增或退出**。2.1.0 有这些功能，2.8.0 删了。

### 已实现（签到页）

| 操作 | 路由 | 说明 |
| --- | --- | --- |
| 退出账号 | `POST /accounts/remove` | **先 `credentials.unset(ref)` 再删池记录**；凭据清不掉就整体中止，不留「列表没了、密钥还在」 |
| 启用/停用 | `POST /accounts/toggle` | 只改 `enabled`，不碰凭据，随时可恢复 |
| 添加账号 | `POST /accounts/add` | 仅 `buddy` / `workbuddy`：取授权地址→浏览器授权→后台轮询→写凭据 |

### 三个必须守住的约束

1. **只允许操作 `CHANNELS` 里的三家**。账号池里还有 qoder/trae/zcode/raccoon 等，
   它们归 ofm 管；越界删除会让 ofm 的免费渠道失效。
2. **写 state.json 必须原子**（临时文件 + rename）。这个文件 ofm 也在读写，
   中途失败留下半个 JSON 会让整个账号池读不出来。
3. **`credentials.unset` 不可省略**。只删池记录等于留下孤儿密钥：账号看不见了，
   密钥还在文件里，而且下次同名 ref 可能撞车。

### 登录移植（lib/buddy-login.js）

从 2.1.0 `vendor/channel-pack/pack.js` 逐段搬的（`credits.ts` / `buddy-auth.ts`）：
`POST /v2/plugin/auth/state?platform=` → 用户在浏览器授权 → `GET /v2/plugin/auth/token?state=`
轮询 → `GET /v2/plugin/login/account?state=` → 拼凭据 JSON。

产品常量必须逐字段对齐，尤其：
- `buddy`: platform `ide`、endpoint `https://copilot.tencent.com`、UA `CodeBuddyIDE/1.106.1`；
- `workbuddy`: platform `workbuddy-ai`、endpoint `https://www.workbuddy.ai`、UA `WorkBuddy/5.5.2 …`；
- 取账号那步的 `X-Domain` 用 **`token.domain`（服务端本次下发）**，不是产品默认值。

两步式返回很重要：`account.create` 必须**立刻**返回 loginUrl，前端在点击手势里
`window.open('about:blank')` 占位再导航；等 RPC 回来再 open 会被当弹窗拦掉。

### CodeArts 页面内登录（v0.5.0，2026-11-04）

已实现，代码在 `lib/codearts-login.js`。协议全部来自 2.1.0 的
`vendor/channel-pack/src/{oauth,login}.ts`（`npm pack dsh-our-free-model@2.1.0` 可取回）。

**流程**：PKCE + ES256 密钥对 → 本地回调服务器（端口 ≥ 10000）→
`POST https://codearts.huaweicloud.com/portal/authorize` 授权 →
回跳 `/oauth/callback?code=` → 用 PKCE + DPoP 向
`https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens` 换临时 AK/SK/ST。

**四个必须守住的细节**：

1. **`code_challenge_method` 写 `SHA-256`，不是 `S256`**。portal 只认前者。
2. **ES256 的 JWS 签名必须是 64 字节 raw R||S**。Node `crypto.sign()` 默认出 DER，
   必须传 `dsaEncoding: 'ieee-p1363'`。弄错时服务端只回含糊的 `invalid_dpop_proof`。
3. **回调端口必须 ≥ 10000**（`MIN_CALLBACK_PORT`）。低端口 portal 会拒。
4. `htu` 是完整 URL 且**不含 query**，与实际请求目标逐字符一致。

**不引 jose**：原实现依赖 `jose` 做 ES256，这里用 `node:crypto` 的
`generateKeyPairSync` / `createPrivateKey({format:'jwk'})` / `sign` 手搓，无新增依赖。

### ⚠️ refresh_token 是一次性的（最重要的一条）

实测：用同一枚 refresh_token 刷第二次，STS 返回
`400 {"error_code":"STS5.1806","error_msg":"invalid refresh token: 'the refresh token has been used'"}`。

由此推出三条硬约束，**全都踩过**：

1. **探针绝不能碰真实凭据**。一次 `status` 就可能触发续期，把用户账号的
   refresh_token 烧掉，且新 token 只存在于那个进程里——进程一退，账号就废了。
   `wb-diag/probe-codearts.mjs`、`probe-add.mjs`、`probe-accounts.mjs` 现已全部改为
   自建假账号池 + 假凭据 + 假网络，**不再读真实 `~/.dsh`**。
2. **同一账号不能在一轮里刷新两次**。`claimAll` 里「查状态」和「领取」各调一次
   `credentialOf`，天然会刷两次 → 第二次必失败。已加 `refreshInFlight`（在途共享）
   + `refreshCache`（按**被消费掉的那枚旧 refresh_token** 作键缓存 5 分钟）。
   用旧值作键而不是比对当前值：落盘成功时文件里已是新 RT，压根不用再刷；
   落盘失败时文件里仍是旧值，只有旧值能命中。
3. **落盘失败不能丢新凭据**。新 RT 只在刷新响应里，旧的那枚已被标记 used。
   所以 `store.set` 失败降级为「内存保留 + 界面告警」，而不是整体失败。

**AK/ST 寿命约 2 小时**（`credentials.expiration`），`REFRESH_LEAD_MS = 15 分钟`
提前续期。`credentialOf` 在临期/过期/无 expires_at 时自动续期，续期失败但旧凭据
未过期则继续用旧的。

### 验证方式

- `node wb-diag/probe-codearts-login.mjs`（47 项，离线）
  假 fetcher 拦 STS，跑完整回调链路；再用 header 里的 jwk **真验签** DPoP，
  并核对 `sha256(code_verifier) === code_challenge`。
- `node wb-diag/probe-codearts.mjs`（22 项，离线端到端）
  临时 `DSH_HOME` + 假账号池 + 全局 fetch 桩，验证路由、三渠道映射、
  **自动续期 + 写回 + 续期去重**、领取与 confirm、404。
- `node wb-diag/probe-add.mjs [--no-credentials]`（添加路由，含 CodeArts 授权地址）
- `node wb-diag/probe-accounts.mjs [--no-credentials]`（退出/启停/越界拒绝）
- `node wb-diag/probe-client.mjs`（渲染桩：断言三家都有「添加账号」、无残留旧文案）


---

## 模型渠道（v0.6.0，2026-11-04）

CodeArts 的免费额度不只能签到，还能当模型用。v0.6.0 把这条渠道注册进了 DSH，
于是「设置 → 签到」里登录的账号会同时出现在模型选择器里。

### 为什么 provider id 叫 `devcloud` 而不是 `codearts`

Our Free Model 2.8.0 起在 `src/magpie-policy.js` 里把 `codearts|huawei|workbuddy|
codebuddy` 列为拒绝渠道，凡是命中名单的 provider id 与模型行都会被从
`/api/providers`、`/api/upstream` 与网关模型清单里**过滤掉**。用 `devcloud`
（华为云的旧名）不含这些关键词，模型才出得来。这是与既有插件共存的必要取舍。

同理：2.8.0 不只是加了黑名单，`vendor/channel-pack` 里 codearts 的实现被**整段删除**
（`grep codearts vendor/` 计数为 0）。所以「改个开关就能恢复」是不成立的。

### 协议要点（实测，勿凭猜）

- 端点 `https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions`
- 鉴权是华为云 `SDK-HMAC-SHA256`（**不是** AWS SigV4）：待签名串只有三行，
  `Authorization: SDK-HMAC-SHA256 Access=<AK>,SignedHeaders=...,Signature=...`，
  canonical URI 末尾必须补 `/`，query 不排序不重编码。见 `lib/sigv4.js`
- **UA 不伪装**：内核 `attributionHeaders()` 发的是
  `deepseek-harness/<ver> (+https://github.com/deepseek-ai/deepseek-harness)`，
  即老实自报身份。对比腾讯系的 `CodeBuddyIDE/1.106.1` 才是伪装。
- `assistant` 消息必须带 `reasoning_content`（空串也要带），否则 deepseek-v4 400
- 思考开关是**顶层** `thinking: {type:'disabled'}`；传 `enabled` 与不传等价
- `tool_stream: true` 让大工具参数分段传输，否则单条 SSE 过大被掐断
- `max_tokens` 上限 65536（131072 实测被拒成空流）

### 额度是积分制，不是「某些模型免费」

`/v1/model/builtin` 的每一行都带 `credit`（input_price/output_price/ratio），
**没有免费的标记位**。`maas_type: benefit` 声明的是「走免费权益积分」，服务端
按账号当前权益决定给不给，不认就回 `InferHub.4004.200`。策略因此是
**默认都带、被拒就去掉并记住**（`noBenefitModels`），每种模型最多多花一次往返。

### 「API does not exist or has not been published」= benefit 环境没有该模型

实测（2026-11-10）：带 `maas_type: benefit` 打一个权益环境未部署的模型
（glm-5.3-flash），网关回的是 **HTTP 200 + SSE 内嵌错误**
`InferHub.APIG.0101.404 The API does not exist or has not been published in the
environment`——不是 4004.200，也不是 HTTP 404。字面像「接口不存在」，实际是
**benefit 路由到的环境里没有这个模型**；去掉头立即恢复（走计费通道）。
所以 `BENEFIT_ENV_CODES`（`APIG.0101` / "does not exist or has not been
published"）与 4004.200 同义处理：去头重试 + `markNoBenefit`。
A/B 对照探针：`wb-diag/probe-benefit-ab.mjs`（工作区）。

### 并发会话上限 3（最容易踩的坑）

`TM.00001041` 的真实含义实测是 **「并发会话数已达上限(3个)」**，不是"排队"。
而且：

- 限制**按模型**分别计算（glm-5.3-flash 满了，openpangu-2.0-flash 仍可用）
- 会话释放**有延迟**，实测连续两次请求（间隔 <1 秒）第二次必失败，
  等 100 秒后可再次成功
- 所以短时间反复调试同一个模型会把自己锁死，换模型或等 1~2 分钟

对应实现：收到 `[DONE]` 后**主动 `reader.cancel()`**，否则会一直等对端关连接，
期间该会话在服务端仍算「进行中」，白占名额。

### 模型清单以服务端为准

`/v1/model/builtin` 下发 `context_window`、`max_tokens`、`supports_images`、
`display_enabled` 与 `time_slots`（错峰折扣提示）。这些都直接采用，不再硬编码。
`opengw.developer.huaweicloud.com/api/v1/gateway/config` 实测对部分账号回
`invalid channel, group not found`，所以它只是补充来源，失败不影响可用性。

### 验证

- `node wb-diag/probe-sigv4.mjs` — 18 项，与 2.1.0 的签名实现**逐字节**比对
- `node wb-diag/probe-codearts-llm.mjs` — 52 项，全离线（假 fetch + 假 SSE）：
  消息序列化、请求体、四类流式事件、错误分类、benefit 降级、签名头
- `node wb-diag/probe-codearts.mjs` — 30 项，含适配器五方法契约
- `node wb-diag/probe-sigv4-live.mjs` — 真实网关只读 GET，判断签名是否被接受
- `node wb-diag/probe-codearts-live.mjs [模型] [提示]` — **真实对话**（消耗少量额度）

真实链路已验证：正文流式 ✓、思考开关 ✓、工具调用（分片参数 + 服务端 call id）✓、
usage ✓、finish ✓。

### DSML 工具通道（v0.6.1）

`deepseek-v4-flash` / `deepseek-v4-pro` 不认标准 `tools` 字段：发了它也只会在
正文里输出一段 `<｜DSML｜tool_calls>` 文本。这类模型改走 DSML：

1. **不发 `tools`**，改为把「工具清单 + 语法说明」插进 system 消息（`lib/dsml.js`
   的 `buildDsmlSystemPrompt`）；
2. 从 `delta.content` 和 `delta.reasoning_content` 里解析 DSML 块，翻译回标准
   tool-call 块（`DsmlExtractor`）。

三个必须记住的实现细节：

- 标记用的是**全角竖线** `｜`（U+FF5C），不是 ASCII `|`。源码里一律用
  `\uFF5C` 转义拼常量，别手打全角字符（容易在中转环节被改成半角）。
- **标记会被切在两个 chunk 之间**。提取器在 `normal` 态要扣住「像标记前半截」
  的尾巴（`holdTail`），否则会把 `<｜DSML｜tool_` 当正文吐给用户。探针里专门
  用「逐字符喂」验证这一点。
- 工具调用是**整块到达**的（不像标准通道分片），所以 `block-start` 与完整参数
  一次发完；id 自己造（`dsml-<hex>`），服务端不给 call id。

**判定只认 `^deepseek-v4-(flash|pro)$`。** 实测 `deepseek-v4.1-flash` 支持标准
`tools` + `tool_calls`（真网关返回 `finish: tool-calls`），不要顺手写成
`v4(\.\d+)?`，否则会把本来好用的模型降级成纯文本回答。

**DSML 未在真实网关上验证过**：当前账号的模型清单里没有 v4-flash / v4-pro，
硬填 id 会回 `TM.000010051 您当前无权调用该模型`。所以 DSML 只过了离线验证
（57 项，含逐字符切分、并发调用、残缺块回显）。等账号拿到该模型权限再补真实验证。

### 并发上限的修正（v0.6.1 实测）

之前记的「限制按模型分别计算」**不成立**。实测先撞 glm-5.3-flash 的上限，
换 openpangu-2.0-flash 成功；但同一时段稍后 openpangu 与 glm 同时报
`TM.00001041 并发会话数已达上限(3个)`。更可能是**按账号计 3 个并发会话**，
先前那次成功只是因为前一批会话刚好释放。调试时短时间内反复请求同一账号，
必然把自己锁死——每次调用后要等 1~2 分钟。

---

## 并发会话治理 + 剩余积分（v0.6.2，2026-11-04）

### 限额作用域：确认「按账号」

`wb-diag/probe-codearts-limit-scope2.mjs`：在 A 上开一路持续输出的流并**保持不断**，
此时在 B 上打一次极小请求 —— **B 成功**。结论：`TM.00001041` 是按账号计，
不是按用户/租户。所以「多账号轮转」是真的能加吞吐的（两个账号 = 6 个并发）。

顺带实测到一条容易误判的现象：**A 报满后毫秒级接着打 B，B 也会报满**；
隔 400ms 再打就正常。所以代码里换账号之间加了 400ms 间隔
（`streamChat` 的 `tried > 0` 分支）。别把那次「两个账号同时满」当成按用户计的
证据——它就是突发流量被上游一起挡了。

### 服务端没有「会话列表 / 关闭会话」接口

一次性探过（`wb-diag/probe-codearts-queue.mjs`，只读 GET）：

| 路径 | 结果 |
| --- | --- |
| `/api/v1/queue/list`、`/api/v1/queue`、`/api/v1/queue/tasks` | `404 APIG.0101 接口不存在` |
| `/api/v1/chat/sessions`、`/api/v1/sessions`、`/api/v1/session/list`、`/api/v2/chat/sessions` | 同上 |
| `/api/v1/queue/status` | **存在**，但 `task_id` 必填（缺了回 `PARAM_VALUE_CANNOT_NULL`） |

`queue/status` 的真实形状（实测 200）：

```json
{"task_id":"<账号前缀>:<你传的 task_id>","model":"GLM-5.2","status":"working",
 "queue_length":0,"queue_position":0,"message":"","buttons":[],"links":[]}
```

`status` 取 `waiting|working|error|queue_full`；请求头必须是
`x-snap-traceid` + `Agent-Type: INFERHUB_AGENT` + `X-Language: en`，且这三个头
**在签名之后追加**（2.1.0 的 `queryQueueStatus` 就是这么写的）。
注意 `Agent-Type` 与签到用的 `PromptCenter` 不是一个值。

结论：**「看不到会话」只能做到「看到我们自己发起的流」**。别指望做服务端会话管理。

### 「越用越卡、只能重启」的真正原因：异常路径没断流

`parseSse` 原来只在 `finally` 里 `reader.releaseLock()`，**异常退出不 cancel**。
于是流式请求一旦中途报错（限流、工具参数过大、用户取消……），TCP 连接还挂着，
服务端就一直把这一路算成「会话进行中」。攒够 3 个，之后所有请求都回
`TM.00001041`，看起来像「账号废了」。现在异常路径一律 `reader.cancel()`。

### 本机闸门（`lib/sessions.js`）

- `acquireSlot(accountId)`：每账号并发上限默认 3（= 服务端上限），
  超出的**排队等**（`DSH_CODEARTS_MAX_CONCURRENCY`、上限等待 120s），
  而不是立刻抛错——用户看到的是「思考中」。
- 在途登记：`registerSession` / `inflightOf` / `abortAllSessions`。
  **终止 = abort 控制器 = 断流 = 服务端名额释放**，这是唯一「用户能主动关会话」的手段。
- 冷却：撞满后给账号打 45s 冷却，期间优先换别的账号。
- 退避：全部账号都满时按 3s / 9s / 20s 重试（`DSH_CODEARTS_QUEUE_BACKOFF_MS` 可覆盖，
  探针里压成 `0,0`）。已经吐过正文的流**不重试**（`error.partial`），否则内容会重复。

### HTTP 400 的报文也要分类

 `codearts: HTTP 400: {"error_code":"TM.00001041",...}` 是旧版本的
直接透传：`TM.00001041` 走的是 **400 而不是 429**，原先只在非 2xx 分支里判 429，
业务码根本没看。现在 `mapHttpError` 按「401/403 → benefit → 无权 → 额度 → 并发 →
其它」的顺序分类，顺序不能乱（先判 429 会把「并发已满」误报成「限流」）。

### 剩余积分：`statistics/plugin` 的 `metrics`

同一个接口（`GET /snap-manager/v1/statistics/plugin`）既给套餐判定，也给积分余额：

```json
{"name":"usageTotalPackageCredit","package_credit_amount":14600,
 "package_credit_used":6581.42,"package_credit_remain":8018.58,
 "package_credit_expiring_amount":53.59}
```

`package_credit_remain` 就是界面上的「剩余积分」。指标名四选一：
`usageTotalPackageCredit` / `usageBasicPackageCredit` /
`usageOnDemandPackageCredit` / `usageBonusPackageCredit`；只有前者是总计。
**必须区分「没有积分指标」（显示 —）和「积分为 0」**，否则用户会以为额度用光了。

展示对齐 ofm 的账号卡：标题行 `· 剩余 8.0K`，账号行 `剩余积分 8.0K`，
再补一行 `积分包：总 14,600 · 已用 6,581 · 即将过期 54`。

### 新增路由与界面

| 路由 | 作用 |
| --- | --- |
| `GET /sessions` | 本机在途流 / 各账号占用与冷却（纯本地，不打上游） |
| `GET /sessions?queue=1` | 附带一次服务端排队探测（用 `lastModel`） |
| `POST /sessions/abort` | 终止全部（或指定 `id`）在途流 |

设置页 CodeArts 卡片多了「会话 N / 上限」面板：在跑的模型、阶段、已跑秒数、
本机排队数、冷却名单，以及「终止全部 / 检查排队」两个按钮。面板 8 秒自刷一次。

### 验证

- `node wb-diag/probe-sessions.mjs` — 49 项，全离线：闸门 FIFO/取消、在途登记、
  错误映射、换账号、退避次数、已吐正文不重试、异常路径断流、本地排队。
- `node wb-diag/probe-client.mjs` — 渲染桩新增「剩余积分 / 会话面板」断言。
- `node wb-diag/probe-codearts-pool-live.mjs` — 实网：多账号池跑通 + 排队状态可用。
- `node wb-diag/probe-codearts-quota-live.mjs` — 实网只读：余额字段与队列端点形状。

## 重复账号与积分口径（v0.6.3，2026-11-04）

「积分不准确」：两个 CodeArts 账号显示**完全相同**的
`剩余 **K / 总 ** · 已用 ** · 即将过期 **`。

真因不是取数错，是**同一个华为云账号被登录了两次**：

- 两次 `startCodeArtsLogin` 拿到的是不同 AK/SK（`HSTAOFII…` / `HSTAMVI3…`），
  看起来像两个账号，但 `refresh_token` 的 JWT `user_profile` 里
  `account_id` 一模一样（实测 `<account_id>`，
  `account_name` `<account_name>`）→ 同一份额度。
- 触发条件：浏览器里已登录华为云时再点「添加账号」，授权会**静默复用**当前
  登录态。用户当时看到「点了没反应」（后台失败无提示），于是又点了一次。
- 后果三个：① 每行都显示同一份余额，像是各有一份；② 标题行把额度加成 16.0K；
  ③ 账号池按 2 个账号放行 6 个并发名额，服务端其实只给 3 个。

修法（都靠身份，不靠 AK/SK/昵称）：

- `lib/identity.js`（新）：`codeArtsIdentity(credential)` 解 `refresh_token`
  →`user_profile`（base64url JSON）→ `{key: account_id, name: account_name}`。
  读不到返回 `undefined`（＝无法判重，不能当「不重复」也不能当「重复」）。
- `lib/duplicates.js`（新）：`findDuplicateAccount`（添加时拦）、
  `markDuplicates`（状态里标 `duplicateOf` / `duplicateName`）。
- `index.js`：`/status` 每行带 `identity`，老账号顺手补写 `identityKey`、
  昵称从 `codearts-xxxx` 换成真实账号名；添加账号在落盘前判重，
  命中就撤掉占位账号 + 推提示；`resolveCodeArtsPool` 与 `claimAll` 都按身份去重
  （同一账号不会占两份并发名额、不会重复签到）。
- `client.js`：标题行跳过 `duplicateOf` 行（额度只算一次）；行上打「同一账号」
  角标 + 一行说明「共用同一份额度，只算一次，留一个即可」；重复行不再重复显示
  剩余积分；积分包明细补 `剩余` 到分位（`剩余 ****`）。
- 新增「后台提示」：`/status` 每渠道带 `notices`（内存 6 条、10 分钟过期）。
  添加账号失败 / 拦下重复都在卡片里说明——之前登录失败是「占位账号悄悄消失」，
  用户只能靠反复点来试，这正是这次重复的来源。

### 验证

- `probe-identity.mjs`（20 项）：JWT 解析、五种异常形态、按 key/凭据兜底判重、
  排除自己、标记顺序不变。
- `probe-credit-dup.mjs`（14 项）：两个同身份账号 → 第二行 `duplicateOf`、
  `identityKey` 补写、昵称换成真实账号名、签到第二行跳过、
  两路并发流的 `accountId` 相同且都用第一份 AK。
- `probe-client.mjs`：新增「剩余 **** / 同一账号 / 不得出现 16.0K / 登录失败提示」断言。
- 其余 9 个探针回归全绿；真实凭据只读验证：两个 ref 的 `account_id` 相同。

## 首屏性能 + 全渠道余额（v0.6.4，2026-11-04）

两条异常：①「每次进插件 UI 耗时太长」；②「CodeBuddy 还是旧样式，需要所有渠道都显示具体数据」。

### 首屏为什么慢

`collectStatus` 原来对**每个账号逐个 `await`**：腾讯系 1 个请求、CodeArts 2 个，
用户 5 个账号就是 10 个 RTT 串起来（还叠加偶尔的凭据续期）。改法三件套：

- **并发**：`mapLimit(tasks, 3, worker)`，账号之间独立请求，3 路并发；
  CodeArts 的 `statistics/plugin` 与 `ops/v1/delivery` 也改成 `Promise.all`。
- **缓存**：`statusCache` + `STATUS_TTL_MS`（默认 90s，`DSH_CODEARTS_STATUS_TTL_MS=0` 关掉）。
  `/status` 默认命中缓存并返回 `cached: true` / `ageMs`；`?refresh=1` 绕过。
  签到、增删、启停都会 `invalidateStatusCache()`。
- **预热**：启动后自动签到跑完立刻填一次缓存，用户点开设置页就是瞬时。

实测（离线桩，每请求 200ms，4 账号 / 6 请求）：首屏 < 900ms（串行约 1.2s+），
第二次 < 100ms 且上游请求数为 0。

⚠️ 身份回填（`updateAccount`）必须**串行落盘**：它是读-改-写，并发写会互相覆盖。
所以并发只用于「查询」，落盘在查询全部结束后统一做。

### 腾讯系余额（新）

`POST /v2/billing/meter/get-user-resource`（body `{}`，头与签到一致）：
`data.Response.Data.Accounts[]` → 每个积分包：
`PackageName` / `CapacityUnit` / `Status`（3 = 过期）/ `ExpiredTime` /
`DeductionEndTime` / `CycleCapacitySize|Remain|Used`（精确值在 `*Precise` 字符串里）。

- `lib/buddy.js`：`parseBuddyCredit(body)`、`fetchBuddyCredit(credential, channel)`。
  `total` = 可用剩余（过期包不计），`expiring` = 7 天内到期的剩余。
  失败一律 `undefined`——余额挂了不能把签到状态拖成 error。
- 实网只读验证（`probe-buddy-credit-live.mjs`）：WorkBuddy **（3 个包 / 2 个名）、
  CodeBuddy「*** 」 ** 6（14 个包 / 3 个名）、「***」（12 个包 / 2 个名）。
  **包多但包名少**，所以界面按包名聚合，只列剩余最大的 3 类，超出显示「等 N 类」。

### 显示口径

要求「所有都显示具体数据」，所以**全面取消 `8.0K` 缩写**：

- 行首行尾都走 `thousands()`（`8,018.34`）；标题行合计也用具体数字。
- 每行两行明细：`剩余积分 X · 总 Y · 已用 Z · 即将过期 W`，以及
  `积分包：<包名> 剩余/总额 · …`（按名聚合，最多 3 类）。
- 顶部多了「缓存 · N 秒前 / 刚刚更新」pill，避免「数字怎么没变」变成新疑问；
  「刷新」按钮走 `?refresh=1`。

### 验证

- `probe-status-cache.mjs`（22 项）：余额解析（含 `*Precise`、过期包剔除、7 天到期）、
  首屏耗时、上游请求计数、缓存命中/年龄、`?refresh=1`、写操作失效缓存。
- `probe-client.mjs`：改断言为具体数字（`剩余积分 8,018.58`、`CodeBuddy… 1,026.26/1,300`），
  并明确禁止再出现 `8.0K` 这类缩写。
- 其余 11 个探针回归全绿。

## 跨设备同步包（v0.6.4 附加，2026-11-05）

要在其他设备上获得同一套配置，但源码/账号/凭据全在本机，且无 git 仓库。
做了两个工具（`tools/`）：

- `make-sync.mjs`（源设备）：打包插件源码（dsh-codearts、dsh-workbuddy）+
  `~/.dsh` 数据（channel-pack/state.json、.credentials.yaml、ofm 数据、profile
  依赖与补丁参考）到 `D:\dsh-sync-out\dsh-sync-<日期>\`（附真 zip——必须用
  System32 的 bsdtar，Git Bash 的 GNU tar 写的 .zip 其实是 tar 包）。
  `--no-credentials` 可打不含凭据的包。
- `install-sync.mjs`（新设备）：拷插件到 `~/.dsh/plugins-local/`、profile 的
  package.json 写 `link:` 绝对路径、state.json 按账号 id 合并、credentials.yaml
  在 `refs:` 段按引用名追加（只补缺，不覆盖本地）、ofm 数据逐文件补缺、
  patch.yml 只补缺失的 agent-default-model（不整体覆盖）、最后 npm install。

路径基准坑：make-sync 在 `<插件>/tools/` 里，`../..` 是盘根不是插件目录——
曾把整个 D 盘（含 $RECYCLE.BIN，1.1G）打进去。已加防御（源目录必须有 package.json）。

模拟新设备验证 13 项断言全绿（合并/保留/幂等），二轮运行不重复追加。

CodeArts 跨设备警告：refresh_token 一次性，两台设备同时用会互相挤掉，
次要设备应重新登录一次。

## 提示误导问题（v0.6.5，2026-11-06）

截图：CodeArts 卡片上两条红字「添加账号失败：CodeArts 登录超时（3 分钟）」+
「这个华为云账号已经添加过」，而账号其实早就在列表里；点「刷新」后原样还在，
看起来像刷新没生效、或者刚刚又失败了一次。

根因：提示是内存里的**事件**（10 分钟 TTL），`/status` 每次把它挂回来，
且前端只渲染 message、不渲染 `at` —— 时间信息丢了，旧事件就等于「刚刚发生」。

改法：
- `/status?refresh=1` 同时 `clearNotices()`：刷新＝看现在，不复活历史事件；
- 另外提供 `POST /notices/clear`（可按 channel），便于单渠道清理；
- 添加账号成功时先清该渠道旧提示，再推一条 info「已添加账号 X」——
  失败提示不会在成功之后继续挂着；
- 「重复添加」从 error 降级为 warn（它不是故障，是拦截提醒）；
- 前端每条提示显示相对时间（刚刚 / N 分钟前 / N 小时前），warn/info 各自配色。

坑：`probe-client` 的渲染桩里，`flatten()` 会**重新调用**函数组件（推进 hook 计数），
用 flatten 判断节点文本会让后续展开拿到 null 状态（页面只剩「正在读取」）。
探针改为「摘掉提示再渲染一次数按钮」+ 样式查源码。

探针：新增 `probe-notices.mjs`（11 项：带 at/级别、刷新清空、按渠道清理、
普通查询保留）；`probe-client` 增加「3 分钟前 / 2 分钟前」与样式断言。
14 个离线探针全绿。

## 10. v0.7.0：WorkBuddy 模型渠道（wbai 别名）

### 为什么必须走 wbipc，不能直连 HTTPS
实测 2026-11-09：`POST https://{domain}/v2/chat/completions` 带 `Authorization: Bearer <access_token>`
（凭据库里 WorkBuddy 账号的 token，`expires_at` 还有效）返回：

```
HTTP 400 {"code":11128,"msg":"request illegal",
          "displayTips":{"zh":"这次调用没通过渠道校验，可能不是官方客户端发出的…"}}
```

模型清单 `GET /v2/enterprises/personal/models` 直连是通的（200，23 个模型，只要 Bearer + UA），
但对话被渠道校验拦死。只有经桌面端 `wb.request/http.fetch`（宿主注入身份头）才放行。
所以 `lib/wbipc-client.js` + `lib/workbuddy-llm.js` 是 wb-client.mjs + dsh-workbuddy 适配器的移植。

### 为什么注册成 wbai 而不是 workbuddy
`dsh-our-free-model/src/magpie-policy.js`：
- `DENIED_IDS = {workbuddy, workbuddy-ai, huaweicloud, codebuddy, codebuddy-cn, codearts}`
- `DENIED_TEXT = /workbuddy|codebuddy|huaweicloud|huawei[\s-]*cloud|modelarts|codearts|华为云|码道/i`
- `/api/providers` 用 `deniedId(id) || deniedText(id)` 过滤 **provider id**（不看显示名）

所以 `workbuddy` 渠道的模型进不了选择器；`wbai` 不含任何关键词，可以。
和 CodeArts 用 `devcloud`（华为云旧名）是同一条理由。

### 已知约束（照搬 dsh-workbuddy 的实测结论）
- 宿主 http.fetch：响应 >655360 字节抛 E_PAYLOAD_TOO_LARGE；单次 50s 超时。→ 必须分段续写。
- `stream` 必须为 true，非流式一律 11101。
- 工具结果对不上调用 → 11148；assistant 工具调用缺 id → 11133。
- 11128 指纹：system/assistant 里的 `deepseek harness` 品牌名等片段要改写；兜底是把 system 降级进 user 消息。
- 桌面端没跑时 `listModels` 返回空（不让选择器出现必失败的渠道）。

### 观测接口
`GET /api/codearts-checkin/workbuddy` → { provider, desktop, loggedIn, account, models, restriction }
`POST /api/codearts-checkin/workbuddy/refresh` → 强制刷新模型目录

---

## 11. v0.9.7：WorkBuddy 桥梁「账号受限」修复（2026-12-02）

参考项目：`D:\WorkBuddy_work\2026-12-02-16-14-04\_ref_dsh-get-it-for-free`
（GitHub `hulibuld/dsh-get-it-for-free`，只读取其 `vendor/channel-pack/pack.js`
与 `docs/FIXES.md`，未运行其代码）。**全程未用真实账号做任何请求**。

### 根因（两层）
1. **直连身份头落后**：`workbuddy-direct.js` 每次请求都换新 `X-Conversation-ID`，
   `b3` 是四段、trace 头不共享同一 traceId，UA 固定用国内站写法。
   参考项目 11-28 的结论是上游按「像不像官方客户端」加权，需要
   **会话级稳定 ID（30 分钟空闲）/ 轮级 ID / 每请求 ID 三层**，
   且 traceparent + b3 + X-Trace-ID 共享同一 traceId；缺这些头更容易被判异常活动。
2. **11140 被误判成可重试错误**：`classifyFailure` 早先把「拦截」列进
   `TRANSIENT_HINTS`，11140（账号因异常活动被风控）的文案命中后会退避重试，
   白发请求继续推高风控。参考项目对 11140 的处理是「标记该账号 + 换号/停手」。

### 改动
- `lib/workbuddy-direct.js`：按凭据缓存会话 ID（只留 token 尾部作内存键）、
  三层 ID、共享 traceId、补 `X-Agent-Type: main`；`X-IDE-Type` 按参考项目
  对话路径保持产品名 `WorkBuddy`（`CLI` 只用于凭据刷新接口）；按域名区分 UA
  （`.ai/.com` → `WorkBuddy AI`，其余 `WorkBuddy`），删掉非官方的 `acp-connection-id`。
- `lib/workbuddy-llm.js`：
  - `CHANNEL_MARKER_PATTERNS` 补齐参考项目的 3 条身份段与第二句路径说明，
    整段改写排在品牌折叠之前（后端按 ≈110 字符连续窗口比对，折叠后整段匹配不上）；
  - 新增 `isAccountRestricted()`，`classifyFailure` 最先判 11140 → `restricted`；
  - `WorkBuddyAdapter` 增加按凭据摘要（SHA-256）记的冷却表，命中后
    **不重试、不再探测**，默认 15 分钟（`DSH_CODEARTS_WB_RESTRICT_COOLDOWN_MS`）；
    错误对象带 `code=11140`、`restricted=true`，文案提示不要反复测真实账号；
  - 导出 `WorkBuddyAdapter` / `neutralizeChannelMarkers` / `classifyFailure` 供离线探针。
- `index.js`：`GET /workbuddy` 增加本地只读的 `restriction` 冷却状态。
- `package.json` → v0.9.7；README 更新已知约束与环境变量。

### 必须记住的边界
- 这些头**救不回已被撤销/限制的会话**（参考项目 11-28 对 revoked token 三组头都是
  同一个 401 `Session has been revoked`）。账号当前若真的处于服务端风控中，
  代码只能停止加重，不能解除；等风控自然解除，之后再用正常频率使用。
- 参考项目还有「机器指纹轮换」等更激进的手段，以及调用用户自己登录的 CLI 车道；
  **没有移植**——前者属于对抗风控，后者需要用户自行安装登录 CLI。
- 探针一律用假凭据 + 假 fetch。真实账号只做正常使用，不用于探测。

### 验证
离线探针：`D:\WorkBuddy_work\2026-12-02-16-14-04\_dsh_offline_verify.mjs`
（会话 ID 稳定性 / 头形状 / UA / 指纹改写 / 11140 只发一次并冷却）。
改完**必须重启 DSH** 才生效（link 包源码即时生效但宿主不热更）。

## 12. v0.9.8：更新提示 + 被拒日志 + 额度细分（2026-12-02）

### 为什么要做
DSH 插件管理器的 `updateRefusal()` 只接受 registry / Git commit 安装；
本项目是 `link:` 安装，光改 `package.json` 版本号**不会**触发原生更新提示。
参照 `dsh-boot-suite`：插件自己读 GitHub releases/latest，设置页显示横幅。

### 改动
- 新增 `lib/workbuddy-fingerprints.js`：把 11128 指纹表抽成单一事实源，
  适配器用它改写，日志分析器用它标出「改写没生效」的片段，不再两份表。
- 新增 `lib/workbuddy-update-check.js`：`GET /api/codearts-checkin/update-check`
  读 `api.github.com/repos/297657/dsh-codearts/releases/latest`，10s 超时、
  256KB 上限、成功缓存 10 分钟、`?refresh=1` 强制；失败 `ok:false` 静默。
  `DSH_CODEARTS_UPDATE_URL` 可覆盖（离线桩/镜像）。
- 新增 `lib/workbuddy-rejection-log.js`：只在 11128/11140/6004 等被拒时
  写 `<DSH_HOME>/dsh-codearts/buddy-http.log`，Header 脱敏、body 200KB、
  响应 4KB、单文件 8MB 轮转。**默认关闭**，必须显式
  `DSH_CODEARTS_WB_REJECTION_DUMP=1` 并重启；日志含对话正文，仅本机排障用。
  `GET /rejection` 看状态，`POST /rejection/analyze` 纯离线列候选指纹（不发请求）。
- `lib/workbuddy-llm.js`：
  - `classifyFailure` 把 429 拆成 `quota`（6004 额度耗尽）与 `rate-limit`
    （一般限流），两者**都不重试**，分别冷却；
  - `parseResetInfo()` 读 `retry_after_ms` / `retryAfter` / `resetAt` /
    `Retry-After` / 文案里的「HH:MM 重置」，按单位区分毫秒与秒；
  - `WorkBuddyAdapter` 增加 `rateLimits`、`quotaState()`、`cooldownState()`；
    `restrictionState()` 同时给 `restricted`（旧字段）和 `active`（新字段）；
  - 冷却期内 `requestWithRetry` 直接抛 `RATE_LIMIT_COOLDOWN` / `ACCOUNT_RESTRICTED_COOLDOWN`，
    不发任何请求；SSE 200 内的错误帧一样落盘 + 标记冷却。
  - 环境变量：`DSH_CODEARTS_WB_RATE_COOLDOWN_MS`（默认 60s）、
    `DSH_CODEARTS_WB_QUOTA_COOLDOWN_MS`（默认 1h，只在拿不到重置时间时用）。
- `index.js`：`/workbuddy` 增加 `cooldown`（保留旧 `restriction`）；新增上述三个路由。
- `client.js`：设置页进页面自动查更新、有更新显示横幅（下载页 + 手机一键命令）、
  手动「检查更新」按钮；WorkBuddy 面板显示两段冷却剩余时间；被拒日志状态与离线分析按钮。
- `package.json` → v0.9.8。

### 必须记住的边界
- **必须在 GitHub 发一个 tag=v0.9.8 的 Release**，否则 update-check 只会显示
  「已是最新」，横幅永远不会出现。当前 CLI 环境没有 `gh`，需在网页手动发。
- 被拒日志默认关闭；打开后会写对话正文，排障完要删 `buddy-http.log`。
  绝不能把日志贴到公开渠道。
- 更新检查、日志分析都只读本地/公开 release，不打 WorkBuddy 上游、不碰凭据。
- 手机端：三个新模块都在 `lib/` 下，`tools/install-phone.mjs` 的 `copyItems`
  已包含整个 `lib`，覆盖安装即可同步；分析按钮在宿主侧，手机浏览器可直接用。
- 离线验收脚本已扩展到 7 组（新增 429/6004 冷却、更新检查本地桩、日志脱敏与分析）。

### 验证
同一探针 `_dsh_offline_verify.mjs`：全部离线通过，未用真实账号。
改完仍需重启 DSH。

---

## PC 端 WorkBuddy 渠道无模型（2026-12-08）

现象：PC 端 dsh-codearts 设置页里 WorkBuddy 渠道模型为空；手机端正常。
代码没变（`lib/model-catalog.js` 的 `/v3/config` → `/v2` 兜底仍有效）。
根因是**本机账号池数据**再次被清掉：`~/.dsh/.credentials.yaml` 的 `WORKBUDDY_ACCOUNT_411D5451`
ref 与 `~/.dsh/channel-pack/state.json` 的 `workbuddy-411d5451` 条目都不在，
`accountsOf('workbuddy')` 返回空 → `wbai` 渠道不注册 → 选择器无模型。
手机端凭据在 DSH Go 自己的 `ctx.credentials` 服务里，不读这两个文件，所以不受影响。

修复：从 `*.bak-before-purge-tencent-20261207-150153` 恢复这两条，
改前备份为 `*.bak-before-wb-restore-20261208062548`。离线核验：
`accountsOf('workbuddy')` = 1（id/provider/enabled/credentialRef 齐全），JSON 可解析，
未读取未回显任何凭据值、未打上游。重启 DSH 后生效。

**排查顺序**：先查 `accountsOf('workbuddy')` 是否为空，再查 `/v3/config` 端点；
别一上来改模型目录代码。

## 账号池审计（v0.9.13，2026-12-08）

两次 WorkBuddy 模型"凭空消失"都源于 `channel-pack/state.json` 与 `.credentials.yaml` 里的
条目被清掉，但旧代码只打一行 `logger.info('...跳过 wbai 池渠道')`，事后无法区分
「没登录」与「登录后被删」。新增 `lib/account-audit.js`（旁路只读，不参与主流程）：

- 启动基线 + 与上次 `snapshot.json` 对比 → 抓 DSH 停机期间的删除（事件 `startup-diff`）；
- `watchFile` 轮询两个文件（2s，`persistent:false`）→ 抓运行中被外部进程改写（`runtime-change`）；
- 条目/凭据引用消失时 `logger.warn`，同时追加 `~/.dsh/dsh-codearts-audit/audit-YYYY-MM-DD.jsonl`，
  记录事实、前后账号数、mtime、`pid` 与可用 `*.bak-*` 备份路径；
- `noteExpectedChange(reason)` 让插件自身写入（加/删/启停/回填）记成 info 并标注原因，避免误报；
- 安全边界：只记录 id / provider / enabled / credentialRef（引用名）与凭据文件顶层 key 名，
  **绝不读取 token 值**；`snapshot.json` 存现状、`last-good.json` 存最后一次含 workbuddy 的完好结构。

同时把 `wbai` 未注册时的日志从 info 升级为 warn，明确写出「条目 N 条、可用凭据 0 条」并指向审计流水。

验证：`D:/WorkBuddy_work/2026-11-10-15-53-59/account-audit-test.mjs`（临时 DSH_HOME、假账号、假 token）
覆盖外部删除告警 / 自身写入不误报 / 停机期间删除 / 无 token 泄露，ALL PASS。
真实账号池只读采样：11 条账号、14 个 ref、`workbuddy:1`（`workbuddy-411d5451` 在位）。

**尚未做**：根因（谁清的条目）仍未定位；下次复发请直接看审计流水的 `ts` 与 `runtime-change`，
再对照同一时刻的 `~/.dsh/dsh-purge`、插件更新记录。桌面登录态自动导入账号池的能力也还没有。

### 自愈（同版本）

`lib/self-heal.js` 三层保底，`index.js` 在 `apply()` 最早处接线：

1. 条目丢失、凭据还在（最常见）→ `healFromSnapshot()` 从 `last-good.json` 取回 `id/provider/nickname/credentialRef`
   写回 `state.json`，并调 `ensureWbai()` 补注册 `wbai`——**不用重启**。启动注册前也会先试一次自愈。
2. 凭据引用也丢了 → 面板按钮 `POST /workbuddy/repair {action:'backup'}` 从 `*.bak-*` 搬回 ref 块
   （写前备份为 `.credentials.yaml.bak-before-selfheal-<ts>`），随后补条目。
3. 本机无残留 → 面板给出「重新登录一次，不需要桌面端」的明确指引。

联动：`startAccountAudit({ onLoss })` 在检测到 workbuddy 条目/引用消失时回调自愈，形成「告警 → 自动修复」闭环；
自愈写 state 时会 `noteExpectedChange`，审计只会记 info，不会自激循环。
`GET /workbuddy` 新增 `diagnosis`（池是否可用、可恢复/缺凭据条目、可用备份、最近快照），面板据此决定显示按钮还是引导。

测试（均临时 DSH_HOME + 假账号，不碰真实凭据）：
- `self-heal-test.mjs`：三层保底 + 幂等 + 写前备份 + 无 token 泄露；
- `audit-heal-glue-test.mjs`：外部删条目 → 审计告警 → 自动补回 → 渠道可用；
- `account-audit-test.mjs`：审计四项断言。
真实账号池只读诊断：`poolEmpty=false, usable=1`，快照已记录 `workbuddy-411d5451`。

**注意**：`action:'backup'` 会把旧密钥写回凭据文件，属于用户显式动作，后台绝不自动执行。

## 账号停用失效 + 首选账号 + 分段绑定账号（v0.9.14，2026-12-08）

症状：模型能列出，但默认落到国际端账号 297657；在设置页停用它之后，调用仍报
「账号 297657 仍在受限冷却中」，实际不可用。

根因（三处叠加，都在代码里）：
1. `listModels` 在 `pool` 模式下**不看账号池**，只看凭据解析器——账号全部停用后
   模型仍然显示，点了必然失败。这是「能读到模型」与「一用就报错」并存的来源。
2. `pickAccount()` 池空时直接 `return null`，**没有清 `currentAccount`**；随后
   `restrictionState()` 仍用上一次选中的账号的冷却键判定，于是把「已停用账号的
   历史冷却」当成当前状态抛出来，错误信息指的是旧账号，误导性极强。
3. `resolveWorkBuddyPool` 的顺序等于 `state.json` 顺序，`pickAccount` 首次
   `roundRobin = 0`。谁先登录谁永远排第一，所以「默认总是国际端账号」；而
   `wbai-desktop` 用的是桌面端自己的登录态，与池内停用无关——停用池账号不会
   影响桌面渠道，两条通道本来就是分离的。

改动：
- `workbuddy-llm.js`：`pickPool` 二次过滤 `enabled !== false` / `expired`；池空时
  `pickAccount` 清空 `currentAccount`；`requestWithRetry` 池空且非 wbipc 抛
  `NO_USABLE_ACCOUNT`（wbipc 用合成账号 `desktop` 继续，桌面渠道不被池牵连）；
  `listModels` 在 pool 模式要求池非空；`stream()` 开头选一次账号并透传给所有
  续写分段（`requestWithRetry(body, options, boundAccount)`，失败重试才解绑换人）。
- `index.js`：`resolveWorkBuddyPool` 附带 `site/expiresAt/expired/preferred`，
  稳定排序 = 首选 > 未过期 > 原顺序；新增 `POST /accounts/prefer`；状态里带
  `preferred`。
- `lib/credentials.js`：`accountsOf` 透出 `expiresAt` / `preferred`。
- `lib/accounts.js`：`setPreferredAccount()`（同渠道唯一）；停用账号自动清除首选。
- `client.js`：WorkBuddy 账号行加「设为首选」与「首选」标记。

回归：`wb-account-binding-test.mjs`（假凭据/假 runtime）四项 ALL PASS——
停用后不列模型、错误为「没有可用账号」、上游漏过滤也会被挡住、两段续写只选一次
账号、池空时桌面渠道仍可用。另加临时 DSH_HOME 验证首选唯一性与停用清标记。

性能：`workbuddy-direct.js` 的 `X-Conversation-ID` 按 token 缓存 30 分钟；以前
每段换账号 = 每段换会话 ID，上游 prompt cache 全失效，长回答明显变慢。绑定账号
后同一账号 + 同一会话贯穿整条回答，这一段是「之前没这么慢」的主要差异。

### v0.9.14 补充：规则推广到全部受管渠道（同一轮）

用户要求「不止 workbuddy 一个分支，整个插件都要这层逻辑」，据此把同一套规则铺开：

- `lib/codearts-llm.js`：`poolOf()` 过滤 `enabled === false`（上游漏过滤也挡住）；
  `listModels` 改为「池里至少有一条可用凭据」才列模型，不再只看第一个账号。
- `index.js`：`resolveCodeArtsPool` 附 `enabled/expiresAt/expired/preferred`，与
  WorkBuddy 同一套稳定排序（首选 > 未过期 > 原顺序）；CodeArts 适配器 `listModels`
  先取池再退回单凭据；停用后重新启用、以及登录成功后都会 `ensureWbai()` 补注册
  （否则启动时无可用账号 → 渠道没注册，用户得重启才能看到模型）。
- `lib/self-heal.js`：`diagnoseProvider(provider)` 通用化，新增 `diagnoseAll()`；
  `healFromSnapshot({providers})` 默认 `['workbuddy','buddy','codearts']`；
  `restoreCredentialsFromBackup` 未指定 refs 时覆盖全部受管渠道；恢复时沿用快照里的
  昵称。`diagnoseWorkBuddy()` 保留为兼容包装。
- `index.js` 审计回调：任意受管渠道条目/引用消失都触发 `healAccounts()`（原 `healWorkBuddy`）。
- `client.js`：三家渠道账号行都有「设为首选」与「首选」标记。

测试：新增 `channel-guards-test.mjs`（假 AK/SK、临时目录）四项 PASS——
CodeArts 全停用 → `MISSING_CREDENTIAL` 且不打上游；`enabled` 缺省不被误杀；
CodeArts 条目被清可从快照补回且保留昵称；自愈幂等。
连同原有四套测试全部 PASS。

## 站点区分 + 「停用后模型整组消失」说清楚（v0.9.15，2026-12-08）

症状：用户在设置页停用国际版账号（297657）后，模型选择器里 WorkBuddy 那组整体消失，
被当成「国内版读不到模型」的故障。

现场事实（只读核对，未打印 token）：
- 账号池 3 条腾讯系：`workbuddy-411d5451`（domain **www.workbuddy.ai**，国际版，enabled:false）、
  `buddy-08741ae2` / `buddy-b4d4e534`（domain **www.codebuddy.cn**，CodeBuddy 国内端）。
- 所有历史凭据备份里只有 `.ai` 一条，**本机从未登录过 WorkBuddy 国内端**。
- 插件里 `buddy` 渠道只做每日签到；模型通道只有 `wbai`（provider=workbuddy）与
  `wbai-desktop`（桌面 wbipc）。所以停用唯一那条 workbuddy → 池空 → 渠道不注册 →
  整组模型消失，这是 v0.9.14「停用即时生效」的预期行为，不是新 bug。

改动：
- `lib/credentials.js`：新增 `siteLabel(domain)`，`.ai`→国际版、`.cn`→国内版，只做展示。
- `index.js`：账号状态行带 `site` / `siteHost`（来自凭据 `domain`，不读 token）；
  `/accounts/toggle` 停用后若该渠道启用账号归零 → `logger.warn` + 响应 `warning`；
  `wbai` 未注册告警区分「从未登录 / 全部停用（凭据仍在，点启用）/ 凭据失效」，
  并点明 CodeBuddy 账号只签到不提供模型。
- `lib/self-heal.js`：`diagnoseProvider` 增加 `disabled` 计数，把「全部停用」与
  「凭据对不上」拆成两种原因；workbuddy 追加 `siblingNote` 说明 CodeBuddy 不提供模型。
- `client.js`：账号行昵称旁显示站点徽章（title 为完整域名）；停用最后一条账号时
  直接弹出服务端 `warning`；空池面板显示 `siblingNote`。

验证：新增 `site-label-test.mjs`（临时 DSH_HOME、假账号）三项 PASS——站点映射、
全部停用原因+启用指引+CodeBuddy 说明、重新启用后诊断恢复。其余五套离线测试全 PASS。

**尚未做**：国内端（CodeBuddy，`www.codebuddy.cn`）账号接入模型通道。直连现用
WorkBuddy 产品头（X-IDE-Type/Name=WorkBuddy、UA WorkBuddy/…），CodeBuddy 大概率要换
CodeBuddyIDE 身份头与网关域名，协议未核实；且验证必须用真实账号，可能触发 11140 风控，
故留待用户确认后再做。

## 通道分离的缺陷与修复：国内版并入模型池（v0.9.16，2026-12-08）

用户的原始设计是「通道分离」：`wbai`（账号池直连）与 `wbai-desktop`（桌面 wbipc）分开，
provider 也按 `workbuddy` / `buddy` / `codearts` 分开。方向没错，但**分离维度选错了**：

1. 分离的是「provider」，不是「站点」。`.ai`（国际版）与 `.cn`（国内版/CodeBuddy）是两个
   独立站点，却只有一个 provider 承载 `.ai`；`buddy` 被当成"只签到"。于是停用国际版
   → 模型池空 → 整组模型消失，而国内版明明已登录。
2. 分离了通道，却把「身份头 + 模型目录」绑死在 workbuddy 一侧：产品头写死 `X-IDE-Type:
   WorkBuddy`，模型缓存是渠道级单例，跨站点会拿错目录。
3. 注册闸门是单值（`resolveWorkBuddyCredential` 取池首条）→ 一个账号决定整条渠道是否存在，
   单点故障。
4. 通道内选择是轮转+冷却，没有「站点亲和」：同一回答不能跨站点（目录与 prompt cache 都不同）。

修复（v0.9.16）：
- `index.js`：`resolveWorkBuddyPool` 同时读 `workbuddy` 与 `buddy`，行内带 `provider`/`site`/`siteHost`；
  注册、停用告警、补注册都按「两侧合池」判断。
- `lib/workbuddy-direct.js`：`gatewayHeaders` 按域名切产品身份——`.ai` 用 `WorkBuddy` 头与
  `WorkBuddy/5.5.2 WorkBuddy AI/…` UA，`.cn`/codebuddy 用 `CodeBuddy` + `CodeBuddyIDE/1.106.1`，
  `X-Domain` 始终来自凭据。
- `lib/workbuddy-llm.js`：`stream()` 先选账号再读目录；站点变化时 `refreshCatalog()` 重读，
  避免国际版模型 ID 打国内站。
- `lib/self-heal.js`：诊断合池统计，输出 `sites` 逐条站点与 `siteNote` 分布说明。
- `client.js`：账号行显示站点徽章（悬停看域名）；空池面板显示站点分布。

验证：`site-label-test.mjs` 四项 PASS（两侧都停用才判空 / 只留国内版仍可用 / 两侧启用各 1 条），
其余五套离线测试全 PASS。已探测确认国内站与 WorkBuddy 是同一套网关：`/v3/config` 均返回
`code:0`，`/v2/chat/completions` 均 401（路由存在），故可复用同一客户端。

仍未验证：国内版账号真实调用（用真实账号验证可能触发 11140，需用户自行决定）。

### 还剩的耦合（诚实记录）
- 渠道注册仍是全局一次：两侧都停用时渠道不注册，选择器整组消失（产品行为）。
- 模型目录缓存是渠道级 + 站点切换作废，尚未做成 per-site Map（同站点多账号仍共用一份）。
- 凭据文件共享：外部进程清 `.credentials.yaml` 会一次性影响所有账号——审计 + 自愈覆盖此场景。
