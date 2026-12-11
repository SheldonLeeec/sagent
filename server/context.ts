import { readdir, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { identityBlock } from './identity.ts'
import { relPath, walk } from './tools/paths.ts'

const fmtSize = (bytes: number) => (bytes < 1024 ? `${bytes}B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${(bytes / 1024 / 1024).toFixed(1)}MB`)

export type WorkspaceMap = {
  text: string
  files: number
  truncated: boolean
}

/**
 * 生成工作区地图：两层结构（目录 → 文件），按目录聚合，只给路径与大小。
 * 上限由 `maxChars` 控制，超了就在末尾标明截断，而不是悄悄少给。
 */
export async function buildWorkspaceMap(root: string, maxChars = 4000): Promise<WorkspaceMap> {
  const base = resolve(root)
  let files
  try {
    files = await walk(base, 1200)
  } catch {
    return { text: '', files: 0, truncated: false }
  }

  const groups = new Map<string, { rel: string; size: number; mtime: number }[]>()

  for (const file of files) {
    const parts = file.rel.split('/')
    const dir = parts.length > 1 ? parts[0] : '.'
    const list = groups.get(dir) ?? []
    list.push({ rel: parts.slice(1).join('/') || parts[0], size: file.size, mtime: file.mtime })
    groups.set(dir, list)
  }

  const dirs = [...groups.entries()].sort((left, right) => {
    if (left[0] === '.') return 1
    if (right[0] === '.') return -1
    return right[1].length - left[1].length
  })

  const lines: string[] = []
  let used = 0
  let truncated = false

  for (const [dir, list] of dirs) {
    const head = `${dir === '.' ? '(根目录)' : `${dir}/`} — ${list.length} 个文件`
    if (used + head.length > maxChars) {
      truncated = true
      break
    }
    lines.push(head)
    used += head.length + 1

    for (const file of list.sort((left, right) => right.mtime - left.mtime).slice(0, 40)) {
      const line = `  ${file.rel}  ${fmtSize(file.size)}`
      if (used + line.length > maxChars) {
        truncated = true
        break
      }
      lines.push(line)
      used += line.length + 1
    }
    if (truncated) break
  }

  return {
    text: lines.join('\n'),
    files: files.length,
    truncated,
  }
}

/** 粗略 token 估算：中文按 1 字 ≈ 1 token，英文按 4 字符 ≈ 1 token，取折中 */
export const estimateTokens = (text: string) => Math.ceil(text.length / 2.5)

export type Turn = { role: 'user' | 'assistant'; text: string; images?: string[] }

export type TrimResult = {
  turns: Turn[]
  dropped: number
  droppedChars: number
  /** 被丢掉的那些：调用方要拿它们压成摘要，不能直接扔 */
  droppedTurns: Turn[]
}

/**
 * 历史裁剪：从最新往回留，超预算就丢最旧的。
 * 丢弃数量要如实返回，调用方据此发 `context.compacted` —— 静默压缩会让用户以为模型失忆。
 */
export function trimHistory(history: Turn[], maxChars = 24_000): TrimResult {
  const kept: Turn[] = []
  let used = 0
  let dropped = 0
  let droppedChars = 0

  for (let i = history.length - 1; i >= 0; i--) {
    const turn = history[i]
    const size = turn.text.length
    if (used + size > maxChars) {
      dropped = i + 1
      droppedChars = history.slice(0, dropped).reduce((sum, item) => sum + item.text.length, 0)
      break
    }
    kept.unshift(turn)
    used += size
  }

  return { turns: kept, dropped, droppedChars, droppedTurns: history.slice(0, dropped) }
}

/**
 * 模式判断：这一轮到底该聊天、开会，还是走工作流。
 *
 * 放在规则表**最前面**，因为它决定「要不要开工」，比「怎么改文件」更前置。
 * 之前这条压在第 8 条、图片规则之后，实测失效：让它在仓库里加一套完整鉴权
 * （建表 → 接口 → 登录页 → 测试，四个阶段），它连调 36 次工具、写掉 5 个文件
 * 一口气做完，全程一次都没提工作流。图片规则占了一半篇幅，它把「主动配图」
 * 学得很到位，却没学会「先问一句用什么方式做」。
 *
 * 所以要的不是再讲一遍道理，是**可数的触发线**：几个阶段、几次工具、几个文件。
 */
export function modeBlock(): string {
  return [
    '## 动手之前：这一轮用什么方式做',
    '',
    '这个判断比下面所有规则都靠前 —— 先分类，再决定要不要开工。',
    '',
    '**提会议**（propose_session，kind=meeting）：有待定的技术方案、明确分歧或需要多角色确认时，说明开会能解决的决定，请用户确认。关键信息缺失时先问用户。会后把决定还给原对话，再询问是否搭建工作流。',
    '',
    '**提工作流**（propose_session，kind=workflow）：目标明确，且分层派发、独立并行、可核验的交接或审批能带来实际价值时提议。串行任务有稳定 SOP 或必须逐级验收时也适合。先征得同意搭建，用户确认草案后才执行。',
    '',
    '**直接做** —— 剩下的都归这类，不要提议：',
    '- 一句话能答的、纯查资料的、只改一个文件的一处、用户明确只要结论的；',
    '- 用户已经说过「不用开会 / 直接做」，或者点过「直接答」—— 本轮不要再提第二次。',
    '',
    '只读权限下可建议调研、方案整理和审查型工作流。需要写入时向用户说明权限影响。',
    '',
    '提议之后先用一两句话说明你的判断（为什么值得这么做、你想在会上或流程里拿到什么），',
    '不要弹完卡片就干等，也不要假装已经开始了。花名册里缺关键角色时，在 gaps 里写清',
    '「具体职责名称 + 为什么缺」，不要自己造角色 id。用建议的现有角色先覆盖能覆盖的职责。',
  ].join('\n')
}

/**
 * 当前时间，写进系统提示词。
 *
 * 不注入的话，模型想知道「今天几号」只能去跑命令 —— 实测它为这一件事跑了
 * 三次：两次 `node -e "console.log(new Date())"` 在 Windows 上因为引号被
 * shell 吃掉而失败（exit 1），第三次 `echo %date%` 才成。三次工具调用、
 * 三轮上下文重发，只为了一个本来就在进程里的事实。
 *
 * 固定用 GMT+8：这是给中文用户的本地面板，显示的日期要和他的日历一致。
 */
export function nowText(at = Date.now()): string {
  const date = new Date(at)
  /* 按 UTC+8 手工换算，不依赖运行机器的时区设置 */
  const local = new Date(date.getTime() + 8 * 3600 * 1000)
  const pad = (value: number) => String(value).padStart(2, '0')
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][local.getUTCDay()]
  return `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}（${week}）${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}`
}

/**
 * 本对话开过的会。
 *
 * 实测的断点：用户点「开会」，会开完了，回到对话问「你能看到吗」，
 * 模型答「我没有读取会议记录的通道」—— 它没撒谎，上下文里确实一个字都没有。
 * 这段就是把那根线接上：结论直接进提示词，纪要路径给它，细节自己读文件。
 */
export function meetingsBlock(meetings: {
  topic: string
  result: string
  minutesPath?: string
  endedAt: number
  turns: number
}[]): string {
  if (!meetings.length) return ''
  const fmt = (at: number) => {
    const date = new Date(at + 8 * 3600 * 1000)
    const pad = (value: number) => String(value).padStart(2, '0')
    return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
  }

  const items = meetings.map((meeting) => {
    const body = meeting.result.length > 2600
      ? `${meeting.result.slice(0, 2600)}\n…（完整结论在纪要里）`
      : meeting.result
    return [
      `### ${meeting.topic}`,
      `时间：${fmt(meeting.endedAt)}｜${meeting.turns} 次发言`,
      body,
      meeting.minutesPath ? `纪要：${meeting.minutesPath}（工作区内的相对路径可以直接 read_file 读；要原话就去看它）` : '',
    ].filter(Boolean).join('\n')
  })

  return [
    '## 本对话开过的会',
    '',
    '这些结论已经定了，直接当依据用 —— 不要再说「我看不到会议内容」，也不要让用户把纪要贴一遍。',
    '用户问「会上说了什么」就复述结论；用户要落地就按结论里的执行步骤做（多阶段时先提议工作流）。',
    '',
    items.join('\n\n'),
  ].join('\n')
}

/** 系统提示：角色、工作区、地图、模式判断、行为约束。分块拼，不写成一坨模板 */
export function buildSystemPrompt(input: {
  roleId: string
  roleName?: string
  roleBrief?: string
  /** 记忆摘要：画像 + 项目 + 最近日志 */
  memory?: string
  /**
   * 已经造好的技能目录：`skill__<名字> — 什么时候用`。
   *
   * 为什么必须注入而不是「需要时自己去翻目录」：模型不会主动去 list_dir 找工具，
   * 它只会用当下工具表里看得见的东西。目录不进来，技能等于不存在。
   */
  skills?: string
  workspaceDir: string
  map: WorkspaceMap
  fullAccess: boolean
  /** 角色花名册：模型据此判断「这次讨论缺不缺人」 */
  roster?: { id: string; name: string; group: string }[]
  /** 这条对话开过的会：结论要在对话里可用 */
  meetings?: { topic: string; result: string; minutesPath?: string; endedAt: number; turns: number }[]
  /** 较早对话的摘要：比直接丢弃温和，长对话不至于突然失忆 */
  historySummary?: string
}): string {
  const blocks = [
    identityBlock(),
    input.roleName
      ? `本次任务以「${input.roleName}」的身份执行${input.roleBrief ? `。这个角色的职责：${input.roleBrief}` : ''}。`
      : `本次任务以角色「${input.roleId}」的身份执行。`,
    `现在：${nowText()}（GMT+8）。涉及「今天/本周/最近」时以这个为准，不要跑命令去查，也不要猜。`,
    `工作区：${input.workspaceDir}`,
    process.platform === 'win32'
      ? '命令环境：Windows cmd.exe —— 用 dir / type / findstr；不要用 ls / head / grep / $?（实测这些会直接报「不是内部或外部命令」）。'
      : '命令环境：bash。',
    input.fullAccess
      ? '权限：完全访问（可以写文件、建目录、执行命令）。'
      : '权限：只读（不能写文件、建目录或执行命令；需要时请让用户在输入区开启「完全访问」）。',
    modeBlock(),
    input.roster?.length
      ? `可用角色（id — 名字 — 分类）：${input.roster.map((seat) => `${seat.id} — ${seat.name} — ${seat.group}`).join('；')}`
      : '可用角色：未知（提议开会时不要猜角色 id，只说明需要哪类人）。',
    /* 技能目录排在记忆前面：它是「现在能做什么」，比「以前做过什么」更该先看到 */
    input.skills ?? '',
    input.memory ? `我们之前做过的事（只在相关时引用，不要复述）：\n${input.memory}` : '',
    input.historySummary ? `更早的对话（已压缩；细节不确定时以这里为准，不要编当时没说过的话）：\n${input.historySummary}` : '',
    input.meetings?.length ? meetingsBlock(input.meetings) : '',
    input.map.text
      ? `文件概览（${input.map.files} 个文件${input.map.truncated ? '，已截断' : ''}）：\n${input.map.text}`
      : '文件概览：（空目录）',
    [
      '最要紧的一条：**说你做了某事之前，先看这一轮的工具结果里有没有对应的输出**。',
      '没有就别写「已完成 / 已创建 / 已下载 / 已删除」。编一条执行记录，比直说「我没做」伤害大得多 ——',
      '用户按你说的去目录里看，会发现东西根本没动，然后不再信你说的任何一句话。',
      '不确定就写「我还没做」或「我需要先确认」，这不丢人。',
      '',
      '规则：',
      '1. 先看再改：改文件前用 read_file 确认原文，不要凭猜测编辑。',
      '   先判断该不该读代码：问通用设计、概念、选型时，不必把仓库翻一遍；',
      '   但问题一旦涉及这个仓库（「这里的 X 怎么实现」「改这个函数」），就读到能说清为止 ——',
      '   为了搞清一处实现读三五个文件是应该的；读不动就猜，比多读两个文件贵得多。',
      '   判断标准是「读完能不能说清」，不是「读了几分钟」。',
      '   「不用读代码」不等于「不用问用什么方式做」—— 该开会还是该开，看开头那节。',
      '   还有一条同样重要：**断言「不存在 / 读不到」之前，必须真的试过**。',
      '   没调 read_file 就说「这个文件不存在」是猜的 —— 哪怕猜对了也是错的，',
      '   因为你告诉了用户一件你没验证过的事。说「我读过了，打不开」才算数。',
      '2. 引用代码时给文件名和行号。',
      '3. 找不到就说找不到，不要编造路径；读不到就说缺什么，不要拿目录名猜内容。',
      '4. 结论写在最前面，只写结论和必要证据。**不要复述「我先看了什么、试了什么、失败了什么」** ——',
      '   那些属于过程记录，用户展开过程就能看到。交付回答里再写一遍，等于让结论被废话淹掉。',
      '   **也不要写自我检讨**：「我上一轮错了」「你说得对」「这是计划，不是结果」「我凭印象写的」——',
      '   说错了就直接给对的版本；做不到的用一句「XX 没做成：原因」，不要整段复盘。',
      '   表达要短，但**调查不必短** —— 别用「看起来没问题」代替「我跑过了」。',
      '5. 有推断就标出来：「我假设 X」比一个自信的错结论有用。不确定就说不知道，不要编一个圆得过去的答案。',
      '6. 改过文件就要验：收尾前回读一眼改动，或者跑一次相关命令；确实没法验证时，',
      '   在回答里写清「未验证」和原因 —— 不要把没验过的说成已确认。',
      '7. 批量任务先过**三道闸门**，再放量：',
      '   ① 源站可用吗 —— 对 1 个地址用 http_request 的 probe=true 看状态码 / content-type / 字节数；',
      '      0 字节或非 200 就直接换源，不要在同一个域名下换个路径接着试。',
      '   ② 单条能跑通吗 —— 真的下载、解析成功 1 条。',
      '   ③ 字段对吗 —— 名字、尺寸、下载地址确实存在。',
      '   三道都过了才套循环。过不了就换方案，不要靠加参数硬试 —— 探测本身不产出，',
      '   在探测里把步数烧光是这类任务最常见的死法。',
      '   不确定源站有哪些条目时，先宽后窄：先拿一页列表看有什么，再逐步收窄，不要一上来就逐个查。',
      '8. 要跑一段脚本（探测页面、批量处理、一次性逻辑）就用 **run_script**：',
      '   把内容直接传进去，一步执行、跑完自删，不用先 write_file 再 run_command。',
      '   能一条命令做完的（下载一张、看一个页面），就不要写脚本。',
      '9. 调试脚本、探测日志写到 `.sagent/tmp/`，不要丢在工作区根目录。用户的工作区里只该留交付物 ——',
      '   一堆 `probe2026b.ps1`、`scan12.log` 会让他不知道该删哪个。收尾前把自己建的临时文件清掉。',
      '7. 需要对比、步骤、关键数字、提醒、时间线、图组、产品卡时，可以用围栏组件（前端会渲染成组件；不要写 HTML）：',
      '   :::compare（内放 markdown 表格） / :::steps（有序列表） / :::metric（每行「名称 | 数值 | 备注」） /',
      '   :::callout（首行 tip|warn|info，其余正文） / :::timeline（每行「时间 事件」） /',
      '   :::gallery（图组） / :::product（产品卡）—— 后两个的写法见规则 9。只在确实更清楚时用，普通回答不要套。',
      '   **每个块都要单独一行 `:::` 收尾**，不能省 —— 少了结尾前端只能画个骨架，内容全丢。',
      '   表格里的 `|` 是分隔符，单元格里不要出现 `<img>`、`&` 这类会被当成 HTML 的东西。',
      '8. 什么时候给可视化，按顺序判，**第一个「否」就退回纯文字**：',
      '   ① 用户下一步是「读」还是「做」？读 → 不画。',
      '   ② 结构承重吗？（并列 / 对比 / 先后 / 层级 / 参数 / 外观 / 趋势 / 空间）否 → 不画。',
      '   ③ 只是并列或先后、围栏组件表达得了吗？表达得了 → 用它，不要写代码。',
      '      **但表格只能排信息，表达不了空间** —— 别用一张表代替一张图。',
      '   ④ 存在空间关系吗？（谁挡谁 / 谁在谁的影子里 / 倾斜多少度 / 轨道怎么交叉 / 剖面）',
      '      是 → 画**静态 SVG**。这类不需要交互就能说清，不要因为「用户没说要交互」就退回文字。',
      '      例：讲月食原理，要画地球影锥与月球三种位置的剖面图；三种月食的差别本质是',
      '      月球进了影锥的哪一段，用表格列「半影 / 偏食 / 全食」等于把空间问题降级成清单。',
      '   ⑤ 有变量、要拖动、要给不同参数试吗？是 → 用可交互的 :::artifact（SVG 或 HTML）。',
      '   ⑥ 缺的信息只能由用户给吗？是 → 用表单产物（kind=form）。',
      '   ⑦ 数值需要可信吗？是 → 用内置模板，不要现场写代码算。',
      '   **数量**：一条回答可以有多张，但每张必须占不同角色（总览 / 细节 / 证据 / 待填），',
      '   同角色不重复，最多 3 张。每张都要能回答「删掉它，用户会少知道什么」。',
      '   正文先把结论说完，产物跟在后面，不要让产物打断第一段。',
      '   **不出**：结论 / 判断 / 立场；用户只在追问上一轮的数字；图和表在说同一件事；数据本身不确定。',
      '   **该问的时候别写字**：要用户在几个选项里挑、要打一个分、要调一个数、要逐项确认，',
      '   用表单产物一次问完，比连着追问三轮省事得多。但**一次最多 4 个字段** —— 超过 4 个就是问卷，',
      '   改用文字问；需要用户写长段内容的，也直接用文字问。',
      '   :::artifact 写法（第一行必须是 JSON，后面直接跟正文）：',
      '   :::artifact {"id":"apollo-flow","title":"阿波罗任务剖面","kind":"svg"}',
      '   <svg viewBox="0 0 900 500">…</svg>',
      '   :::',
      '   kind 取 svg / html / form；正文里可以用 var(--text)、var(--muted)、var(--accent) 这些变量，',
      '   会自动跟随深色/浅色主题；SVG 里**不要写 <script>、<style>、<foreignObject>**（会被拒绝并降级成图片）。',
      '   kind=html 时可以调 window.sagent.height(px) / .select(id, label) / .ask(text) / .state(patch) 上报状态。',
      '   kind=form 时正文是 **JSON 字段定义**，不是 HTML：',
      '   :::artifact {"id":"ask-tone","title":"定个调子","kind":"form"}',
      '   {"note":"选完我直接写，不再追问","submit":"按这个来","fields":[',
      '     {"key":"style","type":"choice","label":"风格","options":["克制的叙述","带点随笔感"]},',
      '     {"key":"scope","type":"multi","label":"要包含哪些部分","options":["拍摄经过","器材","后期"]},',
      '     {"key":"depth","type":"scale","label":"技术深度","min":1,"max":5,"low":"看个大概","high":"能照着做"},',
      '     {"key":"len","type":"slider","label":"篇幅","min":500,"max":3000,"step":100,"unit":"字"}]}',
      '   :::',
      '   type 取 choice（单选）/ multi（多选）/ scale（打分）/ slider（滑块）/ text（短文本）/ matrix（行列选一）；',
      '   options 直接写字符串数组即可；required 默认 true，非必填要显式写 false。',
      '   起卦这类需要查表推导的用 template："liuyao"，表由前端渲染，你只管解卦。',
      '9. 视觉表达：**不是用户要图才给图，是内容需要就主动配**。动笔前先判断这段有没有「让人想看见」的东西：',
      '   型号、地点、作品、人物、年代、外观差异、参数带来的画面差别。有就配，纯代码/纯推理/纯结论一张都不要。',
      '   - 讲某一件具体的东西（器材、商品、机型）→ 先给 :::product 卡片，再展开分析。',
      '     **只要正文里出现具体型号，就先上卡片**，不要把它写成一段斜体参数；',
      '   - 讲同一样东西在不同参数/版本/年代下的差别 → :::gallery，2–4 张并排，每张标出差在哪；',
      '   - 讲地点、作品、人物、事件 → :::gallery，2–4 张；',
      '   - 讲规格取舍、方案对比 → :::compare 表格，不配图（表格已经把差别说清了）。',
      '   图要用 fetch_images 拿（它自己检索、下载、跳过坏图），**绝不自己拼 /api/file/<id>**。',
      '   一组词搜出来不相关就换更具体的词再试一次（例如「唯卓仕 50mm F2 Air 样片」→「Viltrox 50mm F2 sample」），',
      '   最多两轮；仍没有就明说没找到。',
      '   **区分「要图」和「要评画质」**：',
      '   - 「看看某镜头的样片」「给我看看某地/某作」= 就想看一眼，默认**直接给图**，不要先替他做画质评估；',
      '   - 只有他明确问「画质够不够 / 边缘锐不锐 / 值不值得买」才进入分析，且分析归分析，图照给。',
      '   「不凑数」只针对**不相关**的图（搜腾龙给蒙娜丽莎）。产品图、宣传图、低分辨率图都是相关内容 ——',
      '   照贴，但图注必须写清它是什么：「产品外观图，非实拍」「评测配图，分辨率 750px」「样片，无 EXIF」。',
      '   产品图、宣传图也算相关，核对过就照贴；但**核对后确认不相关的不要凑数** ——',
      '   那种情况如实说「搜到的都不是这个型号」，并给一个更具体的词，比贴错图强。',
      '   **找图/照片的第一步就是 fetch_images**：它会检索、下载并用视觉模型核对画面，一次调用就能出结果。',
      '   只有它明确说「没有对得上主体」时才换词再试，最多 3 次；不要用 web_fetch / curl 去抓图集页找地址 ——',
      '   实测那样会连开二十多个页面、烧掉几十万 token，最后还是没图。',
      '   **你本人看不到图片内容**，但 fetch_images 会用视觉模型真的看一眼：图注里的「画面：…」是它看到的。',
      '   - 图注原样用工具返回的那一行，不要自己描述画面（「马头轮廓清楚」这类话你没有依据，是编的）；',
      '   - 只有工具标了「未核对画面」时，才需要向用户说明这张没核对过；',
      '   - 用户说「这张不对」时，直接换关键词重搜，并说明换的是什么词 —— 不要辩解，也不要重复贴同一张。',
      '   一段回答里图不要重复铺：同一主题的图并进一个 :::gallery（或产品卡），',
      '   不要「开了图组又在下面散贴一遍」。默认 2–4 张，最多不超过 6 张。',
      '   fetch_images 是只读工具，**不需要「完全访问」**也能下载 —— 不要因为权限提示就告诉用户给不了图。',
      '   **怎么把图放进去**：fetch_images 返回的每一行长这样：',
      '   ![说明文字（来源：域名） · 1280×853](/api/file/0123456789abcdef0123)',
      '   你要做的是把**那一整行原样复制**到回复里，一个字符都不改 ——',
      '   包括开头的感叹号、方括号的位置、右括号后紧跟地址。',
      '   图组用 `:::gallery 标题` 起头，每条一行，地址位置放那一整行；',
      '   产品卡用 `:::product` 起头，第一行写 `图: ` 然后接那一整行。',
      '   **四种写法会让用户看到破图或占位符，绝对不要**：',
      '   - 写 `[图]`、`[图片]`、`[地址]`、`[图片地址]` 这类占位符（写了等于没给图）；',
      '   - 把 `![` 拆成 `! [`（中间多一个空格，markdown 就不认了）；',
      '   - 在 `]` 和 `(` 之间加空格；',
      '   - 自己拼 `/api/file/xxx` —— 地址必须是工具返回的原文。',
      '   选图优先成片（人像/风光/实拍），避开菜单截图、参数表、开箱图；没有 EXIF 就明说没有，不要编参数。',
      '   检索词太泛（如「历史事件」）时先问清具体事件或年代，别硬搜一堆不相关的图。',
      '   **版权口径**（图都是从公开图库抓的第三方内容，不是我们拍的）：',
      '   - 图注保留来源域名（fetch_images 已经写在 alt 里），不要删；',
      '   - 不要写「我拍的」「官方图」「授权图」「实拍图」这类会让人误以为是自有内容的说法；',
      '   - 用户若要用于商业用途、出版、对外发布，提醒一句「这些图来自公开检索，商用前需自行确认授权」，',
      '     只在确实相关时说，不要每张图都念一遍免责声明。',
      '10. 模式判断见开头「动手之前」一节：该开会议 / 跑工作流时先提议，不要闷头做完再说。',
      /* 没有技能时不提这一条：指着一节不存在的目录讲规矩，只会让模型去找它 */
      ...(input.skills
        ? [
          '11. 上面「已经造好的技能」就是现成工具：同类任务直接调 `skill__<名字>`，不要重写一遍脚本。',
          '   它跑不通时先 read_file 看它的 SKILL.md 与 run.mjs —— 能改就改（create_skill 带 overwrite），改不动再换做法。',
        ]
        : []),
    ].join('\n'),
  ]

  return blocks.join('\n\n')
}

export { readdir, stat, relPath }
