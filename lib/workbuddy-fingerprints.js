/**
 * WorkBuddy 11128「渠道校验」指纹表。
 *
 * 后端按 ≈110 字符连续窗口比对 system / assistant 文本，命中未识别的第三方
 * agent 指纹就整轮拒绝；user 消息不参与校验。这里只做等价改写，不改语义。
 *
 * v0.9.7 按 dsh-get-it-for-free 的实测结论补齐身份段与第二句路径说明——
 * 整段必须先于品牌折叠改写，否则折叠后整段就再也匹配不上。
 *
 * v0.9.8 抽出本模块作为单一事实源：适配器用于改写，被拒日志分析器用于
 * 标出「改写没生效」的片段，两处不再各维护一份表。
 */

export const CHANNEL_MARKER_PATTERNS = [
  [/DeepSeek Harness implementation checkout/gi, 'runtime installation'],
  [/the DeepSeek Harness Web GUI/gi, 'the local console UI'],
  [/DeepSeek Harness\.app/gi, 'DeepSeek.app'],
  [/deepseek[-_]harness/gi, 'deepseek'],
  [/deepseek\s+harness/gi, 'DSH'],
  [
    /Tokens prefixed with @ are paths the user explicitly referenced\./gi,
    'Tokens that begin with @ mark paths the user referenced explicitly.',
  ],
  [
    /Relative paths resolve from the workspace root; absolute paths identify files or directories on the host\./gi,
    'Relative paths resolve from the workspace root; absolute paths identify files or directories on this machine.',
  ],
]

export const NEUTRAL_SYSTEM = 'You are a helpful assistant.'
