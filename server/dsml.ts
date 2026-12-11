/**
 * 还原「被写成正文的工具调用」。
 *
 * 为什么需要它：DeepSeek 一系的模型有一条退化路径 —— 当工具通道不可用
 * （请求里没声明工具、或 tool_choice 被设成 none）时，它不会就此停下，
 * 而是把原生的调用标记当**正文**写出来：
 *
 *     <｜｜DSML｜｜ calls>
 *     <｜｜DSML｜｜ invoke name="read_file">
 *     <｜｜DSML｜｜ parameter name="path" string="true">a.ts</｜｜DSML｜ parameter>
 *     </｜｜DSML｜｜ invoke>
 *     </｜｜DSML｜｜ calls>
 *
 * 这串东西没有执行语义，客户端只当普通文字显示，用户看到的是乱码，
 * 而且这一轮等于什么都没做。实测（2026-12-11，真实 API 对照）：
 *   工具声明在 + 明确要求收口  → 不出现，模型照常给结论；
 *   撤掉声明 / tool_choice=none → 必然出现。
 * 所以根因修法是「永远别撤掉声明」（见 execute.ts），这里只是**兜底**：
 * 真出现时把它解析回结构化调用，交给正常循环去执行 —— 不是删掉，也不是不管。
 *
 * 竖线是全角 U+FF5C，不是 ASCII 的 |；两种都认（有的网关会做归一化）。
 */
const BAR = '[｜|]'
/** 标签前缀：`<｜｜DSML｜｜`、`<||DSML||`、`<｜` 都可能是同一个东西的不同写法 */
const TAG = `<\\s*${BAR}+\\s*(?:｜DSML｜|DSML)?\\s*${BAR}*\\s*`

const MARKUP_RE = new RegExp(`${TAG}(?:calls|invoke|parameter|tool_calls)`, 'i')
const CALLS_RE = new RegExp(`${TAG}calls>([\\s\\S]*?)(?:<\\/\\s*${BAR}+\\s*(?:｜DSML｜|DSML)?\\s*${BAR}*\\s*calls>|$)`, 'gi')
const INVOKE_RE = new RegExp(`${TAG}invoke\\s+name="([^"]+)"\\s*>([\\s\\S]*?)(?:<\\/\\s*${BAR}+\\s*(?:｜DSML｜|DSML)?\\s*${BAR}*\\s*invoke>|$)`, 'gi')
const PARAM_RE = new RegExp(`${TAG}parameter\\s+name="([^"]+)"\\s*(?:string="(true|false)")?\\s*>([\\s\\S]*?)<\\/\\s*${BAR}+\\s*(?:｜DSML｜|DSML)?\\s*${BAR}*\\s*parameter>`, 'gi')
const PARAM_START_RE = new RegExp(`${TAG}parameter\\s`, 'gi')

export type DsmlCall = { name: string; args: string }

/** 只认「标记 + 紧跟着的关键字」，普通正文里出现 `<|` 或 `<=` 不算 */
export const hasDsmlMarkup = (text: string) => MARKUP_RE.test(text)

/** 标记之前的那部分正文：用户该看到的内容都在这儿，标记之后一律丢弃 */
export function stripDsml(text: string): string {
  const found = MARKUP_RE.exec(text)
  return found ? text.slice(0, found.index) : text
}

/**
 * 把标记块解析成调用。参数序列化成 JSON 字符串，
 * 和 OpenAI 兼容接口传 `arguments` 的形状一致，循环那边不用分叉。
 */
export function parseDsmlCalls(text: string): DsmlCall[] {
  const calls: DsmlCall[] = []
  for (const block of text.matchAll(CALLS_RE)) {
    for (const invoke of block[1].matchAll(INVOKE_RE)) {
      const args: Record<string, unknown> = {}
      for (const param of invoke[2].matchAll(PARAM_RE)) {
        const [, name, isString, raw] = param
        const value = raw.trim()
        args[name] = isString === 'false' && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value
      }
      /* 参数块被截断（maxTokens 用尽）时不返回半截调用 —— 宁可重问，也不要按残缺参数执行 */
      const declared = [...invoke[2].matchAll(PARAM_START_RE)].length
      if (declared !== Object.keys(args).length) continue
      /* 一个参数都没解出来 = 参数块被截断了（marker 之后的内容在半截处结束）。
         这种残缺调用不执行：宁可退回「重问一次」，也不要拿着空参数去调工具。 */
      if (!Object.keys(args).length) continue
      if (invoke[1].trim()) calls.push({ name: invoke[1].trim(), args: JSON.stringify(args) })
    }
  }
  return calls
}
