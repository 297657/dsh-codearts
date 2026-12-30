/**
 * @local/dsh-codearts —— 浏览器半身。
 *
 * 只做一件事：在「设置」里注册一个签到页，把宿主半身 `/api/codearts-checkin`
 * 的结果画出来，并提供「立即签到 / 刷新」两个动作。
 *
 * 约定（与宿主半身一致）：
 * - 不发任何签到请求以外的调用，不改凭据，不碰模型路由；
 * - 状态词表固定为 checked-in / claimable / inactive / error，未知值按 error 展示。
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-codearts',
  factory: require => {
    const React = require('react')
    const { createElement: h, Fragment, useState, useEffect, useCallback } = React

    const module = { exports: {} }
    const exports = module.exports

    const inject = ['slots']

    const API = (() => {
      try { return new URL('api/codearts-checkin', document.baseURI).pathname } catch { return '/api/codearts-checkin' }
    })()

    const isMobileClient = () => /Android|iPhone|iPad|iPod|Mobile/i.test(
      typeof navigator === 'object' ? (navigator.userAgent ?? '') : '')

    async function api(path, opts = {}) {
      const { timeout = 60_000, ...fetchOpts } = opts
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), timeout)
      try {
        const res = await fetch(`${API}${path}`, { ...fetchOpts, redirect: 'error', signal: ctrl.signal })
        const text = await res.text()
        let payload
        try { payload = text === '' ? {} : JSON.parse(text) } catch { payload = { error: text.slice(0, 200) } }
        if (!res.ok) throw new Error(payload?.error ?? `HTTP ${res.status}`)
        return payload
      } finally {
        clearTimeout(timer)
      }
    }

    const CSS = `.dcs_root{--ease:cubic-bezier(.16,1,.3,1);display:flex;flex-direction:column;gap:14px;max-width:1080px;font-size:13px;line-height:1.55;color:var(--dsw-alias-label-primary);-webkit-font-smoothing:antialiased}.dcs_root *{box-sizing:border-box}.dcs_head{display:flex;align-items:flex-end;gap:14px;flex-wrap:wrap}.dcs_titles{display:flex;flex-direction:column;gap:6px;min-width:0}.dcs_titles h2{margin:0;font-size:23px;font-weight:760;letter-spacing:-.6px;line-height:1.2}.dcs_sub{margin:0;font-size:12.5px;color:var(--dsw-alias-label-secondary);max-width:70ch}.dcs_pills{display:flex;gap:6px;flex-wrap:wrap;margin-left:auto}.dcs_pill{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap}.dcs_dot{width:6px;height:6px;border-radius:50%;display:inline-block;flex-shrink:0}.dcs_dot.ok{background:var(--dsw-alias-state-success-primary)}.dcs_dot.warn{background:var(--dsw-alias-state-warn-primary)}.dcs_dot.err{background:var(--dsw-alias-state-error-primary)}.dcs_dot.idle{background:var(--dsw-alias-label-tertiary)}.dcs_sec{display:flex;flex-direction:column;gap:10px}.dcs_sechead{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;padding-bottom:6px;border-bottom:1px solid var(--dsw-alias-border-l1)}.dcs_sec_title{font-size:14px;font-weight:680;letter-spacing:-.2px}.dcs_sec_hint{font-size:11.5px;color:var(--dsw-alias-label-tertiary);margin-left:auto}.dcs_panel{display:flex;flex-direction:column;gap:8px;padding:12px 13px;border-radius:13px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3)}.dcs_chanacts{display:flex;justify-content:flex-end;align-items:center;gap:8px;margin:-2px 0 2px}.dcs_row{display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap}.dcs_row+.dcs_row{padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1)}.dcs_who{display:flex;flex-direction:column;gap:2px;min-width:150px}.dcs_who b{font-size:12.5px;font-weight:620}.dcs_who span{font-size:10.5px;color:var(--dsw-alias-label-tertiary);word-break:break-all}.dcs_msg{font-size:11.5px;color:var(--dsw-alias-label-secondary);flex:1;min-width:180px}.dcs_dim{margin-top:2px;font-size:10.5px;color:var(--dsw-alias-label-tertiary)}.dcs_off{display:inline-block;margin-left:6px;padding:1px 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);font-size:10.5px;color:var(--dsw-alias-label-tertiary)}.dcs_rowacts{display:flex;gap:6px;flex-shrink:0;margin-left:auto}.dcs_btn.danger{color:var(--dsw-alias-state-error-primary)}.dcs_btn.danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,transparent)}.dcs_btn{font:inherit;font-size:12px;font-weight:580;padding:6px 14px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);cursor:pointer;transition:background .2s var(--ease)}.dcs_btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}.dcs_btn:disabled{opacity:.45;cursor:default}.dcs_btn.primary{background:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-1)}.dcs_btn.ghost{background:transparent;border-color:transparent;color:var(--dsw-alias-label-secondary)}.dcs_btn.ghost:hover:not(:disabled){background:var(--dsw-alias-bg-layer-1);border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary)}.dcs_note{margin:0;font-size:11.5px;color:var(--dsw-alias-label-secondary)}.dcs_actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.dcs_err{color:var(--dsw-alias-state-error-primary)}.dcs_notice{margin:0;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 32%,transparent);border-radius:9px;padding:7px 10px}.dcs_dup{display:inline-block;margin-left:6px;padding:1px 6px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,transparent);font-size:10.5px;color:var(--dsw-alias-state-warn-primary)}.dcs_notice.warn{color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 32%,transparent)}.dcs_notice.info{color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l1)}.dcs_notice_time{margin-left:4px;font-size:10.5px;opacity:.62;white-space:nowrap}`

    // 会话面板的样式单独一段，避免去改上面那行超长的 CSS 常量。
    const CSS_EXTRA = [
      '.dcs_sess{margin-top:10px;padding-top:10px;border-top:1px dashed var(--dsw-alias-border-l1);display:flex;flex-direction:column;gap:6px}',
      '.dcs_sesshead{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.dcs_sesstitle{font-size:12.5px;font-weight:660}',
      '.dcs_sessacts{margin-left:auto;display:flex;gap:8px}',
      '.dcs_sessrow{display:flex;align-items:center;gap:10px;font-size:12px;flex-wrap:wrap}',
      '.dcs_sessmodel{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;padding:1px 6px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1)}',
      // v0.9.8：更新横幅 / 冷却状态 / 排障日志
      '.dcs_upd{border-color:var(--dsw-alias-state-warn-primary)}',
      '.dcs_updtitle{font-size:12.5px;font-weight:700;color:var(--dsw-alias-state-warn-primary);margin:0}',
      '.dcs_link{color:var(--dsw-alias-accent-primary,#7aa2ff);text-decoration:none}',
      '.dcs_link:hover{text-decoration:underline}',
      '.dcs_cool{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;white-space:pre-wrap;word-break:break-all}',
      '.dcs_cool.hot{color:var(--dsw-alias-state-error-primary)}',
      '.dcs_cmd{margin:0;white-space:pre-wrap;word-break:break-all;font-size:11px;line-height:1.6;padding:8px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1)}',
      // 登录二维码面板（手机端微信登录闭环）
      '.dcs_qr{align-items:center;text-align:center;gap:10px}',
      '.dcs_qrnote{margin:0;font-size:13px;font-weight:680;color:var(--dsw-alias-label-primary)}',
      '.dcs_qrsteps{margin:0;padding-left:20px;text-align:left;display:flex;flex-direction:column;gap:4px;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);align-self:stretch}',
      '.dcs_qrsteps li{padding-left:2px}',
      '.dcs_warn{color:var(--dsw-alias-state-warn-primary)}',
      '.dcs_qractions{display:flex;gap:6px;flex-wrap:wrap;justify-content:center}',
      '.dcs_qrimg{padding:8px;border-radius:10px;background:#fff;display:inline-flex;line-height:0}',
      '.dcs_qrimg svg{width:220px;height:220px;display:block}',
      '.dcs_qrlink{margin:0;font-size:10px;word-break:break-all;color:var(--dsw-alias-label-tertiary);max-width:100%}',
      // 智谱清言网页版登录态粘贴表单
      '.dcs_token{display:flex;flex-direction:column;gap:8px;padding:10px 11px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}',
      '.dcs_tokentitle{margin:0;font-size:12.5px;font-weight:680}',
      '.dcs_tokensteps{margin:0;padding-left:18px;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.dcs_tokeninput{width:100%;padding:7px 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px}',
      '.dcs_tokenacts{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}',
      '.dcs_tokenerr{margin:0;font-size:11.5px;color:var(--dsw-alias-state-error-primary)}',
      // 手机端适配：窄屏下按钮通栏、账号行换行、输入框与点击目标加大。
      '@media (max-width:640px){'
        + '.dcs_root{gap:12px;padding:0 2px}'
        + '.dcs_titles h2{font-size:19px}'
        + '.dcs_sub{font-size:12px}'
        + '.dcs_pills{margin-left:0}'
        + '.dcs_sechead{gap:6px}.dcs_sec_hint{margin-left:0;flex-basis:100%}'
        + '.dcs_panel{padding:10px 11px;border-radius:11px}'
        + '.dcs_chanacts{justify-content:stretch}.dcs_chanacts .dcs_btn{width:100%;padding:9px 12px}'
        + '.dcs_row{gap:8px}'
        + '.dcs_who{min-width:0;flex:1 1 100%}'
        + '.dcs_msg{min-width:0;flex:1 1 100%}'
        + '.dcs_rowacts{margin-left:0;width:100%;justify-content:flex-end;flex-wrap:wrap}'
        + '.dcs_btn{min-height:36px;padding:8px 12px}'
        + '.dcs_list{flex-wrap:wrap}'
        + '.dcs_tokenacts{justify-content:stretch}.dcs_tokenacts .dcs_btn{flex:1 1 auto}'
        + '.dcs_tokeninput{font-size:12.5px;padding:9px 10px}'
        + '.dcs_qrimg svg{width:min(220px,72vw);height:min(220px,72vw)}'
        + '.dcs_actions .dcs_btn{flex:1 1 auto}'
        + '}',
    ].join('')

    /** 手机 DSH Go 的一键更新命令，与 README 的「在手机上一键安装」保持一致。 */
    const PHONE_UPDATE_CMD = [
      'cd /root 2>/dev/null || cd "$HOME"',
      'curl -fsSL -o dsh-codearts.zip https://codeload.github.com/297657/dsh-codearts/zip/refs/heads/main \\\n'
        + '  && python3 -c "import zipfile;zipfile.ZipFile(\'dsh-codearts.zip\').extractall(\'.\')" \\\n'
        + '  && cd dsh-codearts-main \\\n'
        + '  && node tools/install-phone.mjs',
      '（没有 python3 时改用 unzip -o dsh-codearts.zip；跑完在 设置 › 本机引擎 › 重启引擎）',
    ].join('\n')

    const STATE = {
      'checked-in': { label: '已签到', tone: 'ok' },
      claimable: { label: '待签到', tone: 'warn' },
      inactive: { label: '无活动', tone: 'idle' },
      error: { label: '异常', tone: 'err' },
    }

    function Dot({ tone }) {
      return h('span', { className: `dcs_dot ${tone}` })
    }

    function Badge({ state }) {
      const meta = STATE[state] ?? { label: state === undefined ? '未知' : String(state), tone: 'err' }
      return h('span', { className: 'dcs_pill' }, h(Dot, { tone: meta.tone }), meta.label)
    }

    function Section({ title, hint, children }) {
      return h('section', { className: 'dcs_sec' },
        h('div', { className: 'dcs_sechead' },
          h('span', { className: 'dcs_sec_title' }, title),
          hint === undefined ? null : h('span', { className: 'dcs_sec_hint' }, hint)),
        children)
    }

    /** 账号行的次要信息：连续天数、本次领取、累计领取。 */
    /**
     * WorkBuddy 渠道分组文案（v0.9.17）。
     *
     * 国内版与国际版现在是各自独立的渠道，模型选择器里显示的就是这些渠道名。
     * 面板必须用同一份名字，否则「面板说国内版、选择器里仍分不出来」还是同一个坑。
     * `picker === false` 的是兼容别名（老会话的 `wbai/xxx`），不参与展示。
     */
    function wbGroupsText(wb) {
      const groups = (wb?.groups ?? []).filter(row => row.picker !== false)
      if (groups.length === 0) return ''
      return groups.map(row => `「${row.label}」${row.models} 个模型`).join('、')
    }

    function detailOf(row) {
      const parts = []
      if (typeof row.streakDays === 'number' && row.streakDays > 0) parts.push(`连续 ${row.streakDays} 天`)
      if (typeof row.amount === 'number') parts.push(`本次 +${row.amount}`)
      if (typeof row.credit === 'number' && row.credit > 0) parts.push(`+${row.credit} 分`)
      if (typeof row.totalCredits === 'number') parts.push(`累计 ${thousands(row.totalCredits)}`)
      return parts.join(' · ')
    }

    /**
     * 金额一律给到具体数字（`8,018.34`），不做 `8.0K` 这种缩写。
     *
     * 缩写省不了多少宽度，却让人没法核对——用户明确要求「所有的都显示具体数据」。
     */
    function thousands(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      return value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
    }

    /**
     * 相对时间：`刚刚 / 3 分钟前 / 2 小时前`。
     *
     * 后台提示（添加失败、重复拦截）存活 10 分钟，没有时间戳时，用户刷新一次
     * 就会把几分钟前的红字当成「刚刚又失败了」——这是它误导人的根源。
     */
    function agoText(at) {
      if (typeof at !== 'number' || !Number.isFinite(at)) return ''
      const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
      if (seconds < 45) return '刚刚'
      if (seconds < 90) return '1 分钟前'
      if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`
      return `${Math.round(seconds / 3600)} 小时前`
    }

    /** 余额行：剩余 / 总 / 已用 / 即将过期。重复账号不显示（同一份额度）。 */
    function creditLine(row) {
      const credit = row.credit
      if (row.duplicateOf !== undefined) return ''
      if (credit === undefined || credit === null) return ''
      const parts = []
      if (typeof credit.total === 'number') parts.push(`剩余积分 ${thousands(credit.total)}`)
      if (typeof credit.amount === 'number') parts.push(`总 ${thousands(credit.amount)}`)
      if (typeof credit.used === 'number') parts.push(`已用 ${thousands(credit.used)}`)
      if (typeof credit.expiring === 'number' && credit.expiring > 0) parts.push(`即将过期 ${thousands(credit.expiring)}`)
      return parts.join(' · ')
    }

    /**
     * 积分包明细：按包名聚合后取「剩余/总额」最大的三类。
     *
     * 必须聚合：腾讯系实际会给 10~20 个包，但包名只有两三种
     * （实测两个账号分别是 12 个包 / 2 个包名、14 个包 / 3 个包名）。
     * 逐个列出来是一堵墙，按名字加起来才是用户想看的那几个数。
     */
    function packageLine(row) {
      if (row.duplicateOf !== undefined) return ''
      const packages = row.credit?.packages
      if (!Array.isArray(packages) || packages.length < 2) return ''

      // CodeArts 的 `metrics` 里除了各积分包还有一个「总积分包」汇总行：
      // 和明细一起列会重复计算（看上去像 16,000，实际只有 8,018）。
      const detail = packages.filter(pkg => !/^总/.test(pkg.name ?? ''))
      const source = detail.length > 1 ? detail : packages

      const groups = new Map()
      for (const pkg of source) {
        const name = pkg.name || '积分包'
        const entry = groups.get(name) ?? { name, remaining: 0, total: 0, count: 0 }
        if (typeof pkg.remaining === 'number') entry.remaining += pkg.remaining
        if (typeof pkg.total === 'number') entry.total += pkg.total
        entry.count += 1
        groups.set(name, entry)
      }

      const round = value => Math.round(value * 100) / 100
      const shown = [...groups.values()]
        .sort((a, b) => b.remaining - a.remaining)
        .slice(0, 3)
        .map(entry => `${entry.name} ${thousands(round(entry.remaining))}/${thousands(round(entry.total))}`)
        .join(' · ')

      return groups.size > 3
        ? `${shown} · 等 ${groups.size} 类（共 ${source.length} 个包）`
        : shown
    }

    const PHASE_LABEL = {
      connecting: '连接中',
      'waiting-response': '等待响应',
      streaming: '输出中',
      aborting: '已终止',
      done: '收尾',
    }

    const QUEUE_LABEL = {
      waiting: '排队中',
      working: '空闲（可接新请求）',
      queue_full: '队列已满',
      error: '异常',
    }

    /**
     * 「会话」面板。
     *
     * 服务端没有列出/关闭会话的接口，所以这里呈现的是**本插件自己发起的流**：
     * 每一路都能看到模型、阶段、已跑多久，并且可以就地终止——终止即断流，
     * 服务端的并发名额随之释放。这正是「无法关闭会话」那个问题的可用解。
     */
    function SessionsBlock({ sessions, queue, onAbort, onProbe, busy }) {
      if (sessions === null) return null
      const limit = sessions.limit ?? 3
      const rows = sessions.inflight ?? []
      const accounts = sessions.accounts ?? []
      const queued = accounts.reduce((sum, row) => sum + (row.queued ?? 0), 0)
      const cooling = accounts
        .filter(row => row.cooldown !== undefined && row.cooldown !== null)
        .map(row => `${row.nickname || row.accountId} ${Math.ceil((row.cooldown.remainingMs ?? 0) / 1000)}s`)

      return h('div', { className: 'dcs_sess' },
        h('div', { className: 'dcs_sesshead' },
          h('span', { className: 'dcs_sesstitle' }, `会话 ${rows.length} / ${limit * Math.max(1, accounts.length || 1)}`),
          h('span', { className: 'dcs_dim' }, `每账号上限 ${limit}` + (queued > 0 ? ` · 本机排队 ${queued}` : '')),
          h('div', { className: 'dcs_sessacts' },
            h('button', {
              type: 'button', className: 'dcs_btn ghost', disabled: busy,
              onClick: onProbe, title: '向服务端查一次该模型的排队状态（只读）',
            }, '检查排队'),
            h('button', {
              type: 'button', className: 'dcs_btn ghost danger',
              disabled: busy || rows.length === 0,
              onClick: onAbort,
            }, '终止全部'))),
        rows.length === 0
          ? h('p', { className: 'dcs_note dcs_dim' }, '当前没有进行中的请求。')
          : rows.map(row => h('div', { className: 'dcs_sessrow', key: row.id },
            h('span', { className: 'dcs_sessmodel' }, row.model),
            h('span', { className: 'dcs_dim' },
              `${PHASE_LABEL[row.phase] ?? row.phase} · ${(row.elapsedMs / 1000).toFixed(0)}s · ${row.nickname || row.accountId}`))),
        cooling.length > 0
          ? h('p', { className: 'dcs_note dcs_dim' }, `冷却中：${cooling.join('，')}（并发占满后自动换账号）`)
          : null,
        queue === undefined || queue === null
          ? null
          : h('p', { className: 'dcs_note dcs_dim' },
            queue.available === false
              ? `服务端排队：查不到（${queue.message ?? '未知原因'}）`
              : `服务端排队：${QUEUE_LABEL[queue.status] ?? queue.status}`
                + ` · 队列 ${queue.queueLength ?? 0} · ${queue.model}`))
    }

    function ChannelCard({ channel, onAct, onAdd, onBrowserLogin, onManualToken, onWechatQr, onCloseWechatQr, wechatQr, acting, adding, sessions, queue, onAbortSessions, onProbeQueue, tokenForm, tokenValue, tokenError, savingToken, onTokenChange, onSaveToken, onCloseToken }) {
      const total = channel.accounts.length
      // 同一华为云账号被登录两次时，它的额度只能算一次：否则标题行的「剩余」
      // 会显示成两倍（用户看到的就是「积分不准确」）。
      const creditTotal = channel.accounts.reduce(
        (sum, row) => sum + (row.duplicateOf === undefined && typeof row.credit?.total === 'number'
          ? row.credit.total
          : 0), 0)
      const hint = `${channel.org} · ${total} 个账号 · 已签 ${channel.checkedInCount}`
        + (channel.claimableCount > 0 ? ` · 待签 ${channel.claimableCount}` : '')
        + (channel.errorCount > 0 ? ` · 异常 ${channel.errorCount}` : '')
        // 与 ofm 的账号卡一样，把「剩余积分」放在标题行，一眼能看到额度快没了。
        + (creditTotal > 0 ? ` · 剩余 ${thousands(creditTotal)}` : '')
      // 三家都支持在页面内登录：腾讯系走 auth/state 轮询，CodeArts 走
      // 本地回调 OAuth（PKCE + DPoP）。CodeArts 的临时凭据会被自动续期，
      // 所以这里不再需要「请先创建 AK/SK」那种手工步骤。
      const addHint = channel.id === 'codearts'
        ? '用华为云账号在浏览器授权登录；临时凭据由本插件自动续期。'
        : channel.id === 'glm-web'
          ? '点「登录」优先静默读取本机已登录的清言客户端（App 不用运行），直接显示账号并可用模型；该设备没有客户端登录态时才打开清言登录窗口；也可用「手动粘贴登录态」。登录态只保存在本机。'
          : '用浏览器授权登录，完成后账号会自动出现在列表里。'

      return h(Section, { title: channel.name, hint },
        h('div', { className: 'dcs_panel' },
          h('div', { className: 'dcs_chanacts' },
            channel.id === 'glm-web'
              ? h('button', {
                type: 'button', className: 'dcs_btn ghost',
                disabled: adding !== '' || savingToken,
                onClick: () => onBrowserLogin(channel),
              }, '用浏览器登录')
              : null,
            channel.id === 'glm-web'
              ? h('button', {
                type: 'button', className: 'dcs_btn ghost',
                disabled: adding !== '' || savingToken,
                onClick: () => onManualToken(channel),
              }, '手动粘贴登录态')
              : null,
            // 微信扫码登录：引擎直连生成二维码 + 轮询换 token，手机端与 PC 通用。
            channel.id === 'glm-web'
              ? h('button', {
                type: 'button', className: 'dcs_btn ghost',
                disabled: adding !== '' || savingToken || wechatQr !== null,
                onClick: () => onWechatQr(channel),
              }, wechatQr !== null ? '扫码中…' : '微信扫码登录')
              : null,
            h('button', {
              type: 'button', className: 'dcs_btn ghost',
              disabled: adding !== '',
              onClick: () => onAdd(channel),
            }, adding === channel.id
              ? '正在登录…'
              : channel.id === 'glm-web' ? (total > 0 ? '重新登录' : '登录') : '添加账号')),
          tokenForm && channel.id === 'glm-web'
            ? h('div', { className: 'dcs_token' },
              h('p', { className: 'dcs_tokentitle' }, '手动粘贴智谱清言网页版登录态'),
              h('ol', { className: 'dcs_tokensteps' },
                h('li', null, '电脑端：在浏览器登录 chatglm.cn，开发者工具 → Application → Cookies（或 Local Storage），复制 chatglm_refresh_token 的值；手机端无法自动回传，建议改在电脑端 DSH 操作或在支持开发者工具的浏览器取该值。'),
                h('li', null, '粘贴到下方并保存；登录态只写入本机 ~/.dsh/storages/glm-web/token.txt（权限 0600），不会上传。')),
              h('input', {
                type: 'password',
                className: 'dcs_tokeninput',
                placeholder: '粘贴 chatglm_refresh_token',
                value: tokenValue,
                autoComplete: 'off',
                spellCheck: false,
                onChange: event => onTokenChange(event.target.value),
              }),
              tokenError ? h('p', { className: 'dcs_tokenerr' }, tokenError) : null,
              h('div', { className: 'dcs_tokenacts' },
                h('button', {
                  type: 'button', className: 'dcs_btn ghost',
                  disabled: savingToken,
                  onClick: onCloseToken,
                }, '取消'),
                h('button', {
                  type: 'button', className: 'dcs_btn primary',
                  disabled: savingToken || tokenValue.trim() === '',
                  onClick: onSaveToken,
                }, savingToken ? '保存中…' : '保存登录态')))
            : null,
          // 微信扫码登录面板：二维码内嵌（data URL），手机端长按识别即可完成登录。
          wechatQr !== null && channel.id === 'glm-web'
            ? h('div', { className: 'dcs_token dcs_wechatqr' },
              h('p', { className: 'dcs_tokentitle' }, '微信扫码登录智谱清言'),
              typeof wechatQr.qrDataUrl === 'string'
                ? h('div', { className: 'dcs_qrimg' },
                  h('img', {
                    src: wechatQr.qrDataUrl,
                    alt: '微信登录二维码',
                    style: { width: '180px', height: '180px', display: 'block' },
                  }))
                : h('p', { className: 'dcs_dim' }, wechatQr.message ?? '正在生成二维码…'),
              h('p', { className: 'dcs_dim' },
                wechatQr.status === 'scanned' ? '已扫码：请在手机上确认登录'
                  : wechatQr.status === 'booting' ? '正在生成二维码…'
                    : wechatQr.status === 'waiting' ? '等待扫码：微信扫一扫，或在手机上长按识别'
                      : wechatQr.message ?? ''),
              h('div', { className: 'dcs_tokenacts' },
                h('button', {
                  type: 'button', className: 'dcs_btn ghost',
                  disabled: false,
                  onClick: onCloseWechatQr,
                }, '取消')))
            : null,
          // 后台登录的成败只在这里说：否则「点了一次没反应」会让人反复点。
          // 每条都带时间：不带时间的话，十分钟前的失败看起来就像刚刚发生的。
          (channel.notices ?? []).map((notice, index) => h('p', {
            className: `dcs_notice ${notice.level === 'warn' ? 'warn' : notice.level === 'info' ? 'info' : ''}`.trim(),
            key: `${notice.at}-${index}`,
          }, notice.message,
          h('span', { className: 'dcs_notice_time' }, ` · ${agoText(notice.at)}`))),
          // CodeArts 的免费额度同时是一个模型渠道：登录后模型会出现在选择器里。
          // 这条提示把两件事连起来，省得用户以为签到和模型是两套东西。
          channel.id === 'codearts' && total > 0
            ? h('p', { className: 'dcs_note' },
              '这个账号的免费额度已接入模型选择器（provider devcloud）：'
              + '直接选 GLM-5.2 / deepseek-v4 等即可，额度按 UTC+8 自然日重置。')
            : channel.id === 'glm-web' && total > 0
              ? h('p', { className: 'dcs_note' },
                '这些账号已接入模型选择器（provider glm-web）：打开模型列表可选三类——GLM-5.3 / Flash（免费网页聊天，文本信封模拟工具，操作本机文件）、清言 · Agent（云端沙箱自主执行，约 2 积分/轮）、清言 · 任务（轻量任务模式，消耗积分）。多账号按「首选优先」轮转；每日登录积分随自动签到领取。')
              : null,
          total === 0
            ? h('p', { className: 'dcs_note' }, `还没有账号。点右上角「添加账号」——${addHint}`)
            : channel.accounts.map(row => {
              const detail = detailOf(row)
              const busy = acting.startsWith(`${row.id}:`)
              return h('div', { className: 'dcs_row', key: row.id },
                h('div', { className: 'dcs_who' },
                  h('b', null,
                    row.nickname || '未命名账号',
                    // 站点徽章：同一个账号体系在国内端 / 国际端是两个站点，
                    // 模型与额度互不相通。停用国际端后「模型整组消失」的原因
                    // 就在这里，所以必须显示在账号本身上。
                    typeof row.site === 'string' && row.site !== ''
                      ? h('span', { className: 'dcs_dup', title: row.siteHost || '' }, row.site)
                      : null,
                    row.duplicateOf === undefined
                      ? null
                      : h('span', { className: 'dcs_dup' }, '同一账号')),
                  channel.id === 'glm-web' && typeof row.profile?.phone === 'string' && row.profile.phone !== ''
                    ? h('span', null, `手机号 ${row.profile.phone}`)
                    : null,
                  h('span', null, row.id)),
                h(Badge, { state: row.state }),
                h('div', { className: 'dcs_msg' },
                  row.message ?? '',
                  row.enabled === false ? h('span', { className: 'dcs_off' }, '已停用') : null,
                  row.preferred === true ? h('span', { className: 'dcs_dup' }, '首选') : null,
                  detail ? h('div', { className: 'dcs_dim' }, detail) : null,
                  creditLine(row) === '' ? null : h('div', { className: 'dcs_dim' }, creditLine(row)),
                  packageLine(row) === '' ? null : h('div', { className: 'dcs_dim' }, `积分包：${packageLine(row)}`),
                  // 同一份额度被登录了两次：说清「额度只算一次」，并给出怎么改。
                  row.duplicateOf === undefined
                    ? null
                    : h('div', { className: 'dcs_dim' },
                      `与 ${row.duplicateName ?? row.duplicateOf} 是同一个华为云账号，共用同一份额度（只算一次）；`
                      + '留一个即可，多余的可以点「退出」删掉。'),
                  typeof row.warning === 'string' && row.warning !== ''
                    ? h('div', { className: 'dcs_dim' }, row.warning)
                    : null),
                h('div', { className: 'dcs_rowacts' },
                  // 三家渠道都是真实账号池条目（v0.9.21 起清言也是），操作完全同构：
                  // 设为首选 / 启停 / 退出。退出会连凭据一起清掉，需重新登录恢复。
                  row.preferred !== true
                    ? h('button', {
                      type: 'button', className: 'dcs_btn ghost',
                      disabled: busy || row.enabled === false,
                      onClick: () => onAct('prefer', channel, row),
                    }, '设为首选')
                    : null,
                  h('button', {
                    type: 'button', className: 'dcs_btn ghost',
                    disabled: busy,
                    onClick: () => onAct('toggle', channel, row),
                  }, row.enabled === false ? '启用' : '停用'),
                  h('button', {
                    type: 'button', className: 'dcs_btn ghost danger',
                    disabled: busy,
                    onClick: () => onAct('remove', channel, row),
                  }, busy ? '…' : '退出')))
            }),
          // 会话面板只对 CodeArts 有意义：并发上限只对模型调用生效。
          channel.id === 'codearts'
            ? h(SessionsBlock, {
              sessions,
              queue,
              onAbort: () => onAbortSessions(),
              onProbe: () => onProbeQueue(),
              busy: acting === 'sessions',
            })
            : null))
    }

    function SettingsPage() {
      const [state, setState] = useState(null)
      const [busy, setBusy] = useState(false)
      const [claiming, setClaiming] = useState(false)
      const [result, setResult] = useState(null)
      const [error, setError] = useState(null)
      const [acting, setActing] = useState('')
      const [adding, setAdding] = useState('')
      const [notice, setNotice] = useState('')
      // 登录二维码：手机端用微信「扫一扫 → 相册」识别后，微信内置浏览器会
      // 走公众号网页授权（而不是跳小程序），授权完成后插件自动收 token。
      const [qr, setQr] = useState(null)      // 每添加一次自增一次：用来触发「等授权完成后自动刷新」的 effect。
      // 不能只依赖 notice 字符串——同一句文案不会让 React 重渲染。
      const [addSeq, setAddSeq] = useState(0)
      // 会话面板：本机在途流（服务端没有查询接口，只能管好自己发起的）。
      const [sessions, setSessions] = useState(null)
      const [queue, setQueue] = useState(null)
      // WorkBuddy 模型渠道：桌面端是否在跑、wbipc 能读到几个模型。
      const [wb, setWb] = useState(null)
      // 账号池自愈：池为空时给出一键恢复入口，而不是让人对着空列表猜。
      const [repairing, setRepairing] = useState('')
      const [repairMsg, setRepairMsg] = useState('')
      // v0.9.8：更新提示 / 冷却可视化 / 被拒日志排障（都只读，失败静默）
      const [update, setUpdate] = useState(null)
      const [checkingUpdate, setCheckingUpdate] = useState(false)
      const [showPhoneCmd, setShowPhoneCmd] = useState(false)
      // v0.9.20：一键更新（与 dsh-boot-suite 同款）——下载、校验、覆盖、提示重启。
      const [updating, setUpdating] = useState(false)
      const [updateMsg, setUpdateMsg] = useState('')
      const [rejection, setRejection] = useState(null)
      const [analysis, setAnalysis] = useState(null)
      const [analyzing, setAnalyzing] = useState(false)
      // 智谱清言网页版登录态粘贴表单（不走浏览器 OAuth）
      const [tokenForm, setTokenForm] = useState(false)
      const [tokenValue, setTokenValue] = useState('')
      const [tokenError, setTokenError] = useState('')
      const [savingToken, setSavingToken] = useState(false)
      // 清言专用登录浏览器已打开时，这里显示其窗口实时截图（手机访问电脑端 DSH 时扫码用）。
      const [glmQr, setGlmQr] = useState(null)
      const glmQrOpen = glmQr !== null
      useEffect(() => {
        if (!glmQrOpen) return undefined
        const timer = setInterval(() => {
          setGlmQr(q => (q === null ? q : { tick: q.tick + 1 }))
        }, 2000)
        return () => clearInterval(timer)
      }, [glmQrOpen])
      // 微信扫码登录（v0.9.21+）：二维码由引擎直连微信开放平台生成并内嵌，
      // 手机端长按识别即可，全程不需要系统浏览器、不需要手动粘贴 token。
      const [wechatQr, setWechatQr] = useState(null) // { sessionId, qrDataUrl?, status, message }
      const wechatQrSessionId = typeof wechatQr?.sessionId === 'string' ? wechatQr.sessionId : null
      useEffect(() => {
        if (wechatQrSessionId === null) return undefined
        const sessionId = wechatQrSessionId
        let stopped = false
        ;(async () => {
          // 服务端每次是 ~25 秒的长轮询；循环串行发，绝不能并发叠请求。
          while (!stopped) {
            try {
              const res = await api(`/glm-web/wechat-qr/status?sessionId=${encodeURIComponent(sessionId)}`, { timeout: 60_000 })
              if (stopped) return
              if (res?.status === 'success') {
                setWechatQr(null)
                setNotice(`微信扫码登录成功：${res.nickname ?? '清言账号'}（${res.created === true ? '新增' : '更新'}账号池条目），模型选择器与每日签到现在可用了。`)
                await load(true)
                return
              }
              if (res?.status === 'expired' || res?.status === 'cancelled') {
                setWechatQr(q => (q !== null && q.sessionId === sessionId
                  ? { ...q, sessionId: null, status: res.status, message: res.message ?? '二维码已失效，请重新点「微信扫码登录」' }
                  : q))
                return
              }
              setWechatQr(q => (q !== null && q.sessionId === sessionId
                ? { ...q, status: res?.status ?? 'waiting', message: res?.message ?? '' }
                : q))
            } catch { /* 网络抖动：停一拍再试 */ }
            await new Promise(resolve => setTimeout(resolve, 800))
          }
        })()
        return () => { stopped = true }
      }, [wechatQrSessionId])

      /**
       * 读状态。
       *
       * 默认走服务端缓存（90 秒），进页面是瞬时的；`force` 用于「刷新」按钮——
       * 用户点刷新就是要看最新的，不能还给他缓存。
       */
      const load = useCallback(async force => {
        setBusy(true)
        setError(null)
        try {
          // `?refresh=1` 由服务端同时清掉旧提示（事件不该跟着刷新复活），
          // 这里不需要额外的清理请求。
          setState(await api(force === true ? '/status?refresh=1' : '/status'))
        } catch (e) {
          setError(String(e?.message ?? e))
        } finally {
          setBusy(false)
        }
      }, [])

      useEffect(() => { void load(false) }, [load])

      /** 查一次 WorkBuddy 模型渠道状态。失败只让面板停留在「未知」，不弹错。 */
      const loadWorkBuddy = useCallback(async () => {
        try { setWb(await api('/workbuddy')) } catch { setWb(null) }
      }, [])

      useEffect(() => { void loadWorkBuddy() }, [loadWorkBuddy])

      /**
       * 一键自愈：'heal' 用审计快照补账号条目，'backup' 从本机备份恢复凭据引用。
       * 两者都会在宿主侧重注册渠道，所以成功后刷新一次状态就能看到模型。
       */
      const repairPool = useCallback(async action => {
        setRepairing(action)
        setRepairMsg('')
        try {
          const res = await api('/workbuddy/repair', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action }),
            timeout: 30_000,
          })
          const accounts = res?.result?.accounts?.restored ?? res?.result?.restored ?? []
          const creds = res?.result?.credentials?.restored ?? []
          const failed = res?.result?.credentials?.failed ?? res?.result?.failed ?? []
          const parts = []
          if (accounts.length > 0) parts.push(`账号条目 ${accounts.length} 条`)
          if (creds.length > 0) parts.push(`凭据引用 ${creds.length} 条`)
          if (res?.registered === true) parts.push('渠道已重新注册')
          setRepairMsg(parts.length > 0
            ? `已恢复 ${parts.join('、')}。回模型选择器看看 WorkBuddy 的模型是否出现。`
            : `没能自动恢复：${failed[0]?.error ?? res?.diagnosis?.guidance ?? '请重新登录一次（不需要桌面端）。'}`)
          await loadWorkBuddy()
          await load(true)
        } catch (error) {
          setRepairMsg(`修复失败：${String(error?.message ?? error)}`)
        } finally {
          setRepairing('')
        }
      }, [load, loadWorkBuddy])

      /** 进设置页自动查一次更新（宿主侧缓存 10 分钟）；失败静默，不影响签到。 */
      const loadUpdate = useCallback(async force => {
        setCheckingUpdate(true)
        try {
          setUpdate(await api(force === true ? '/update-check?refresh=1' : '/update-check', { timeout: 15_000 }))
        } catch {
          setUpdate(null)
        } finally {
          setCheckingUpdate(false)
        }
      }, [])

      useEffect(() => { void loadUpdate(false) }, [loadUpdate])

      /**
       * 一键更新（v0.9.20）：下载 → 校验 → 覆盖源码目录 → 提示重启引擎。
       *
       * 本插件是 link: 目录安装，覆盖源码就等于更新完成，不需要外部更新器；
       * 但运行中的引擎已经把旧模块加载进内存，所以必须重启才生效。
       */
      const runUpdate = useCallback(async () => {
        if (updating || !update?.latest) return
        setUpdating(true)
        setUpdateMsg(`正在下载 v${update.latest}…（镜像优先，失败自动换源）`)
        try {
          const downloaded = await api('/update-download', { method: 'POST', timeout: 180_000 })
          if (downloaded?.ok !== true) throw new Error(downloaded?.error || '下载失败')
          setUpdateMsg(`已下载 v${downloaded.version}（${Math.round((downloaded.size ?? 0) / 1024)} KB），正在安装…`)
          const applied = await api('/update-apply', { method: 'POST', timeout: 120_000 })
          if (applied?.ok !== true) throw new Error(applied?.error || '安装失败')
          setUpdateMsg(`已更新到 v${applied.version}。请到 设置 › 本机引擎 › 重启引擎，新版本才会生效。`)
          setUpdate(current => (current ? { ...current, hasUpdate: false, latest: applied.version } : current))
        } catch (error) {
          setUpdateMsg(`更新失败：${String(error?.message ?? error)}。可以点「打开下载页」手动下载，再用「选择安装包」。`)
        } finally {
          setUpdating(false)
        }
      }, [update, updating])

      /** 浏览器手动下好 zip 后从本地选：完全不依赖宿主联网。 */
      const pickLocalPackage = useCallback(async () => {
        if (updating || !update?.latest) return
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = '.zip'
        input.onchange = async () => {
          const file = input.files?.[0]
          if (!file) return
          setUpdating(true)
          setUpdateMsg('正在读取本地安装包…')
          try {
            const buffer = await file.arrayBuffer()
            const uploaded = await api(`/update-upload?version=${encodeURIComponent(update.latest)}`, {
              method: 'POST',
              headers: { 'content-type': 'application/octet-stream' },
              body: buffer,
              timeout: 120_000,
            })
            if (uploaded?.ok !== true) throw new Error(uploaded?.error || '安装包无效')
            setUpdateMsg(`已载入 v${uploaded.version}，正在安装…`)
            const applied = await api('/update-apply', { method: 'POST', timeout: 120_000 })
            if (applied?.ok !== true) throw new Error(applied?.error || '安装失败')
            setUpdateMsg(`已更新到 v${applied.version}。请到 设置 › 本机引擎 › 重启引擎，新版本才会生效。`)
            setUpdate(current => (current ? { ...current, hasUpdate: false, latest: applied.version } : current))
          } catch (error) {
            setUpdateMsg(`本地安装失败：${String(error?.message ?? error)}`)
          } finally {
            setUpdating(false)
          }
        }
        input.click()
      }, [update, updating])

      /** 被拒日志只是排障材料：读状态与离线分析都不发上游请求。 */
      const loadRejection = useCallback(async () => {
        try { setRejection(await api('/rejection')) } catch { setRejection(null) }
      }, [])

      useEffect(() => { void loadRejection() }, [loadRejection])

      const analyzeRejections = useCallback(async () => {
        setAnalyzing(true)
        try {
          setAnalysis(await api('/rejection/analyze', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          }))
        } catch {
          setAnalysis({ ok: false })
        } finally {
          setAnalyzing(false)
        }
      }, [])

      /** 拉一次本机在途会话。失败只让面板停在旧值，不弹错——它只是观测面。 */
      const loadSessions = useCallback(async () => {
        try { setSessions(await api('/sessions')) } catch { /* 观测面掉线不影响签到 */ }
      }, [])

      useEffect(() => { void loadSessions() }, [loadSessions])

      // 8 秒一轮：够看到「在跑 / 结束」，又不至于把日志刷满。纯本地请求，不打上游。
      useEffect(() => {
        const timer = setInterval(() => { void loadSessions() }, 8000)
        return () => clearInterval(timer)
      }, [loadSessions])

      /** 终止本机所有在途流：断流即释放服务端的并发名额。 */
      const abortSessions = useCallback(async () => {
        setActing('sessions')
        setError(null)
        try {
          const res = await api('/sessions/abort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
            timeout: 15_000,
          })
          if (res?.state) setSessions(res.state)
          else await loadSessions()
          setNotice(res?.aborted > 0 ? `已终止 ${res.aborted} 个在途请求，名额会立刻释放` : '当前没有在途请求')
        } catch (e) {
          setError(String(e?.message ?? e))
        } finally {
          setActing('')
        }
      }, [loadSessions])

      /** 问一次服务端的排队状态（只读，一个签名 GET）。 */
      const probeQueue = useCallback(async () => {
        setActing('sessions')
        setError(null)
        try {
          const res = await api('/sessions?queue=1', { timeout: 20_000 })
          setSessions(res)
          setQueue(res?.queue ?? null)
        } catch (e) {
          setError(String(e?.message ?? e))
        } finally {
          setActing('')
        }
      }, [])

      // 授权完成前账号只是占位（昵称等于 id）。后台轻量重试几次，
      // 让新账号自己冒出来——CodeArts 要用户去浏览器登录，可能花上一两分钟。
      useEffect(() => {
        if (addSeq === 0) return undefined
        const timers = [4000, 10000, 20000, 35000, 60000].map(delay =>
          setTimeout(() => { void load() }, delay))
        return () => { for (const timer of timers) clearTimeout(timer) }
      }, [addSeq, load])

      const claim = useCallback(async () => {
        setClaiming(true)
        setError(null)
        setResult(null)
        try {
          const res = await api('/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
          setResult(res)
          // 刚签完必看最新：服务端已经失效缓存，这里再显式要一次刷新，避免读到你拿不到的旧快照。
          setState(await api('/status?refresh=1'))
        } catch (e) {
          setError(String(e?.message ?? e))
        } finally {
          setClaiming(false)
        }
      }, [])

      const act = useCallback(async (kind, channel, row) => {
        const name = row.nickname || row.id
        if (kind === 'remove') {
          const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
            ? window.confirm(channel.id === 'glm-web'
              ? `退出清言账号「${name}」？\n\n这会删除该账号的登录凭据：它的清言模型与每日签到都会立即停用；重新登录即可恢复（清言最后一个账号退出时还会清掉旧版单账号登录态文件）。`
              : `退出账号「${name}」？\n\n这会同时删除本机保存的凭据：该账号的模型会立即不可用，且无法在签到页恢复（需要重新登录）。`)
            : false
          if (!confirmed) return
        }
        setActing(`${row.id}:${kind}`)
        setError(null)
        setNotice('')
        try {
          const res = await api(kind === 'remove'
            ? '/accounts/remove'
            : kind === 'prefer' ? '/accounts/prefer' : '/accounts/toggle', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(kind === 'remove'
              ? { channel: channel.id, accountId: row.id }
              : kind === 'prefer'
                ? { channel: channel.id, accountId: row.id }
                : { channel: channel.id, accountId: row.id, enabled: row.enabled === false }),
            timeout: 120_000,
          })
          if (res?.state) setState(res.state)
          else await load()
          // 服务端把「停用的是最后一个启用账号」这件事说清楚了，直接透出来，
          // 否则用户只会发现模型选择器里少了一整组，却不知道为什么。
          if (typeof res?.warning === 'string' && res.warning !== '') setNotice(res.warning)
          else {
            setNotice(kind === 'remove'
              ? `已退出「${name}」`
              : kind === 'prefer'
                ? `已把「${name}」设为首选`
                : `已${row.enabled === false ? '启用' : '停用'}「${name}」`)
          }
        } catch (e) {
          setError(String(e?.message ?? e))
        } finally {
          setActing('')
        }
      }, [load])

      /** 微信扫码登录：引擎直连微信开放平台生成二维码并轮询换 token，手机端与 PC 同一套。 */
      const startWechatQr = useCallback(async channel => {
        if (channel.id !== 'glm-web') return
        setWechatQr({ status: 'booting', message: '正在生成二维码…' })
        setError(null)
        setNotice('')
        try {
          const res = await api('/glm-web/wechat-qr', { method: 'POST', timeout: 30_000 })
          if (res?.ok !== true) throw new Error(res?.error ?? '生成二维码失败')
          setWechatQr({
            sessionId: res.sessionId,
            qrDataUrl: res.qrDataUrl,
            status: 'waiting',
            message: '请用微信扫码，或在手机上长按识别二维码；确认后自动导入',
          })
        } catch (e) {
          setWechatQr(null)
          setError(String(e?.message ?? e))
        }
      }, [])

      const closeWechatQr = useCallback(() => setWechatQr(null), [])

      const add = useCallback(async (channel, options = {}) => {
        if (adding !== '') return
        setAdding(channel.id)
        setError(null)
        setNotice('')
        setGlmQr(null)
        // 清言优先走本机静默登录（不弹浏览器）；只有确实需要浏览器登录时才
        // 在拿到结果后直接 window.open，避免静默登录时先闪一个空白窗口。
        // 其它渠道仍按老流程先占空弹窗，保证授权链接仍属于用户手势。
        let popup = null
        if (channel.id !== 'glm-web') {
          try { popup = window.open('about:blank', '_blank') } catch { popup = null }
        }
        const closePopup = () => { try { if (popup !== null && !popup.closed) popup.close() } catch { /* 关不掉就算了 */ } }
        try {
          const res = await api('/accounts/add', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ channel: channel.id, ...(options.mode === undefined ? {} : { mode: options.mode }) }),
            timeout: 60_000,
          })
          // 清言：三条路径——本机客户端静默登录 / 浏览器登录自动回传 / loginUrl 交给本页打开。
          if (channel.id === 'glm-web') {
            if (res?.mode === 'token') {
              closePopup()
              setTokenForm(true)
              setTokenValue('')
              setTokenError(typeof res.message === 'string' && res.message !== '' ? res.message : '')
              return
            }
            if (res?.mode === 'imported') {
              closePopup()
              await load(true)
              const acc = res.account
              const who = acc && typeof acc.name === 'string' && acc.name !== ''
                ? `账号 ${acc.name}${typeof acc.phone === 'string' && acc.phone !== '' ? `（${acc.phone}）` : ''}`
                : ''
              setNotice(`已静默登录本机清言客户端${who === '' ? '' : `：${who}`}（${res.accountId && res.updated === true ? '更新' : '新增'}账号池条目），无需打开浏览器；模型选择器与每日签到现在可用了。要添加第二个账号，请点「用浏览器登录」换号登录。`)
              return
            }
            if (res?.mode === 'browser-url') {
              const url = typeof res.loginUrl === 'string' && res.loginUrl !== '' ? res.loginUrl : 'https://chatglm.cn'
              const mobile = res.mobile === true || isMobileClient()
              // 服务端已经用系统默认浏览器打开时不再重复开标签页；
              // 否则（手机端 / 服务端打不开）仍由本页 window.open 兜底。
              if (res?.opened !== true) {
                if (popup !== null && !popup.closed) {
                  try { popup.location.replace(url) } catch { window.open(url, '_blank', 'noopener') }
                } else {
                  window.open(url, '_blank', 'noopener')
                }
              }
              if (mobile) {
                setNotice('已在浏览器打开清言登录页。手机端系统浏览器无法把登录态自动回传给插件：若手机已装并登录清言 App，可在登录页选择 App 方式登录；仍拿不到登录态时请点「手动粘贴登录态」，或改在电脑端 DSH 完成登录。')
                setTokenForm(true)
                setTokenValue('')
                setTokenError('')
              } else {
                setNotice(`${typeof res.message === 'string' && res.message !== '' ? `${res.message}；` : ''}请在打开的页面完成手机号或微信登录；若设备已装并登录清言客户端，完全退出客户端后再点一次「登录」可静默读取账号，也可用「手动粘贴登录态」。`)
              }
              // 不阻塞「添加账号」按钮：后台静默轮询一会儿，若登录态被其它路径
              // 写入（扩展回调 / 客户端导入），设置页会自动刷新。
              void (async () => {
                for (let i = 0; i < 90; i++) {
                  await new Promise(r => setTimeout(r, 2000))
                  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') continue
                  const probe = await api('/glm-web/login/status').catch(() => null)
                  if (probe?.configured === true) {
                    await load(true)
                    setNotice('清言登录成功，登录态已自动导入；模型选择器与每日签到现在可用了。')
                    return
                  }
                }
              })()
              return
            }
            if (res?.ok !== true || res?.mode !== 'browser') throw new Error(res?.message ?? '无法打开清言登录窗口')
            closePopup()
            // 手机浏览器访问电脑端 DSH：电脑拉起专用登录窗口，手机这页实时显示截图，
            // 可直接用另一台设备扫码或在电脑上操作，不再强制手动粘贴 token。
            const mobileView = res?.mobile === true || isMobileClient()
            if (mobileView) {
              setGlmQr({ tick: 0 })
              setNotice('登录窗口已在运行 DSH 的电脑上打开，下方每 2 秒刷新登录画面：可用微信或清言 App 扫码，也可直接在电脑上输入手机号验证码；成功后自动导入。')
            } else {
              setGlmQr(null)
              setNotice('已打开清言登录窗口：请用手机号验证码或微信扫码登录，成功后会自动导入登录态（无需手动复制 token）。')
            }
            let done = false
            for (let i = 0; i < 150 && !done; i++) {
              await new Promise(r => setTimeout(r, 2000))
              const probe = await api('/glm-web/login/status').catch(() => null)
              if (probe?.configured === true) {
                done = true
                setGlmQr(null)
                await load(true)
                setNotice('清言登录成功，登录态已自动导入；模型选择器与每日签到现在可用了。')
              } else if (probe?.active !== true) {
                break
              }
            }
            if (!done) {
              setGlmQr(null)
              setNotice('登录窗口已关闭或超时未完成；需要时可点「手动粘贴登录态」，或重新点「添加账号」。')
            }
            return
          }
          const url = res?.loginUrl
          if (typeof url !== 'string' || url === '') throw new Error('服务端没有返回登录地址')
          // 二维码面板只给手机端用：桌面浏览器打开登录页本来就能正常扫微信
          // 二维码，不需要这一步；手机上系统浏览器会把「微信登录」抢成小程序
          // deeplink，才必须走「相册选二维码 → 微信内置浏览器」这条路。
          const isMobileUA = /Android|iPhone|iPad|iPod|Mobile/i.test(
            typeof navigator === 'object' ? (navigator.userAgent ?? '') : '')
          const qrActive = isMobileUA && typeof res?.loginQrSvg === 'string' && res.loginQrSvg !== ''
          if (qrActive) {
            setQr({
              channel: channel.id,
              url,
              svg: res.loginQrSvg,
              savedPath: typeof res?.loginQrPath === 'string' ? res.loginQrPath : '',
            })
          } else {
            setQr(null)
          }
          if (popup !== null && !popup.closed) {
            try { popup.location.replace(url) } catch { window.open(url, '_blank', 'noopener') }
          } else {
            window.open(url, '_blank', 'noopener')
          }
          setNotice(qrActive
            ? '已生成登录二维码（手机端专用）。按面板上的步骤用微信扫码完成授权。'
            : '已打开授权页：完成登录后账号会自动出现在列表里（授权窗口最多保留几分钟，超时请重试）。')
          setAddSeq(seq => seq + 1)
        } catch (e) {
          try { if (popup !== null && !popup.closed) popup.close() } catch { /* 关不掉就算了 */ }
          setGlmQr(null)
          setError(String(e?.message ?? e))
        } finally {
          setAdding('')
        }
      }, [adding, load])

      const manualToken = useCallback(() => {
        setTokenForm(true)
        setTokenValue('')
        setTokenError('')
        setError(null)
        setNotice('')
      }, [])

      const saveToken = useCallback(async () => {
        if (savingToken) return
        setSavingToken(true)
        setTokenError('')
        try {
          const res = await api('/glm-web/token', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: tokenValue.trim() }),
            timeout: 30_000,
          })
          if (res?.ok === false) throw new Error(res.message ?? '登录态保存失败')
          setTokenForm(false)
          setTokenValue('')
          setNotice('智谱清言登录态已保存到本机；模型选择器与每日签到现在可以用了。')
          await load(true)
        } catch (e) {
          setTokenError(String(e?.message ?? e))
        } finally {
          setSavingToken(false)
        }
      }, [savingToken, tokenValue, load])

      const channels = state?.channels ?? []
      const claimable = channels.reduce((sum, c) => sum + (c.claimableCount ?? 0), 0)
      const checkedIn = channels.reduce((sum, c) => sum + (c.checkedInCount ?? 0), 0)
      const failed = channels.reduce((sum, c) => sum + (c.errorCount ?? 0), 0)

      return h('div', { className: 'dcs_root' },
        h('div', { className: 'dcs_head' },
          h('div', { className: 'dcs_titles' },
            h('h2', null, '每日签到'),
            h('p', { className: 'dcs_sub' }, '定时把 CodeBuddy、WorkBuddy、华为云 CodeArts、智谱清言网页版的每日签到跑掉；这里可以手动补签或查看结果。')),
          h('div', { className: 'dcs_pills' },
            state?.date ? h('span', { className: 'dcs_pill' }, state.date) : null,
            // 缓存读出来的快照要标时间：否则「数字怎么没变」会变成新的疑问。
            state === null
              ? null
              : h('span', { className: 'dcs_pill' },
                state.cached === true
                  ? `缓存 · ${Math.max(1, Math.round((state.ageMs ?? 0) / 1000))} 秒前`
                  : '刚刚更新'),
            state === null
              ? null
              : h('span', { className: 'dcs_pill' }, h(Dot, { tone: claimable > 0 ? 'warn' : 'ok' }), claimable > 0 ? `${claimable} 个待签` : '全部已签'),
            failed > 0 ? h('span', { className: 'dcs_pill' }, h(Dot, { tone: 'err' }), `${failed} 个异常`) : null)),

        h('div', { className: 'dcs_actions' },
          h('button', { type: 'button', className: 'dcs_btn primary', disabled: busy || claiming, onClick: claim }, claiming ? '签到中…' : '立即签到'),
          h('button', { type: 'button', className: 'dcs_btn ghost', disabled: busy || claiming, onClick: () => { void load(true); void loadWorkBuddy(); void loadRejection() } }, busy ? '刷新中…' : '刷新'),
          h('button', { type: 'button', className: 'dcs_btn ghost', disabled: checkingUpdate, onClick: () => { void loadUpdate(true) } }, checkingUpdate ? '检查中…' : '检查更新')),

        error ? h('div', { className: 'dcs_panel' }, h('p', { className: 'dcs_note dcs_err' }, error)) : null,
        notice ? h('div', { className: 'dcs_panel' }, h('p', { className: 'dcs_note' }, notice)) : null,

        // 登录二维码面板：手机端微信登录的唯一闭环路径。
        // 微信扫一扫 → 相册 → 选这张图 → 微信内置浏览器打开授权链接 →
        // 公众号网页授权点「允许」→ 插件后台轮询拿到 token。
        qr
          ? h('div', { className: 'dcs_panel dcs_qr' },
            h('p', { className: 'dcs_qrnote' }, '用微信扫码完成登录'),
            h('div', { className: 'dcs_qrimg', dangerouslySetInnerHTML: { __html: qr.svg } }),
            h('ol', { className: 'dcs_qrsteps' },
              qr.savedPath !== ''
                ? h('li', null, '二维码已自动保存到相册（微信相册里最新一张）')
                : h('li', null, '先截图保存这张二维码（电源键 + 音量下键），每次登录都要重新截'),
              h('li', null, '打开微信，点右上角「+」→「扫一扫」'),
              h('li', null, '点右下角「相册」，选择刚保存的二维码图'),
              h('li', null, '微信会自动打开授权页，点「微信登录」再点「允许」'),
              h('li', null, '回到 DSH，账号会自动出现在列表里（约 5~20 秒）')),
            h('p', { className: 'dcs_note dcs_warn' },
              '每次登录都要重新点「添加账号」取新二维码（5 分钟内有效）。不要用手机浏览器直接打开下面的链接，那样会跳转到小程序、无法完成登录。'),
            h('div', { className: 'dcs_qractions' },
              h('button', {
                type: 'button', className: 'dcs_btn ghost',
                onClick: async () => {
                  try {
                    await navigator.clipboard.writeText(qr.url)
                    setNotice('登录链接已复制：可发到微信里点开，或在电脑浏览器打开扫码。')
                  } catch {
                    setNotice('复制失败，请手动打开页面上的链接。')
                  }
                },
              }, '复制链接'),
              h('button', { type: 'button', className: 'dcs_btn ghost', onClick: () => setQr(null) }, '收起')),
            h('p', { className: 'dcs_qrlink' },
              h('a', { className: 'dcs_link', href: qr.url, target: '_blank', rel: 'noreferrer' }, qr.url)))
          : null,

        // 清言专用登录窗口的实时画面（手机访问电脑端 DSH 时扫码用）。
        // 电脑端登录窗口本身也会打开，这里只是把同一画面同步到手机页面。
        glmQr
          ? h('div', { className: 'dcs_panel dcs_qr' },
            h('p', { className: 'dcs_qrnote' }, '扫码登录智谱清言（实时画面）'),
            h('div', { className: 'dcs_qrimg', style: { background: '#111' } },
              h('img', {
                src: `${API}/glm-web/login/qr?t=${glmQr.tick}`,
                alt: '智谱清言登录窗口画面',
                style: { width: 'min(360px, 82vw)', height: 'auto', display: 'block', borderRadius: '6px' },
              })),
            h('ol', { className: 'dcs_qrsteps' },
              h('li', null, '画面每 2 秒自动刷新；用另一台手机扫画面里的二维码，或直接在电脑上的登录窗口输入手机号验证码'),
              h('li', null, '手机已装并登录清言 App 时，也可用 App 内扫码/打开登录页完成登录'),
              h('li', null, '成功后自动导入登录态，无需手动粘贴；画面一直空白时请改用「手动粘贴登录态」')),
            h('div', { className: 'dcs_qractions' },
              h('button', { type: 'button', className: 'dcs_btn ghost', onClick: () => setGlmQr(null) }, '收起')))
          : null,

        // 更新横幅：link: 安装不会有 DSH 原生提示，这里自己问 GitHub latest release。
        // v0.9.20 起与 dsh-boot-suite 同款：一键下载、校验、覆盖，不再只给下载页。
        update?.ok === true && update.hasUpdate
          ? h('div', { className: 'dcs_panel dcs_upd' },
            h('p', { className: 'dcs_updtitle' }, `有新版本 v${update.latest}（当前 v${update.current}）`),
            h('p', { className: 'dcs_note' }, update.publishedAt ? `发布于 ${update.publishedAt}。点「立即更新」会自动下载、校验并覆盖源码，完成后重启引擎即可生效。` : '点「立即更新」会自动下载、校验并覆盖源码，完成后重启引擎即可生效。'),
            h('div', { className: 'dcs_row' },
              h('button', {
                type: 'button',
                className: 'dcs_btn',
                disabled: updating,
                onClick: () => { void runUpdate() },
              }, updating ? '更新中…' : '立即更新'),
              h('button', {
                type: 'button',
                className: 'dcs_btn ghost',
                disabled: updating,
                onClick: () => { void pickLocalPackage() },
              }, '选择安装包'),
              update.url ? h('a', { className: 'dcs_link', href: update.url, target: '_blank', rel: 'noreferrer' }, '打开下载页') : null,
              h('button', { type: 'button', className: 'dcs_btn ghost', onClick: () => setShowPhoneCmd(value => !value) }, showPhoneCmd ? '收起手机命令' : '手机更新命令')),
            showPhoneCmd ? h('pre', { className: 'dcs_cmd' }, PHONE_UPDATE_CMD) : null)
          : null,
        updateMsg !== ''
          ? h('p', { className: `dcs_note ${updateMsg.startsWith('更新失败') || updateMsg.startsWith('本地安装失败') ? 'dcs_warn' : ''}` }, updateMsg)
          : null,

        // 模型渠道：CodeArts 走 devcloud，WorkBuddy 走 wbai（别名避开 OFM 的渠道黑名单）
        h('div', { className: 'dcs_panel' },
          h('p', { className: 'dcs_note' },
            wb === null
              ? '模型渠道：CodeArts 为「devcloud」；WorkBuddy 状态检查中…'
              : wb.diagnosis?.poolEmpty === true && wb.desktopChannel?.available !== true
                ? 'WorkBuddy 渠道未注册：本机账号池里没有可用账号，模型选择器里不会出现它。'
                : wbGroupsText(wb) !== ''
                  // 分组名与选择器完全一致：国内版/国际版各自一个渠道，不再共用一个名字。
                  ? `模型渠道：CodeArts 为「devcloud」；WorkBuddy 在模型选择器里显示为 ${wbGroupsText(wb)}（${wb.transport === 'direct' ? '凭据直连，不需要桌面端' : '桌面端通道'}）`
                  : (wb.models?.length ?? 0) > 0
                    ? `模型渠道：CodeArts 为「devcloud」；WorkBuddy 为「${wb.provider}」，已读到 ${wb.models.length} 个在线模型（${wb.transport === 'direct' ? '凭据直连，不需要桌面端' : '桌面端通道'}）`
                    : '模型渠道：CodeArts 为「devcloud」；WorkBuddy 暂时没读到可用模型（可点下方按钮重试或恢复账号）'),

          // 池为空的保底入口：能自动救的直接给按钮，救不了的明确说下一步。
          // 桌面端通道可用时不弹这段，避免把「桌面端能用」误报成故障。
          wb?.diagnosis?.poolEmpty === true && wb.desktopChannel?.available !== true
            ? h('div', null,
              (wb.diagnosis.reasons ?? []).map((text, i) => h('p', { key: `r${i}`, className: 'dcs_note dcs_err' }, text)),
              // 站点分布：国际版与国内版同池，说明现在靠哪一侧、停用一侧为何不致命。
              typeof wb.diagnosis.siteNote === 'string' && wb.diagnosis.siteNote !== ''
                ? h('p', { className: 'dcs_note dcs_dim' }, wb.diagnosis.siteNote)
                : null,
              h('div', { className: 'dcs_actions' },
                (wb.diagnosis.restorableFromSnapshot ?? []).length > 0
                  ? h('button', {
                    type: 'button', className: 'dcs_btn primary', disabled: repairing !== '',
                    onClick: () => { void repairPool('heal') },
                  }, repairing === 'heal' ? '恢复中…' : '一键恢复账号条目')
                  : null,
                (wb.diagnosis.backups ?? []).length > 0
                  ? h('button', {
                    type: 'button', className: 'dcs_btn', disabled: repairing !== '',
                    onClick: () => { void repairPool('backup') },
                  }, repairing === 'backup' ? '恢复中…' : '从本机备份恢复凭据')
                  : null,
                h('span', { className: 'dcs_dim' },
                  '都没有？到下面 WorkBuddy 卡片点「添加账号」重新登录，一次授权即可，不需要桌面端。')),
              repairMsg === '' ? null : h('p', { className: 'dcs_note' }, repairMsg))
            : null),

        // v0.9.8：冷却可视化。只展示本机内存状态，不打上游、不触发探测。
        (wb?.cooldown?.restriction?.active || wb?.cooldown?.quota?.active)
          ? h('div', { className: 'dcs_panel' },
            [
              wb.cooldown.restriction.active
                ? `账号受限冷却：还需 ${Math.ceil(wb.cooldown.restriction.remainingMs / 1000)} 秒（11140 服务端风控）`
                : null,
              wb.cooldown.quota.active
                ? `${wb.cooldown.quota.kind === 'quota' ? '频率额度耗尽' : '触发限流'}：还需 ${Math.ceil(wb.cooldown.quota.remainingMs / 1000)} 秒${wb.cooldown.quota.resetAt ? `，重置时间 ${wb.cooldown.quota.resetAt}` : ''}`
                : null,
            ].filter(text => text !== null).map((text, i) =>
              h('p', { key: i, className: 'dcs_note dcs_cool hot' }, `${text}；期间插件不再发请求，请勿反复测试真实账号`)))
          : null,

        // v0.9.8：被拒请求落盘是可选排障能力，默认关闭；分析纯离线，不发请求。
        h('div', { className: 'dcs_panel' },
          h('p', { className: 'dcs_note' },
            rejection?.enabled === true
              ? `WorkBuddy 被拒日志已开启：${rejection.count ?? 0} 条${rejection.lastAt ? `，最近 ${rejection.lastAt}` : ''}。日志含对话正文，仅存本机，排障后请删除。`
              : 'WorkBuddy 被拒日志未开启（设 DSH_CODEARTS_WB_REJECTION_DUMP=1 并重启 DSH；日志含对话正文，仅本机排障用）。'),
          (rejection?.count ?? 0) > 0
            ? h('button', { type: 'button', className: 'dcs_btn ghost', disabled: analyzing, onClick: () => { void analyzeRejections() } }, analyzing ? '分析中…' : '离线分析日志')
            : null,
          analysis?.ok === true
            ? h('div', { className: 'dcs_note' },
              h('p', null, `共 ${analysis.entries ?? 0} 条，命中码：${(analysis.codes ?? []).join(', ') || '无'}。命中已知指纹的片段排在前面。`),
              (analysis.candidates ?? []).map((item, i) =>
                h('p', { key: i, className: 'dcs_cool' }, `${item.known ? '[已知指纹未生效]' : '[新指纹候选]'} (${item.len}) ${item.text}`)))
            : analysis?.ok === false
              ? h('p', { className: 'dcs_note dcs_err' }, '日志分析失败（不影响插件使用）')
              : null),

        result ? h('div', { className: 'dcs_panel' },
          h('p', { className: 'dcs_note' },
            `签到结果：新领 ${result.summary?.claimed ?? 0} 个，已签 ${result.summary?.alreadyClaimed ?? 0} 个，`
            + `无活动 ${result.summary?.inactive ?? 0} 个，失败 ${result.summary?.failed ?? 0} 个。`),
          (result.results ?? []).filter(row => row.kind === 'claimed' || row.kind === 'failed').map((row, i) =>
            h('p', { className: 'dcs_note', key: `${row.accountId}-${i}` },
              `${row.channelName} · ${row.nickname || row.accountId}：`,
              row.message ?? row.kind))) : null,

        state === null
          ? h('p', { className: 'dcs_note' }, '正在读取签到状态…')
          : channels.map(channel => h(ChannelCard, {
            key: channel.id,
            channel,
            onAct: act,
            onAdd: add,
            onBrowserLogin: channel => add(channel, { mode: 'browser' }),
            onManualToken: manualToken,
            onWechatQr: startWechatQr,
            onCloseWechatQr: closeWechatQr,
            wechatQr,
            acting,
            adding,
            sessions: channel.id === 'codearts' ? sessions : null,
            queue: channel.id === 'codearts' ? queue : null,
            onAbortSessions: abortSessions,
            onProbeQueue: probeQueue,
            tokenForm,
            tokenValue,
            tokenError,
            savingToken,
            onTokenChange: setTokenValue,
            onSaveToken: saveToken,
            onCloseToken: () => { setTokenForm(false); setTokenValue(''); setTokenError('') },
          })),

        h('p', { className: 'dcs_note' }, '启动后会自动跑一轮；这里手动签到不会重复领取已完成的奖励。'))
    }

    function apply(ctx) {
      ctx.effect(() => {
        const style = document.createElement('style')
        style.setAttribute('data-plugin', 'dsh-codearts')
        style.textContent = CSS + CSS_EXTRA
        document.head.appendChild(style)
        return () => style.remove()
      }, 'dsh-codearts: styles')

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'dsh-codearts',
        order: 37,
        label: () => '签到',
      }, () => h(SettingsPage)))
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = 'dsh-codearts'
    return module.exports
  },
})

// ─────────────────────────────────────────────────────────────
// 此插件由 WorkBuddy 设计，并参考 Our Free Model 开发。
// ─────────────────────────────────────────────────────────────

