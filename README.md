# dsh-codearts — DSH 多渠道签到与状态面板插件

DSH（DeepSeek Harness）的 Cordis 插件，挂在 `~/.dsh` 宿主上运行。核心做两件事：

1. **每日签到**：自动领取四个免费渠道的每日积分，无需人工操作；
2. **状态面板**：在 DSH 设置页提供可视化界面，展示各账号签到状态、剩余积分、并发会话情况，并支持页面内登录账号、终止会话。

## 功能总览

| 能力 | 说明 |
| --- | --- |
| 四渠道签到 | `buddy`（CodeBuddy 中国版）/ `workbuddy` / `codearts`（华为云 CodeArts）/ `glm-web`（智谱清言网页版），启动后 15s 自动跑一轮 |
| 剩余积分显示 | 四渠道余额面板：WorkBuddy / CodeBuddy 精确积分、CodeArts 资源包余量、清言积分流水回放（总/已用/即将过期/来源构成），按包聚合 |
| 会话治理 | 查询排队状态（`/api/v1/queue/status`）、并发闸门（每账号 3 路）、主动终止、45s 冷却 |
| 账号管理 | 设置页内 CodeBuddy / WorkBuddy 扫码登录（手机端出二维码图 + 自动存相册，微信「扫一扫 → 相册」即可完成授权）、CodeArts AK/SK 登录，多账号池按身份判重（refresh_token JWT 解析） |
| 模型渠道 | CodeArts 注册 `devcloud/*` provider（DSML 工具通道）；WorkBuddy 注册两个别名 provider——`wbai/*`（凭据直连 + 多账号池轮转）与 `wbai-desktop/*`（桌面端 wbipc 单账号），分段续写、11128 指纹改写内建 |
| Kilo 免费池直连（v0.9.3+） | `kilodirect/*` provider，匿名直连 `api.kilo.ai`，绕过 Magpie 本地网关的挂死与共享池限流；默认开思考（medium）并抬高最低输出预算，实测会吃空正文的 `nemotron lightning` 自动降到 low |
| 上下文压缩兼容 | `wbai/*`、`devcloud/*`、`kilodirect/*` 都实现同步的 `imageRequestPricing()`，修复压缩/模型切换报 `imageRequestPricing is not a function` |
| 账号池隔离冷却（v0.9.9） | WorkBuddy 冷却按**请求实际账号**记账：A 账号撞 11140/429/6004 只锁 A，池内有健康账号自动切换重试，全冷却时拒绝发请求；一个账号受限不再拖死其它账号 |
| PC 端双渠道分离（v0.9.9） | `wbai` = 固定凭据直连 + 账号池轮转（PC/手机通用）；`wbai-desktop` = 桌面 wbipc 单账号（桌面在跑才注册）。两渠道独立冷却与模型目录，PC 端不再被桌面端锁死 |
| 更新检查限流退避（v0.9.10） | GitHub 匿名 API 限流（403/429）后退避缓存 30 分钟，不再每次进设置页都撞限流把共享出口 IP 的窗口续期；点「刷新」绕过退避 |
| 内置 WorkBuddy 插件（随同步包） | 同步包随带 `@local/dsh-workbuddy`（当前 1.4.5，`make-sync.mjs` 从同级源码目录打包进 `plugins/dsh-workbuddy/`）：修复 WorkBuddy 5.12.x launcher 布局取钥失败（自动探测 `versions/*/WorkBuddy-app.exe`，`WB_BIN` 可覆盖）、直连补齐身份头解决 12403、`getAccount()` 改读本地登录态 |
| 登录占位账号清理（v0.9.11） | 手机端登录超时残留的 `pending` 占位账号（进程被回收留下的孤儿条目）会被自动识别并清理，不再悄悄留在列表里 |
| 账号池审计 + 自愈（v0.9.13） | 1）审计：`channel-pack/state.json` 与 `.credentials.yaml` 全程旁路监听，启动对比上次快照抓停机期间的删除、运行中轮询抓外部改写；条目或凭据引用消失时 `warn` 并落盘 `~/.dsh/dsh-codearts-audit/audit-YYYY-MM-DD.jsonl`（时间、前后账号数、mtime、可用备份路径）。只记 id / provider / credentialRef 等结构信息，不读 token。2）自愈：条目被清但凭据还在时**自动从审计快照补回**并补注册 `wbai`，无需重启；凭据引用也丢了则设置页给「从本机备份恢复凭据」按钮（写前自动备份）；都没有时明确引导重新登录（不需要桌面端） |
| 停用即时生效 + 首选账号 + 全渠道自愈（v0.9.14） | 1）**所有受管渠道**（`wbai` / `devcloud` / CodeBuddy）：池内账号全部停用后不再列出模型（原来列表里还有、一点就失败），调用直接报「没有可用账号」，不再拿旧账号的冷却状态搪塞；2）池过滤二次校验 `enabled === false`，停用立刻生效，不依赖调用方是否记得过滤；3）账号行支持「设为首选」，默认账号不再由「谁先登录」决定（之前国际端先登录就永远是它）；4）一条回答的所有续写分段绑定同一账号，分段之间不再轮转——避免整条回答中途换人、会话缓存失效导致的首字变慢；5）自愈从「只救 WorkBuddy」扩到 `workbuddy` / `buddy` / `codearts`，任意渠道条目或凭据引用被清都能从审计快照/本机备份补回，并在启用账号、登录成功后自动补注册渠道 |
| 站点区分 + 停用提示（v0.9.15） | 1）账号行显示**站点徽章**：`www.workbuddy.ai` → 「国际版」、`www.codebuddy.cn` → 「国内版」，鼠标悬停可看完整域名——国内端与国际端是两个独立站点，模型与额度互不相通，停用一侧不会影响另一侧；2）停用**最后一个启用账号**时不再静默：服务端打 `warn` 并在设置页写明「该渠道的模型会从选择器消失，账号与凭据仍在，点「启用」即可恢复」；3）诊断区分「全部停用」（给出启用指引）与「凭据失效」（给出恢复/重新登录指引），并说明 CodeBuddy（国内端）账号只参与签到、不提供模型 |
| 国际版 + 国内版同池（v0.9.16） | 以前模型池只读 `provider=workbuddy`（`.ai` 国际版），停用国际版账号后国内版（CodeBuddy，`.cn`）明明已登录却读不到任何模型。现在两个 provider 合成**一个模型池**：凭据 `domain` 决定站点（`.ai`→国际版、`.cn`→国内版），面板账号行显示站点徽章；请求按站点切产品身份头（国际版 `WorkBuddy`，国内版 `CodeBuddyIDE` + `X-Domain`）；切换站点时自动作废并重读模型目录，避免拿国际版模型 ID 打国内站。停用一侧时另一侧照常出模型，两侧都停用才会整组消失 |
| 站点分离到选择器（v0.9.17） | 以前国际版与国内版共用一个渠道名「WorkBuddy 在线模型」，面板上能看出站点、**模型选择器里却看不出**，停用一侧后更是无从判断当前用的是哪一边。现在站点变成**渠道级**属性：只有一侧账号时该渠道直接叫 `WorkBuddy·国内版` / `WorkBuddy·国际版`；两站都有账号时注册三个渠道——`wbai-cn`（国内版）、`wbai-intl`（国际版）各自独立的模型目录/冷却/账号轮转，`wbai` 保留为兼容别名（老会话的 `wbai/xxx` 继续可用）但不进选择器。名字刻意压到不宽于旧名（选择器那一行约 18 半角宽，`WorkBuddy 在线模型 · 国际版` 会被截断成「WorkBuddy 在线…」）。手机端与 PC 共用同一份逻辑：没有 `state.json` 明文时用凭据 `domain` 兜底判站。另外池解析按**文件 mtime** 缓存，避免为多个渠道重复读 YAML 拖慢首字 |
| 同身份重登改为刷新原账号（v0.9.18） | 在插件里退出 CodeArts 账号后重新登录，如果池里还留着同一华为云账号的另一条记录，旧逻辑会把新凭据连同占位账号一起丢弃——网页显示「登录成功」，插件却毫无变化。现在判重命中同身份账号时，直接把新凭据写回那条账号原有的凭据引用，同步刷新昵称与有效期，不产生重复行；写入后若账号池更新失败会恢复原凭据。手机端没有明文凭据文件时，改走 `ctx.credentials` 读取身份比对，同一账号不会再被加成两行 |
| 退出账号回滚与站点标签双通道（v0.9.19） | 退出账号改为先删池记录、再清凭据，凭据清除失败时把账号条目恢复原样，不再留下孤儿凭据或凭空消失的条目。状态页站点标签改走 `ctx.credentials` 双通道，手机端没有明文凭据文件时也能正确显示国内版 / 国际版 |
| 一键更新（v0.9.20） | 设置页点「立即更新」即可自动完成：下载 `dsh-codearts.zip`（镜像优先，失败自动换源）→ 校验 zip 完整性、官方大小与 SHA-256 → 备份旧源码 → 覆盖 → 提示重启引擎。覆盖中途失败会把原目录连 `.git` 一起还原，不会把源码目录搞没。也保留了「选择安装包」本地选包、「打开下载页」和手机命令三条手动出口 |
| 智谱清言网页版渠道（v0.9.21） | 新增 `glm-web` provider：用 chatglm.cn 网页版登录态跑 DSH agent（消耗网页版积分，不消耗开放平台 API 额度）。登录三路径自动拿登录态——本机清言客户端静默导入 / 专用登录窗口（CDP 轮询回传，手机端可看实时画面扫码）/ 系统浏览器兜底，另有「手动粘贴登录态」；访客令牌全链路识别拒绝。多账号池与其它渠道完全同构：设为首选 / 停用 / 退出 / 按账号签到。线上动态模型目录（`selected_model` + 推理强度），积分明细用流水回放精确拆出 总 / 已用 / 即将过期 / 赠送来源构成（对不上账宁缺毋滥）。⚠️ 非官方私有网页接口，风控风险自担，仅供个人学习研究 |
| 清言跨轮上下文与本机工具回归（v0.9.26） | 修复清言 Agent／任务模式只发送最后一条用户消息的问题：现与免费聊天一样，从 DSH 持久消息重发完整会话历史，重启后仍可恢复上下文。新增免费聊天／Agent 跨轮记忆断言，以及「文本调用 → DSH 本机执行 → `role:'tool'` 结果回灌 → 最终答复」两轮闭环测试；清言测试集 40 项全部通过 |
| 清言积分 Agent/任务模式与上下文优化（v0.9.25） | 查清并打通清言三种模式：免费网页聊天走 `/backend-api/assistant/stream`（0 积分），任务模式走 `/agent-api/chat/stream`（`chat_mode: chat_agent`），Agent 模式走 `/mainchat-api/engine/stream`（`chat_mode: engine_agent` + `device_id` + `work_permission`）。新增两个模型条目：`glm-web/agent`（清言 · Agent 云端沙箱，实测每轮 2 积分，收尾读 `meta_data.right_left` 并在答复末尾标注积分消耗）与 `glm-web/task`（清言 · 任务，注意其推理档位收 `high/low` 而非 `thinking`）。⚠️ 积分模式跑在清言云端 workspace，用的是它自带的 Bash/Read/Write 等工具，**不能操作本机文件**；操作本机仍选 GLM-5.3 / Flash 免费条目。同时补上：较早工具结果超阈值自动压缩（保留最近 6 条完整）、说明书末尾工具名白名单（减少编造 retrieve 之类名字）、工具轮次上限提醒（默认 30 次）。手机端与 PC 同一套 HTTP 调用与模型目录，设置页说明同步区分三类模式。`glm-web-test` 扩至 38 项全通过，两个积分模式均实机验证通过 |
| 清言工具闭环修复（v0.9.24） | 修复 `glm-web` 只能纯文字聊天、工具结果回灌不到模型的问题：`stream()` 读取宿主 `options.system` 并放进转写上下文；`renderTranscript()` 新增 DSH 实际的 `role:'tool'` + 消息级 `toolCallId` 分支（旧实现只认 `tool-result` 块）；`reasoning` 块改用 DSH 契约要求的 `reasoning-delta`（原误用 `text-delta` 会与正文串块）；只在模型出现行动意图或坏信封时重试，普通纯文本回答不再白调一次模型；彻底重写清言 SSE 归并——按 `if_increase_push` 增量累加、`logic_id` 分段独立算增量、结束快照只替换不拼接（修掉实机出现的正文重复），并保留提问回显剥离。实机验证两轮工具闭环 `pwsh → TOOL_RESULT → ok`，`glm-web-test` 扩至 35 项全通过 |
| 修复误调工作流与协议泄漏（v0.9.23） | 修复清言把「参数含 script 的 workflow 多智能体编排工具」误判为代码沙箱、在提示词里教模型写 tools.pwsh 导致 ReferenceError: tools is not defined 的问题；现在只在真正的 run_code 程序化模式才给 PTC 指引，并明确提示 workflow 沙箱无 tools、普通操作直接调命令/文件工具。流式解析重构：按 [call: 分段独立解析（前段残缺不吞后段）、支持无外壳裸 [call: 调用、解析失败硬拦截不再把 [function_calls] 协议原文泄漏到聊天正文（自动纠错重试 + 干净中文兜底），宽松参数解析兼容代码字符串内未转义引号与 Windows 路径 |
| 工具调用修复 + 微信扫码登录（v0.9.22） | 修复清言渠道「只能聊天、不能改代码/控设备」：路径转义定向修复（`C:\test` 类合法转义不再被吞）、残缺工具调用跳过而非发空参数、工具说明书预算 2 万 → 6 万字符、默认推理档位改为「深度」——实机两轮工具闭环验证通过。新增引擎侧微信扫码登录：设置页内嵌二维码（手机长按识别 / PC 微信扫一扫），引擎长轮询确认后自动换 token 进账号池，手机端与 PC 同一套流程，无需系统浏览器与手动粘贴 |

详细的功能版本沿革见 [docs/功能清单.md](docs/功能清单.md)。

## 智谱清言：上下文与工具调用

清言网页接口的每次请求按新对话处理，插件由 DSH 的 `options.messages` 重新转写并发送当前会话历史，不要求模型或网页端自己保存上下文。免费聊天与 Agent／任务模式采用同一套历史转写；较早的超长工具结果会压缩，最近 6 条保持完整。

| 使用目标 | 应选模型 | 工具运行位置 |
| --- | --- | --- |
| 读写本机文件、执行本机命令、使用 DSH 工具 | `清言 · GLM-5.3` / `GLM-5.3-Flash` / 默认通用 | DSH 所在设备 |
| 在清言云端 workspace 自主完成任务 | `清言 · Agent（云端沙箱）` / `清言 · 任务（轻量）` | 清言云端，不直接访问本机文件 |

普通免费条目通过文本协议桥接工具：模型生成调用块，插件转成 DSH `tool-call` 事件，执行后将 `role:'tool'` 结果连同历史回灌给模型。协议格式损坏时自动纠错重试，不把内部协议文本当作最终答复。更新后须完全退出并重新启动 DSH；已在进行的旧会话仍可由历史消息恢复，但行为异常的会话建议新开一个再验证。

## 安装

本插件通过 `link:` 方式安装（改源码即时生效，重启 DSH 后加载）：

```
# 1. 源码放到任意目录，如 D:\dsh-codearts
# 2. profile 的 package.json 中加依赖
#    "@local/dsh-codearts": "link:D:/dsh-codearts"
# 3. npm install 后重启 DSH

# 或直接使用跨设备同步包（推荐，含自动安装器）：
# 同步包解压后执行
node install.mjs
```

## 目录结构

```
index.js          宿主半身：路由注册、状态缓存、账号池、提示系统、占位账号清理
client.js         浏览器半身：设置页 UI（签到/会话/积分/账号管理）
lib/
  codearts-llm.js   CodeArts 模型渠道（账号池轮转、排队等待、流式）
  workbuddy-llm.js   WorkBuddy 模型渠道（双渠道工厂 mode: auto/pool/desktop、账号池轮转、按账号隔离冷却、分段续写、11128 指纹改写）
  wbipc-client.js   WorkBuddy 桌面端命名管道客户端（HMAC 握手 + JSON-RPC）
  workbuddy-direct.js WorkBuddy 凭据直连客户端（构造网关头直连 /v2/chat/completions、useCredential 凭据钉住）
  codearts.js       CodeArts 签到协议（AK/SK 签名）
  glm-web.js        智谱清言网页版渠道（动态模型目录、SSE 差分、签到流水回放、账号池 upsert）
  glm-web-login.js  清言登录：本机客户端静默导入 / 专用登录窗口 CDP 轮询 / 系统浏览器兜底
  codearts-login.js CodeArts 登录与 token 刷新
  sessions.js       会话并发闸门与终止
  accounts.js       账号清单读写
  credentials.js    凭据读取（明文文件 + ctx.credentials 服务双通道，跨平台）
  identity.js       refresh_token JWT 身份解析（账号判重）
  duplicates.js     重复账号标记
  buddy.js          CodeBuddy/WorkBuddy 签到与积分
  buddy-login.js    CodeBuddy 扫码登录
  sigv4.js          华为云 SigV4 签名
  dsml.js           DSML 工具通道协议
  model-catalog.js  WorkBuddy 模型目录兼容层（/v3/config 优先，旧接口回退）
  kilo-direct.js    Kilo 免费池直连渠道（匿名直连 api.kilo.ai，绕开 Magpie 本地网关）
  image-pricing.js  图片请求 token 同步计价（WorkBuddy/CodeArts 两渠道共用）
  workbuddy-fingerprints.js 11128 渠道校验指纹表（单一事实源）
  workbuddy-rejection-log.js 被拒请求落盘与离线定位（默认关闭）
  workbuddy-update-check.js GitHub Release 更新检查（403/429 限流退避）
tools/
  make-sync.mjs     打同步包（--plugin-only 打纯插件包；随包打包 plugins/dsh-workbuddy 内置插件）
  install-sync.mjs  同步包安装器（合并式，不破坏目标已有数据）
  install-phone.mjs 手机本机引擎一键安装器（自动探测 profile、建软链，无需 npm install）
  probe-pending-cleanup.mjs 登录占位账号清理离线探针
  secret-scan.mjs   敏感信息扫描（commit 前自动执行）
plugins/          仅存在于同步包里（make-sync 产物）：dsh-codearts 与 dsh-workbuddy（@local/dsh-workbuddy，随包分发）两个插件源码
docs/             说明文档（功能清单）
```

## 环境变量（均可覆盖，有默认值）

| 变量 | 作用 |
| --- | --- |
| `DSH_CODEARTS_AUTO_CHECKIN_DELAY_MS` | 启动后自动签到延迟（默认 15000，0 关闭） |
| `DSH_CODEARTS_STATUS_TTL_MS` | 状态缓存 TTL（0 关闭缓存） |
| `DSH_CODEARTS_QUEUE_BACKOFF_MS` | CodeArts 并发退避计划（逗号分隔毫秒数，默认 `3000,9000,20000`，覆盖内部排队的 QUEUE_WAIT_PLAN_MS，见 lib/codearts-llm.js） |
| `DSH_CODEARTS_WB_RESTRICT_COOLDOWN_MS` | WorkBuddy 命中 11140 账号受限后的冷却毫秒数（默认 900000，即 15 分钟） |
| `DSH_CODEARTS_PENDING_MAX_AGE_MS` | 登录占位账号超时清理阈值（默认 600000，即 10 分钟；超龄且凭据未写入的 pending 账号自动清理，见 index.js） |

## ⚠️ 已知关键约束

- **CodeArts 的 refresh_token 是一次性的**：刷新即作废，多设备共用账号会互相踢下线。次要设备需重新登录。
- CodeArts 每账号**并发会话上限 3**，插件内置闸门，勿在插件外并发调用。
- 判定签到结果看响应体 `code` 字段而非 HTTP 状态（重复签到是 HTTP 400 + `code:10001`）。
- **WorkBuddy 模型渠道有两个渠道**（v0.9.9 起分离）：`wbai` = 固定凭据直连 + 账号池轮转（PC/手机通用）；`wbai-desktop` = 桌面 wbipc 单账号（桌面端在跑才注册）。两者都要本设备登录了 WorkBuddy 账号。渠道校验（11128）校验的是消息文本指纹（system/assistant 里的第三方 agent 片段），插件已内置改写 + system 降级两道处理。
- 直连模式遇到 `11140`（账号因异常活动被风控，即「账号受限」）时属服务端策略，与平台无关。插件会**立即停止重试**并把该账号冷却 15 分钟（可用 `DSH_CODEARTS_WB_RESTRICT_COOLDOWN_MS` 调整）。冷却按**账号隔离**记账（v0.9.9 起）：一个账号受限只锁该账号，池内有健康账号自动切换重试，不会拖死其它账号；每账号冷却视图在 `/api/codearts-checkin/workbuddy` 的 `cooldown.accounts[]`。这些措施只能防止继续加重风控，**不能解除服务端已有的限制**；请等风控自然解除，并用真实账号只做正常使用、不要反复探测。
- 直连的网关头已对齐参考实现：会话级稳定 ID + 轮级/每请求 ID 三层归属头、共享 traceId 的 traceparent/B3、按域名区分的 UA。这些头只降低健康账号被误判为异常的概率，救不回已失效/被限制的会话。
- `429` 不再当普通瞬时错误重试：一般限流与 `6004` 频率额度耗尽分别解析重置时间并冷却，冷却期内插件不发任何请求。状态在 `/api/codearts-checkin/workbuddy` 的 `cooldown` 字段（v0.9.9 起含 `cooldown.accounts[]` 每账号视图），设置页也会显示剩余秒数。

### 更新提示与一键更新（v0.9.8+；v0.9.20 起支持一键更新）

本项目是 `link:` 安装，DSH 插件管理器不会弹原生更新提示。插件改为自己检查 GitHub Release：打开设置页会自动查一次，有新版本就显示横幅；网络失败静默，不影响签到。

- **要让提示生效，必须在 GitHub 发布一个 Release**（tag 与 `package.json` 版本号一致即可）。只推代码、不发 Release，横幅不会出现。
- **一键更新（v0.9.20）**：横幅上点「立即更新」，插件会自动下载 `dsh-codearts.zip` → 校验 → 覆盖源码目录 → 提示重启引擎。下载按镜像优先、失败自动换源；校验 zip 完整性 + 官方 size + SHA-256；覆盖失败会把原目录连 `.git` 一起还原。**Release 必须带 `dsh-codearts.zip` 资产**，用 `node tools/build-release.mjs --publish` 发布会自动生成并上传。
- 手机端（DSH Go 本机引擎）同样走这条路径，覆盖的是 `<DSH_HOME>/plugins-local/dsh-codearts`；也可以继续用「手机更新命令」手动更新。
- 更新检查自带**限流退避**（v0.9.10 起）：GitHub 匿名 API 限流（403/429）失败后缓存 30 分钟，期间不再请求（共享出口 IP 的限流窗口不会因为反复进设置页而续期）；网络抖动等其它错误仍每次重试，点「刷新」绕过退避。
- 被拒请求日志是**可选**排障能力，默认关闭。需要抓 11128/11140 新指纹时，设置 `DSH_CODEARTS_WB_REJECTION_DUMP=1` 并重启 DSH；日志写到 `<DSH_HOME>/dsh-codearts/buddy-http.log`，只记被拒请求、Header 脱敏、8MB 轮转。**日志含对话正文，只留本机，排障后请删除，不要贴到公开渠道。** 设置页的「离线分析日志」只在本机扫描候选短语，不发任何请求。

| 环境变量 | 作用 | 默认 |
| --- | --- | --- |
| `DSH_CODEARTS_WB_RESTRICT_COOLDOWN_MS` | 11140 账号受限冷却 | 15 分钟 |
| `DSH_CODEARTS_WB_RATE_COOLDOWN_MS` | 429 一般限流默认冷却（有 Retry-After 时以服务端为准） | 60 秒 |
| `DSH_CODEARTS_WB_QUOTA_COOLDOWN_MS` | 6004 拿不到重置时间时的保守等待 | 1 小时 |
| `DSH_CODEARTS_WB_REJECTION_DUMP` | 是否写被拒请求日志（`1` 开启） | 关闭 |
| `DSH_CODEARTS_UPDATE_URL` | 更新检查的 release 接口地址（离线桩/镜像用） | 官方仓库 |
| `DSH_RELEASE_OUT` | `tools/build-release.mjs` 的产物输出目录 | `../03-发布包` |

## 📱 手机 / 桌面跨平台（v0.8.0+）

同一份代码同时支持桌面 DSH 与手机 DSH Go 的**本机引擎**（PRoot Linux + Node.js + `~/.dsh`）。做法照搬 Our Free Model：让平台差异只存在于少数能安全降级的边界。

| 能力 | 桌面端 | 手机 DSH Go | 原因 |
| --- | --- | --- | --- |
| 四渠道签到（含清言） | ✅ | ✅ | 纯 HTTP，与平台无关 |
| 页面内登录 / 添加账号 | ✅ | ✅ | OAuth / PKCE / DPoP + 本地回环 HTTP 回调；清言支持本机客户端静默导入、专用登录窗口实时画面扫码与手动粘贴三路径 |
| CodeArts 模型渠道 `devcloud/*` | ✅ | ✅ | 纯 HTTPS 到华为云，账号池在 `~/.dsh` |
| 凭据读取 | 明文文件 + 服务 | 走 `ctx.credentials` 服务 | 手机没有桌面明文 YAML，只有宿主凭据服务 |
| WorkBuddy 模型渠道 `wbai/*` | ✅（凭据直连 + 账号池轮转，v0.9.9） | ✅（凭据直连 + 账号池轮转，v0.9.9） | 用登录凭据构造网关头直连，PC/手机同一套逻辑，多账号轮转、按账号隔离冷却 |
| WorkBuddy 桌面渠道 `wbai-desktop/*` | ✅（桌面端在跑时，wbipc） | ❌ 自动跳过 | 走本机 WorkBuddy 命名管道，依赖 Windows 桌面端 |

实现要点：

- **凭据双通道**（`lib/credentials.js` 的 `resolveCredential`）：优先 `ctx.credentials.resolve(ref)`（宿主决定存储与解密），失败回退读明文文件。写凭据本来就用 `credentials.set`，两端一致。
- **WorkBuddy 双渠道**（v0.9.9）：`wbai` 是固定凭据直连 + 账号池轮转（PC/手机通用，`DirectClient.useCredential` 把一次请求连分段续写都钉在同一个账号上）；`wbai-desktop` 只在桌面端在跑时注册，走 wbipc 单账号。两渠道独立冷却、独立模型目录缓存。注册逻辑见 `index.js`：本设备未登录 WorkBuddy 就不注册 `wbai`，桌面端未运行就不注册 `wbai-desktop`，都不影响签到。逆向 WorkBuddy 客户端确认：11128「渠道校验」校验的是消息文本指纹（≈110 字符连续窗口比对）而非设备签名，网关身份头（Bearer + X-User-Id/X-Enterprise-Id + X-IDE-* + x-codebuddy-request 等）全部可从凭据和固定值构造。插件内置指纹改写 + system 降级两道处理。
- **新环境账号池**：`channel-pack/state.json` 不存在时按空池初始化并自动建目录，手机首次添加账号不会失败。
- 手机上首次使用需在各渠道**重新登录**（CodeArts 是一次性 refresh_token，多设备不能共用同一份凭据）。WorkBuddy 直连需本设备先添加一个 WorkBuddy 账号（设置页扫码登录）。

#### 手机端微信登录（v0.9.12+）

手机系统浏览器会把登录页的「微信登录」抢成微信小程序 deeplink，而小程序那条链不回传授权，后台轮询必然超时。v0.9.12 起改为：

1. 点「添加账号」，设置页直接渲染登录二维码（服务端生成 SVG，同时把 PNG 写进 `/sdcard/DCIM/Camera/workbuddy-login-<账号>.png`）；
2. 打开微信 →「+」→「扫一扫」→ 右下角「相册」，选中刚保存的二维码；
3. 微信用**内置浏览器**打开授权链接，点「微信登录」→「允许」；
4. 插件后台轮询拿到 token，账号自动入池（约 5~20 秒）。

要点：二维码 5 分钟内有效，每次登录都要重新点「添加账号」取新的；不要用手机浏览器直接打开授权链接（会跳小程序）。PC 端不受影响——桌面浏览器打开登录页仍按原方式扫微信二维码，二维码面板只在移动 UA 下出现。二维码生成是插件内置实现（`lib/qr.js` + `lib/vendor-qrcode.cjs`，MIT），不引入 npm 依赖，手机安装脚本无需 `npm install`。

### 在手机 DSH Go 上一键安装

本仓库是公开仓库，手机可直接下载。在本机引擎的终端/对话里执行（把整段一次性粘贴）：

```sh
cd /root 2>/dev/null || cd "$HOME"
curl -fsSL -o dsh-codearts.zip https://codeload.github.com/297657/dsh-codearts/zip/refs/heads/main \
  && python3 -c "import zipfile;zipfile.ZipFile('dsh-codearts.zip').extractall('.')" \
  && cd dsh-codearts-main \
  && node tools/install-phone.mjs
```

- 没有 `python3` 时改用 `unzip -o dsh-codearts.zip && cd dsh-codearts-main`（Alpine 先 `apk add unzip`；Ubuntu 先 `apt install unzip`）。
- 脚本只用 Node 内置模块，不跑 `npm install`、不联网、不碰账号与凭据；自动探测 `~/.dsh`（或 `/root/.dsh`、`DSH_HOME`）下所有 profile，逐个写 `link:` 依赖 + 软链，改动前自动备份（`.bak-phone-<时间戳>`），重复运行幂等。
- 可用 `--home <目录>` / `--profile <名字>` 指定路径，或先加 `--dry-run` 预演。
- 跑完在 DSH Go 里 **设置 › 本机引擎 › 重启引擎**，再到 **设置 › 插件** 确认已安装。这个插件是 `@local/` 私有包，不在插件市场里，重启后出现在「已安装」而非市场。
- 若本机引擎没有终端入口，也可把上面这条作为一条指令直接发给 DSH Go 的对话，让它在本机执行。

安装到手机：用 `tools/make-sync.mjs --plugin-only` 打纯插件包，或把源码放到手机 DSH Go 本机引擎的 profile 里用 `link:` 安装，重启后生效。

## 🔒 数据安全约定

本仓库**只放代码和文档，不放任何个人数据**。已入库内容经 [`tools/secret-scan.mjs`](tools/secret-scan.mjs) 全量扫描确认：无账号凭据、无 JWT、无 AK/SK、无邮箱/手机号、无个人目录路径。

- 凭据与账号清单始终留在本机 `~/.dsh/`（`.credentials.yaml`、`channel-pack/state.json` 等），由 `.gitignore` 排除；
- 每次 `git commit` 前自动跑敏感信息扫描（`.git/hooks/pre-commit`），命中即阻止提交；
- 新设备安装插件后，账号需在该设备上重新登录，不从仓库同步；
- 文档示例中的用户名路径统一写作 `<你的用户目录>`。

手动自查：`node tools/secret-scan.mjs`（全量）或 `node tools/secret-scan.mjs --staged`（仅暂存区）。

## 相关文档

- [docs/功能清单.md](docs/功能清单.md) — 版本沿革与功能点清单
- [MEMORY.md](MEMORY.md) — 开发备忘（协议细节与踩坑记录）
- [tools/SYNC-README.md](tools/SYNC-README.md) — 跨设备同步包使用说明

## 环境要求

- DSH（DeepSeek Harness）桌面版（profile `desktop`）**或**手机 DSH Go 的本机引擎
- Node.js ≥ 18
- 各渠道账号在该设备上已登录（桌面端凭据在 `~/.dsh/.credentials.yaml` 或宿主凭据服务；手机端在 `ctx.credentials` 服务）
- 使用 WorkBuddy 模型渠道时：`wbai/*` 需本设备已登录 WorkBuddy 账号（凭据直连，无需桌面端）；`wbai-desktop/*` 需桌面端在跑 WorkBuddy（走 wbipc）

---

此插件由 WorkBuddy 设计，并参考 Our Free Model 开发。
