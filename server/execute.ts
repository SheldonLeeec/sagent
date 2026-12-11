import { ModelError, openAICompatClient } from './model.ts'
import { parseDsmlCalls } from './dsml.ts'
import { createSessionTrigger } from './sessionTrigger.ts'
import { basename, join, resolve, sep } from 'node:path'
import { mkdir, readdir, rename, stat } from 'node:fs/promises'
import { localMemory, extractRemember } from './memory.ts'
import type { MemoryPort } from './memory.ts'
import { rememberFact } from './memoryPolicy.ts'
import { proposeMemoryCandidates } from './memoryCandidates.ts'
import { reviewAnswer } from './selfReview.ts'
import type { ChatMessage, ModelClient, ToolCall } from './model.ts'
import type { RunRegistry } from './runs.ts'
import type { RunRequest } from '../shared/protocol.ts'
import type { ProviderRecord } from './config.ts'
import { scrub } from './config.ts'
import { modelForDepth } from './config.ts'
import { toolRegistry, schemaOf } from './tools/index.ts'
import type { Tool, ToolContext } from './tools/index.ts'
import { createSkillLibrary } from './skills/index.ts'
import { detectIntentTrigger, detectRepeatTrigger } from './skills/trigger.ts'
import type { SkillProposal } from '../shared/contracts.ts'
import { buildSystemPrompt, buildWorkspaceMap, trimHistory } from './context.ts'
import { appendDeliveredImages, dropMissingImageRefs } from './images.ts'
import { listMeetingBriefs } from './meetingStore.ts'
import { SUMMARY_MIN_CHARS, summarizeTurns } from './summarize.ts'
import { describeImage } from './imageVerify.ts'

/**
 * 跑一次 run：消息 → 模型 →（工具 → 结果 → 模型）→ 终态。
 *
 * 三条强制约束（都由这里执行，不交给模型自觉）：
 * 1. 步数上限：到顶就按失败收尾，不无限循环；
 * 2. 时间上限：超出预算中止，返回已完成的部分；
 * 3. 卡死检测：同工具同参数反复调用，判定原地打转并中止。
 */

/* 步数上限：一次改动往往要「读几个文件 → 改 → 跑校验 → 修」，
   8 步以内做完的情况很少，实测写一个单文件游戏都会撞顶（还因此被判失败）。
   24 步大约是「读 6 个文件、改 3 处、跑 4 次命令」还有余量。 */
/**
 * 一轮最多多少步。
 *
 * 这个数不是「预算」，是**防死循环的兜底**。真正该拦的是「同参数三次」「连续五次失败」
 * 那种原地打转，而不是「做了很多步」——后者往往是任务本身就需要。
 * 所以给到 400：正常任务永远碰不到，碰到了基本就是失控。
 */
const DEFAULT_MAX_STEPS = 400

/* 只有这几样会真的改变磁盘，才值得记进「今天做了什么」。
   create_skill 也算：造出一个技能是这一轮最有价值的产出，比改了哪个文件更该留下。 */
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'make_dir', 'run_command', 'create_skill'])

/**
 * 收尾记一笔。只记事实：目标、改了哪些文件、结论开头。
 * 没写文件就不记 —— 否则记忆里全是「聊了两句」，很快就没用了。
 */
async function rememberWork(
  memory: MemoryPort,
  request: RunRequest,
  writes: string[],
  answer: string,
  outcome: 'success' | 'step-limit',
): Promise<void> {
  if (!writes.length) return
  const goal = request.goal.replace(/\s+/g, ' ').slice(0, 80)
  const files = [...new Set(writes)].slice(0, 5).join('、')
  const tail = answer ? `；结论：${answer.replace(/\s+/g, ' ').slice(0, 80)}` : '；未完成'
  await memory.append({
    kind: 'daily',
    workspaceId: request.workspaceId,
    source: request.runId,
    text: `${goal} → 改了 ${files}${tail}${outcome === 'step-limit' ? '（撞到步数上限）' : ''}`,
  }).catch(() => {})
}
/* 墙钟兜底：一小时。批量下载、装依赖这类任务本来就要跑一阵，6 分钟太短 */
const DEFAULT_WALL_CLOCK = 60 * 60 * 1000
/**
 * 单轮 run 的 token 预算。
 *
 * 为什么从 20 万提到 60 万：这里算的是**累计**（每轮请求的 input+output 都记），
 * 不是上下文大小。读几个文档、跑十几轮工具，20 万很容易撞顶 ——
 * 实测「对比项目文档和代码」62 秒就用了 21 万。
 */
/* 同一个工具在一轮里最多调几次：超过就说明「换方法」比「再试一次」更该做 */
/**
 * 同一个工具最多调多少次。
 *
 * 这个数也是兜底，不是预算：写脚本→跑→看报错→改→再跑，几十次都正常。
 * 真正防死循环的是「同参数三次」（STUCK_THRESHOLD），这里放到 200。
 */
const MAX_SAME_TOOL = 200
const MAX_TOOL_CALLS = 1000
const STEER_AT = 8

const STUCK_THRESHOLD = 3

/**
 * 要动手的动词：出现这些词才值得先给计划。
 *
 * 为什么按词判而不是按长度：长度只说明话说得多，不说明要动手。
 * 「解释一下这个模块为什么这么设计」可以很长，但它不需要计划，只需要读和说。
 */
const ACTION_WORDS = /改|实现|添加|新增|加一个|重构|修复|修好|迁移|升级|替换|接入|补上|整理|批量|脚本|跑一遍|跑一次|跑一下|执行|重命名|改名|命名|删除|删掉|移动|复制|生成|导出|转换|转成|压缩|解压|归档|排序|写入|创建|新建/
/** 纯问答的起手式：这些开头的基本是「讲讲」，给计划反而烦 */
const PURE_QUESTION = /^(什么是|为什么|怎么理解|解释一下|讲讲|介绍一下|对比|区别|原理)/

export function needsPlan(goal: string): boolean {
  const text = goal.trim()
  /* 太短的事不值得先写计划：一句话能说完的，计划本身就是噪音 */
  if (text.length < 24) return false
  /* 明确说了「帮我改/修一下」就直接算动手，不用再看动词表 */
  if (/帮我(改|加|写|做|修)|改一下|加一个|修一下|实现一个/.test(text)) return true
  /* 开头是「解释一下…」时，没有明确动手意图就不给计划 */
  if (PURE_QUESTION.test(text)) return false
  return ACTION_WORDS.test(text)
}

const PLAN_HINT = [
  '（这是要动手的多步任务：动手前先给 3–6 步计划，每步写清要读/改哪个文件、要跑什么命令、怎么算这一步完成。',
  '计划后面附 2–3 条验收条件（怎么算做完），收尾时逐条对一下。',
  '写完直接开始做，不用等我确认；中途改了做法就说明为什么。计划里的步骤要和实际动作对得上。）',
].join('')

/**
 * 三条自检提示共用的开头。
 *
 * 为什么非写不可：这些提示是用 `role: 'user'` 塞进上下文的（中途插 system 有些
 * provider 不认）。不给来源，模型就会当成「用户在批评我」—— 实测开场白是
 * 「你说得对，两处都需要处理」，可用户一个字都没说过。用户看到的是 agent
 * 自己跟自己吵架，还会以为它在读自己的输出。
 */
const SELF_CHECK = '（这是系统在你交付前自动做的检查，不是用户发来的消息。'

/**
 * 改完没验的提醒。
 *
 * 为什么要有这一句：模型写完文件就收尾是最常见的偷懒方式 —— 它自己也不知道改对没有，
 * 但会写成「已完成」。这里不是逼它必须验证（有些环境跑不了），是逼它**表态**。
 */
const verifyHint = (count: number) => [
  SELF_CHECK,
  `你改过 ${count} 处文件，但之后没有回读、也没有跑命令。收尾前至少做一件：`,
  '用 read_file 看一眼改动的结果，或者跑一次相关的测试/构建。',
  '确实没法验证（缺环境、缺依赖）就在回答里写清「未验证」和原因，不要写成「已确认没问题」。',
  '不用回应这句话，直接照做或直接说明。）',
].join('')

/** 自查结果回灌给模型：只给具体问题，不给「建议更仔细」这种空话 */
const reviewHint = (issues: string[]) => [
  SELF_CHECK,
  '交付前自查发现几处要处理：',
  ...issues.map((issue, index) => `${index + 1}. ${issue}`),
  '收尾前处理掉，或者说明为什么不用处理。直接把修正后的内容写出来 —— 不要用「你说得对」这类',
  '回应对方的措辞（没有人说过这句话），也不要把刚才的回答重说一遍。）',
].join('\n')

/**
 * 「说做了」的说法。
 *
 * 只认「已 + 动作」和「X 完成」这两种明确句式：模型编执行记录时就是这么写的。
 * 不认「已完成」这种泛指，否则一句「已完成分析」也会被拦。
 */
const ACTION_CLAIM = /已(建|创建|新建|删除|清空|下载|重下|写入|修改|修复|保存|生成|移动|重命名|覆盖|上传|提交|写好|写完|建成|改好|装好)|(删除|下载|清空|重下|写入|修改|修复|创建|生成|保存)完成/

/** 文本里出现的绝对路径：用来核对「说建好了，目录到底在不在」 */
const PATH_IN_TEXT = /[A-Za-z]:\\[^\s，。；、）)"'「」]+/g
/** 带千分位的数字（213,784）：这类数几乎都是量出来的，编不了 */
const GROUPED_NUMBER = /\b\d{1,3}(?:,\d{3})+\b/g
/** 五位以上、没有千分位的数字：同样是量出来的 */
const LONG_NUMBER = /\b\d{5,}\b/g
/** 「共 31 张 / 60 个文件」这类计数 */
const COUNT_CLAIM = /(?:共|一共|总计|合计)\s*(\d{1,4})\s*(?:个|张|份|条)/

/**
 * 文本里的动作声明有没有证据。
 *
 * 四层，从硬到软：
 * 1. 说了具体路径 → 直接看磁盘在不在（模型编不了）
 * 2. 说了带千分位/五位数以上的量 → 必须在这一轮的工具输出里出现过（编不了）
 * 3. 说了「共 N 张」并且只提到一个目录 → 数一下目录里到底有几个
 * 4. 什么都没提但这一轮零工具调用 → 不可能改动任何东西
 *
 * 只认「这一轮」：跨轮的旧事实不该被拿来当证据，也不该被误伤。
 */
export async function unsupportedClaim(text: string, stepToolCalls: number, evidence: string): Promise<string | null> {
  /**
   * 量出来的数字先查，且不看动词。
   *
   * 「探测通过：213,784 字节」这句话里没有「已」，但它照样是编的 ——
   * 只要这个数在工具输出里找不到，就是凭空来的。数字比动词诚实。
   */
  const flat = evidence.replace(/,/g, '')
  /* 工具输出里出现过的所有数值，用来做近似比对 */
  const pool = [...flat.matchAll(/-?\d+(?:\.\d+)?/g)]
    .map((match) => Number(match[0]))
    .filter((value) => Number.isFinite(value))

  for (const raw of new Set([...text.match(GROUPED_NUMBER) ?? [], ...text.match(LONG_NUMBER) ?? []])) {
    const bare = raw.replace(/,/g, '')
    if (evidence.includes(raw) || flat.includes(bare)) continue
    /**
     * 字面找不到不一定就是编的：模型会把 2861.6 写成「2,862」。
     * 按 2% 容差比一遍数值，差得远才算凭空来的
     * （2026-12-11 实测：这一句误判把整段含产物的回答打回了）。
     */
    const value = Number(bare)
    const tolerance = Math.max(1, Math.abs(value) * 0.02)
    if (Number.isFinite(value) && pool.some((item) => Math.abs(item - value) <= tolerance)) continue
    return `你写了「${raw}」，但这一轮的工具输出里没有这个数字`
  }

  if (!ACTION_CLAIM.test(text)) return null

  const paths = [...new Set(text.match(PATH_IN_TEXT) ?? [])].slice(0, 5)
  const existing: string[] = []
  for (const path of paths) {
    const clean = path.replace(/[\\/]+$/, '')
    if (!clean.includes('\\')) continue
    const ok = await stat(clean).then(() => true).catch(() => false)
    if (!ok) return `你写了「${clean}」，但这个路径现在不存在`
    existing.push(clean)
  }

  /* 计数：只提到一个目录时，直接数一遍 */
  const count = COUNT_CLAIM.exec(text)
  if (count && existing.length === 1) {
    const actual = await readdir(existing[0]).then((items) => items.length).catch(() => -1)
    if (actual >= 0 && actual !== Number(count[1])) {
      return `你说「共 ${count[1]} 个」，但 ${existing[0]} 里现在有 ${actual} 个`
    }
  }

  if (stepToolCalls === 0) return '这一轮一次工具都没调，不可能改动任何文件或目录'
  return null
}

/**
 * 过程产物 vs 交付物。
 *
 * 调试脚本、探测日志这些东西，是「干活时的脚手架」，不是用户要的成果。
 * 留在工作区里，下次打开目录就是一堆 probe2026b.ps1、scan12.log —— 用户不知道该删哪个。
 *
 * 判断按文件名：probe/tmp/dbg/scan/test 开头，或者 .log 结尾。
 * 再加一条保险：最终回答里提到过的名字一律不动（那说明它是交付物）。
 */
const SCRATCH_NAME = /^(probe|tmp|temp|dbg|debug|scan|test|scratch|check)[\w.-]*$/i
const SCRATCH_EXT = /\.(ps1|psm1|sh|bat|cmd|mjs?|py|log|tmp|bak|orig)$/i

async function tidyScratch(workspaceDir: string, runId: string, created: string[], answer: string): Promise<string[]> {
  const root = resolve(workspaceDir)
  const bin = join(root, '.sagent', 'scratch', runId)
  const moved: string[] = []
  for (const rel of new Set(created)) {
    const name = basename(rel)
    const scratch = (SCRATCH_NAME.test(name) && SCRATCH_EXT.test(name)) || name.toLowerCase().endsWith('.log')
    if (!scratch) continue
    if (answer.includes(name)) continue

    const from = resolve(root, rel)
    /* 只动工作区里的东西：路径越界的一律跳过 */
    if (!from.startsWith(root + sep)) continue
    await mkdir(bin, { recursive: true })
    const ok = await rename(from, join(bin, name)).then(() => true).catch(() => false)
    if (ok) moved.push(name)
  }
  return moved
}

const claimHint = (why: string) => [
  SELF_CHECK,
  `${why}。但回答里写了已完成的动作。`,
  '要么现在真的执行，把工具输出拿出来；要么改成「我还没做，需要你确认」。',
  '不要描述没有发生的事 —— 用户按你说的去目录里看，会发现东西根本没动。',
  '不用回应这句话，直接改。）',
].join('')

/**
 * 偏好候选的冷却：同一个会话十分钟内只问一次。
 *
 * 不设冷却的话，第二条消息之后的每一轮都会多一次小调用 ——
 * 钱不多，但用户看不到它花在哪，这种「隐形开销」最该克制。
 */
const CANDIDATE_COOLDOWN = 10 * 60 * 1000
const candidateAskedAt = new Map<string, number>()

export function describeCall(name: string, args: Record<string, unknown>): string {
  const pick = (key: string) => (typeof args[key] === 'string' ? String(args[key]) : '')
  switch (name) {
    case 'read_file':
    case 'list_dir':
    case 'write_file':
    case 'edit_file':
    case 'make_dir':
      return `${name} ${pick('path')}`
    case 'grep':
      return `grep /${pick('pattern')}/${pick('glob') ? ` ${pick('glob')}` : ''}`
    case 'glob':
      return `glob ${pick('pattern')}`
    case 'run_command':
      return pick('command')
    case 'web_fetch':
      return `web_fetch ${pick('url')}`
    default:
      return name
  }
}

export function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * 等一个任务，但最多等 ms。
 *
 * 为什么不用 Promise.race：race 里那个 setTimeout 不会清，测试进程会被拖住不退出。
 */
function withTimeout<T>(task: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms)
    task.then((value) => {
      clearTimeout(timer)
      resolve(value)
    }).catch(() => {
      clearTimeout(timer)
      resolve(fallback)
    })
  })
}

/**
 * 发请求前的最后一道闸：每条 assistant(tool_calls) 后面必须配齐 tool 消息。
 *
 * 为什么要有这道闸：协议要求「声明了几个调用，就必须有几条回执」，
 * 少一条整个请求就被 400 打回、run 当场中止。分支很多（收口、禁用、重复、取消），
 * 逐个补容易漏 —— 与其保证「每条分支都记得补」，不如在发出去之前统一检查一遍。
 *
 * 补的回执写的是「没有执行」，不是「执行成功」：宁可让它知道缺了，也不要骗它。
 */
export function ensureToolPairing(messages: ChatMessage[]): number {
  let repaired = 0
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role !== 'assistant' || !message.toolCalls?.length) continue

    const answered = new Set<string>()
    let next = index + 1
    while (next < messages.length && messages[next].role === 'tool') {
      answered.add((messages[next] as { toolCallId: string }).toolCallId)
      next += 1
    }

    const missing = message.toolCalls.filter((call) => !answered.has(call.id))
    if (!missing.length) continue

    const receipts = missing.map((call) => ({
      role: 'tool' as const,
      toolCallId: call.id,
      content: '（这个调用没有执行，也没有结果 —— 不要假设它成功）',
    }))
    messages.splice(next, 0, ...receipts)
    repaired += receipts.length
    index = next + receipts.length - 1
  }
  return repaired
}

/** 稳定的调用签名：同工具 + 同参数视为一次重复 */
const signatureOf = (name: string, args: Record<string, unknown>) => {
  const keys = Object.keys(args).sort()
  return `${name}|${keys.map((key) => `${key}=${JSON.stringify(args[key])}`).join('&')}`
}

/** 压缩时保留的开头与结尾：结论通常在后半段（exit 码、测试汇总、报错末行） */
const KEEP_HEAD = 160
const KEEP_TAIL = 360
const COMPACT_MARK = '（较早的结果已压缩'

/**
 * 把较早的工具结果压成「开头 + 结尾」。
 *
 * 每一步都会把整段历史重新发给模型；20 多次抓取之后，光「前面抓到的东西」
 * 就有几十万 token，而且每次重发。所以旧的必须压。
 *
 * 为什么不只留开头：工具输出的结论几乎都在末尾 —— `exit 0`、`12 passed`、
 * `Error: ...`。早先只留前 120 字，等于把噪声留下、把结论丢掉，
 * 模型只能凭印象下结论。现在两头都留，并标出原文多长（免得它以为这就是全部）。
 */
export function compactToolHistory(messages: ChatMessage[]): void {
  const indexes = messages.map((message, index) => (message.role === 'tool' ? index : -1)).filter((index) => index >= 0)
  if (indexes.length <= 8) return
  for (const index of indexes.slice(0, indexes.length - 8)) {
    const message = messages[index]
    if (message.role !== 'tool' || message.content.startsWith(COMPACT_MARK)) continue
    /* 短结果本来就不占地方，压了反而丢信息 */
    if (message.content.length <= KEEP_HEAD + KEEP_TAIL + 80) continue
    messages[index] = {
      ...message,
      content: [
        `${COMPACT_MARK}：原文 ${message.content.length} 字，只留开头和结尾）`,
        message.content.slice(0, KEEP_HEAD),
        '…',
        message.content.slice(-KEEP_TAIL),
      ].join('\n'),
    }
  }
}

export async function executeRun(
  registry: RunRegistry,
  runId: string,
  request: RunRequest,
  provider: ProviderRecord,
  apiKey: string,
  /* 注入点：测试用假模型驱动工具循环，生产用真实客户端 */
  client: ModelClient = openAICompatClient,
  /* 注入点：记忆端口。测试给内存实现，生产落 .data/memory */
  memory: MemoryPort = localMemory,
  /* 注入点：偏好候选提炼单独一个客户端。测试里主循环用脚本化假模型，
     两条流共用同一个实例会互相偷步数，所以必须能分开 */
  options: {
    candidateClient?: ModelClient
    depth?: boolean
    reviewClient?: ModelClient
    review?: boolean
    /** 测试用：把阈值调小，否则要跑几十轮才能覆盖收口分支 */
    limits?: { sameTool?: number; total?: number }
  } = {},
): Promise<void> {
  const run = registry.get(runId)
  if (!run) return
  const signal = run.controller.signal
  const startedAt = Date.now()

  const maxSteps = Math.max(1, request.budget?.maxSteps ?? DEFAULT_MAX_STEPS)
  const wallClock = Math.max(5_000, request.budget?.maxWallClockMs ?? DEFAULT_WALL_CLOCK)
  /* undefined / 0 都表示不设上限；显式给了正数才当硬上限 */
  const requestedTokens = request.budget?.maxTokens
  const tokenBudget = requestedTokens === undefined || requestedTokens === 0
    ? Number.POSITIVE_INFINITY
    : Math.max(2_000, requestedTokens)

  const workspaceDir = request.workspaceDir || process.cwd()
  /* 新建的工作区目录可能还没落盘：先建出来，否则地图与 list_dir 都会撞「目录不存在」 */
  await mkdir(workspaceDir, { recursive: true }).catch(() => {})

  /**
   * 技能库：每轮现扫一次工作区的 `.sagent/skills`。
   *
   * 为什么不放进全局 toolRegistry：技能是工作区级的，同一台机器上开着两个项目时，
   * 全局注册会让 A 项目的技能出现在 B 项目的工具表里。这里按 run 解析，天然隔离。
   */
  const skills = await createSkillLibrary(workspaceDir).catch(() => null)
  /**
   * 这一轮真的取到过的图片行。
   *
   * 模型有可能看完工具结果却一个都不贴（或者贴了自己编的），
   * 那时用户读到的是一段「这次真的取到了」然后什么都没有 —— 实测连续八轮如此。
   * 收尾时用它兜底：至少让图出现。
   */
  const deliveredImages: string[] = []
  const session = createSessionTrigger(request.goal)
  const { route } = session

  const ctx: ToolContext = {
    workspaceDir,
    fullAccess: Boolean(request.fullAccess),
    signal,
    /* 让工具能主动发事件：目前只有「提议开会/开工」用 */
    emit: (event) => {
      if (!session.accept(event.proposal.kind)) return false
      registry.emit(runId, event)
      return true
    },
    taskId: runId,
    onImages: (lines) => {
      for (const line of lines) {
        if (!deliveredImages.includes(line)) deliveredImages.push(line)
      }
    },
    /* 危险命令挂起等用户点确认；没人点就超时拒绝 */
    requestApproval: (input) => registry.requestApproval(runId, input),
  }

  registry.emit(runId, {
    type: 'task.started',
    taskId: runId,
    depth: 0,
    title: request.goal.slice(0, 40) || '对话',
  })

  /**
   * B1：用户说「记住：…」就当场写进画像，不等模型。
   *
   * 为什么不交给模型决定：这是用户明确下的指令，漏掉一次他就会觉得「说了也没用」。
   * 写在这一步还有一个好处：下面 digest 立刻读得到，同一轮就生效，不用等下一轮。
   */
  const explicitMemory = extractRemember(request.goal)
  if (explicitMemory) {
    /* 去重与「改口覆盖」都交给记忆策略：说「记住：改用 npm」时，旧的「用 pnpm」要失效 */
    const saved = await rememberFact(memory, {
      kind: 'profile',
      text: explicitMemory,
      workspaceId: request.workspaceId,
      source: request.runId,
    }).catch(() => null)

    /* 写失败就说写失败：这里发一句「已记住」而实际没写，比不记更糟 */
    if (saved) {
      registry.emit(runId, {
        type: 'memory.remembered',
        taskId: runId,
        kind: 'profile',
        text: explicitMemory,
        ...(saved.superseded ? { superseded: saved.superseded.text } : {}),
      })
    } else {
      registry.emit(runId, {
        type: 'task.note',
        taskId: runId,
        text: `没能写进长期记忆（存储不可写）：${explicitMemory}`,
      })
    }
  }

  /**
   * B2：顺手提炼偏好候选。
   *
   * 与主回答并发：候选不该让用户多等。结果在收尾前统一发（见 flushMemoryCandidates）——
   * 事件必须早于终态，终态之后注册表就不再收了。
   */
  const userTurns = request.history.filter((turn) => turn.role === 'user').length
  const sinceLast = Date.now() - (candidateAskedAt.get(request.conversationId) ?? 0)
  let candidateTask: Promise<string[]> | null = null
  if (!explicitMemory && userTurns >= 2 && sinceLast > CANDIDATE_COOLDOWN) {
    candidateAskedAt.set(request.conversationId, Date.now())
    if (candidateAskedAt.size > 500) candidateAskedAt.clear()
    candidateTask = proposeMemoryCandidates({
      turns: request.history,
      client: options.candidateClient ?? client,
      provider,
      apiKey,
      model: request.model,
      signal,
    }).catch(() => [])
  }

  /**
   * 收尾前把候选发出去。
   *
   * 最多等 2.5 秒：正常情况它早就回来了（主回答要跑好几秒），
   * 只有「答得比提炼还快」时才真的等 —— 那时候多等一会儿也比丢掉这条候选强。
   */
  const flushMemoryCandidates = async () => {
    if (!candidateTask) return
    const items = await withTimeout(candidateTask, 2500, [])
    if (!items.length) return
    const known = new Set((await memory.list('profile').catch(() => [])).map((entry) => entry.text))
    const fresh = items.filter((item) => !known.has(item))
    if (fresh.length) {
      registry.emit(runId, { type: 'memory.proposed', taskId: runId, items: fresh.map((text) => ({ text })) })
    }
  }

  /* 记忆：常驻一小段「我们之前做过什么」。预算按字符算，约 1200 tokens。
     带上这一轮的目标：项目事实多的时候按它挑相关的，而不是把全部塞进来 */
  const remembered = await memory.digest(request.workspaceId, 3000, request.goal).catch(() => '')

  /* 这条对话开过的会：结论要能在这里直接用，而不是让用户把纪要贴回来 */
  const meetings = await listMeetingBriefs(request.conversationId, 2).catch(() => [])

  /* 上下文：地图常驻 + 历史裁剪。裁剪要留痕，否则用户以为模型失忆 */
  const map = await buildWorkspaceMap(workspaceDir).catch(() => ({ text: '', files: 0, truncated: false }))
  const trimmed = trimHistory(request.history, 24_000)
  let historySummary = ''
  if (trimmed.dropped > 0) {
    /* 丢得多就先压成摘要再丢：直接丢会让模型突然不记得开头定过的约束 */
    if (trimmed.droppedChars >= SUMMARY_MIN_CHARS) {
      historySummary = await summarizeTurns({
        turns: trimmed.droppedTurns,
        client,
        provider,
        apiKey,
        model: request.model,
        signal,
      }).catch(() => '')
    }
    registry.emit(runId, {
      type: 'context.compacted',
      taskId: runId,
      dropped: trimmed.dropped,
      summary: historySummary
        ? `较早的 ${trimmed.dropped} 条（约 ${Math.round(trimmed.droppedChars / 1000)}k 字符）已压成摘要，没有直接丢`
        : `省略了 ${trimmed.dropped} 条较早消息（约 ${Math.round(trimmed.droppedChars / 1000)}k 字符）`,
    })
  }

  /* 用户贴的图：模型看不到像素，先用视觉模型讲清楚再拼进对话。
     同一张图按内容哈希缓存，反复提到只花一次钱。 */
  const described = new Map<string, string>()
  /* 返回描述与「没解析出来的 id」：静默丢掉等于告诉模型「用户没发图」，它会反问用户 */
  const describeIds = async (ids?: string[]): Promise<{ looks: string[]; missing: string[] }> => {
    const looks: string[] = []
    const missing: string[] = []
    for (const id of (ids ?? []).slice(0, 4)) {
      if (!described.has(id)) described.set(id, await describeImage(id, signal).catch(() => ''))
      const text = described.get(id) ?? ''
      if (text) looks.push(text)
      else missing.push(id)
    }
    return { looks, missing }
  }

  /** 把图片描述拼回消息；解析失败也要说清「图确实在」，并给出可重试的 id */
  const withLooks = (text: string, result: { looks: string[]; missing: string[] }): string => {
    const parts = [text]
    if (result.looks.length) {
      parts.push(`[这条消息附带的图片：${result.looks.map((item, index) => `图 ${index + 1}——${item}`).join('；')}]`)
    }
    if (result.missing.length) {
      parts.push(
        `[这条消息确实附带了 ${result.missing.length} 张图，但这次没能解析出画面（视觉模型不可用或图片损坏）。`
        + `不要说你没收到图片：用户确实发了。可以调用 look_at_image 带 id 再试一次，或请用户重发。id：${result.missing.join('、')}]`,
      )
    }
    return parts.join('\n\n')
  }

  const historyMessages: ChatMessage[] = []
  for (const turn of trimmed.turns) {
    historyMessages.push({
      role: turn.role,
      content: withLooks(turn.text, await describeIds(turn.images)),
    })
  }

  const goalLooks = withLooks('', await describeIds(request.images)).replace(/^\n+/, '')
  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: buildSystemPrompt({
        roleId: request.roleId,
        roleName: request.roleName,
        roleBrief: request.roleBrief,
        memory: remembered,
        skills: skills?.catalog(),
        meetings,
        historySummary,
        workspaceDir,
        map,
        fullAccess: Boolean(request.fullAccess),
        roster: request.roster,
      }) + `\n\n本轮路由参考：\n${session.hint}`,
    },
    ...historyMessages,
    {
      role: 'user',
      content: goalLooks ? `${request.goal}\n\n${goalLooks}` : request.goal,
    },
  ]

  const writes: string[] = []
  const seen = new Map<string, number>()

  /**
   * 技能提议：同一类只提一次。
   *
   * 一轮里「重复调用」可能命中好几次，但用户不需要被提醒三遍；
   * 事件照发（界面与日志要留痕），提示只递一次。
   */
  const proposed = new Set<SkillProposal['trigger']>()
  const proposeSkill = (proposal: SkillProposal | null): SkillProposal | null => {
    if (!proposal || proposed.has(proposal.trigger)) return null
    proposed.add(proposal.trigger)
    registry.emit(runId, { type: 'skill.proposed', taskId: runId, proposal })
    return proposal
  }

  /**
   * 把提议变成模型能执行的一句话。
   *
   * 分两种：用户自己说要「做成工具」时，这一轮的交付物就是技能本身，再问一遍是废话；
   * 其余三条线是检测出来的，判断错了代价大，所以只递话、让模型去问用户。
   */
  const skillHint = (proposal: SkillProposal) => proposal.trigger === 'user-intent'
    ? [
      `（系统提示：用户已经明确要求把它做成技能 —— ${proposal.reason}。`,
      '这一轮的交付物是技能本身，不是这一次的结果：先做一遍拿到正确做法，',
      '再调 create_skill 写成 run.mjs（含 selftest），入库后用 skill__<名字> 真跑一次验证。',
      '只把这次做完就收尾，等于没完成要求；也不要再问一遍「要不要做成技能」。）',
    ].join('')
    : [
      `（系统提示：${proposal.reason}。`,
      '如果这一轮确实要把这套步骤再做一遍，先问用户要不要做成技能、以后直接用；',
      '用户同意后再调 create_skill。不要自己直接建，也不要把一次性的事说成长期能力。）',
    ].join('')

  /**
   * 用户一开口就带着「做成工具 / 每天 / 批量」时，先把话递到模型面前。
   *
   * 放在这里而不是提示词里：它是这一轮的事实（用户刚说了什么），不是长期规则。
   */
  const intent = proposeSkill(detectIntentTrigger(request.goal))
  if (intent) messages.push({ role: 'user', content: skillHint(intent) })

  /**
   * E2：要动手的多步任务，先要一份计划。
   *
   * 写在 user 消息里而不是 system 里：system 里那条规则会被后面几十行规则稀释，
   * 而这是「这一轮」的要求。简单问答不触发 —— 每个问题都来一段计划，比答得快更烦。
   */
  const mode: 'fast' | 'deep' = request.depth === 'fast' ? 'fast' : 'deep'
  const depth = options.depth !== false && mode === 'deep'
  const maxSameTool = options.limits?.sameTool ?? MAX_SAME_TOOL
  const maxToolCalls = options.limits?.total ?? MAX_TOOL_CALLS
  /* G2：深度模式默认换推理模型（provider 没配就还是原来那个） */
  const model = modelForDepth(provider, request.model, mode)
  if (model !== request.model) {
    registry.emit(runId, { type: 'task.note', taskId: runId, text: `深度模式：${request.model} → ${model}` })
  }
  if (depth && needsPlan(request.goal)) messages.push({ role: 'user', content: PLAN_HINT })

  /* 同一轮里各工具调了几次：参数不同也算「同一个策略在重复」 */
  let toolCalls = 0
  /* 当前这一步调了几次：跨步累计的 toolCalls 不能用来判断「这一步有没有干活」 */
  let stepToolCalls = 0
  /* 连续失败几次：连着五次说明「换个参数再试」已经没用了，得换做法 */
  let failStreak = 0
  /**
   * 连续「确定性失败」几次。
   *
   * 404 / 0 字节 / 文件不存在 / 格式不支持，这类错误改参数重试一百次也一样，
   * 等五次才收口是在原地烧步数。两次就提醒换路；超时、429、5xx 这类瞬态错误
   * 仍走 failStreak 的五次，不然网络抖一下就被迫改方案。
   */
  let permanentStreak = 0
  /* 步数过半还没产出：提醒它先做最小闭环，别继续扩大探测范围 */
  let progressNudged = false
  const perTool = new Map<string, number>()
  /* E3：改与验的先后关系。用序号比时间戳省事，也不受时钟精度影响 */
  let toolSeq = 0
  let lastWriteSeq = 0
  let lastVerifySeq = 0
  let verifyNudged = false
  /* F3：自查只做一次，且只在真的动过文件时做 */
  let reviewed = false
  /* 说做了却没做：只纠正一次 */
  let claimChecked = false
  /* 把工具标记写进正文：只提示它重来一次，避免和它来回拉扯 */
  let markupRetried = false
  /* 被拦过就算「这段结论没证据」：不写进长期记忆，免得假结论越传越远 */
  let claimBlocked = false
  /**
   * 收口时要说的话。
   *
   * 不能当场插进消息里：那条消息会落在 assistant(tool_calls) 与 tool 结果之间，
   * 下一次请求就是 400。先记下来，等这一轮所有 tool 回执都补齐了再说。
   */
  let stopNote: string | null = null
  /* 这一轮做过的动作（给自查用）：`read_file src/a.ts` 这种 */
  const actions: string[] = []
  /* 这一轮说过的「已完成」的话：用来和后面的工具结果对账（自相矛盾检测） */
  const claims: string[] = []
  /* 这一轮真的写过哪些文件：收尾时把临时脚本归拢走 */
  const createdPaths: string[] = []
  /**
   * 证据台账：这一轮所有工具输出的拼接。
   *
   * 用途只有一个 —— 回答里出现的「量出来的数字」必须能在这里找到。
   * 只留 20 万字符：够核对，不至于把内存和比较成本拖垮。
   */
  let evidence = ''

  /**
   * 这一轮真正可用的工具 = 内置 + MCP + 已入库技能 + create_skill。
   *
   * 每步现算：create_skill 入库后会 refresh()，下一步就能看到新工具，
   * 不用重开会话，也不用重启进程。
   */
  const availableTools = (): Tool[] => {
    const list: Tool[] = [...toolRegistry.values()]
    if (!skills) return list
    list.push(...skills.tools())
    /* 只读模式下 create_skill 必然失败，别摆出来浪费一步 */
    if (request.fullAccess) list.push(skills.createTool())
    return list
  }

  /* 到达上限后不再「判失败」，而是关掉工具、逼它收口给结论 */
  let closing = false
  let stepLimit = maxSteps
  /* 第 10 次还换不出结果，就把它从工具表里摘掉：光靠提示它不会换 */
  const banned = new Set<string>()
  let spentTokens = 0
  let spentChars = 0

  const elapsed = () => Date.now() - startedAt
  const overBudget = () =>
    elapsed() > wallClock ||
    spentTokens > tokenBudget ||
    Math.ceil(spentChars / 2.5) > tokenBudget

  /* 报错要说清是哪条超了、现在多少、上限多少。
     之前把「62s / 212665 tokens」并排一放，看不出是时间还是用量超限。 */
  const budgetReason = () => {
    const seconds = Math.round(elapsed() / 1000)
    if (elapsed() > wallClock) {
      return `超出时间预算：已跑 ${seconds}s，上限 ${Math.round(wallClock / 1000)}s`
    }
    const used = Math.max(spentTokens, Math.ceil(spentChars / 2.5))
    const hint = used > tokenBudget
      ? '。读大文件、多轮工具调用都会累积，可以缩小任务范围或分几次做'
      : ''
    return `超出 token 预算：已用 ${used.toLocaleString('en-US')} / 上限 ${tokenBudget.toLocaleString('en-US')}${hint}`
  }

  try {
    for (let step = 0; step < stepLimit; step++) {
      /* 这一步调了几次工具：判断「说做了」有没有证据，只看这一步 */
      stepToolCalls = 0
      if (overBudget()) {
        registry.fail(runId, 'timeout', `${budgetReason()}，已中止`)
        return
      }

      let text = ''
      /* 同一轮里第一段文字才加分隔：上一轮说完「我去查一下」，下一轮接着说「查到了」，
         中间必须断开，否则界面上会粘成一大段，读起来像在自言自语 */
      let roundStarted = false
      let reason: 'stop' | 'tool_calls' | 'length' | 'unknown' = 'stop'
      const pending = new Map<number, ToolCall>()
      /* 这一轮要补的话：必须等本轮的 tool 结果全部回填完再发，
         否则 user 消息会夹在 assistant(tool_calls) 与 tool 之间，破坏调用配对 */
      const hints: string[] = []
      const flushHints = () => {
        for (const hint of hints) messages.push({ role: 'user', content: hint })
        hints.length = 0
      }

      /* 这一轮的工具表只算一次：发给模型的声明和真正派发的实现必须是同一份，
         分两次算会出现「模型看得见、点下去却未知工具」 */
      const stepTools = availableTools()
      const toolByName = new Map(stepTools.map((tool) => [tool.name, tool]))

      /* 发出去之前先自查一遍配对：任何一条分支漏了回执，都在这里补上 */
      const repaired = ensureToolPairing(messages)
      if (repaired) {
        registry.emit(runId, {
          type: 'task.note',
          taskId: runId,
          text: `补了 ${repaired} 条工具回执（消息序列有缺口，已按协议修正）`,
        })
      }

      /* 这一轮的正文里是否出现过原生工具标记（见下面的分支说明） */
      let markup = false
      /**
       * 还没决定发不发出去的尾巴。
       *
       * 标记是按 token 流出来的：`<` 和 `｜` 常常落在**两个分片**里。
       * 早先按单个分片判断 `includes('<｜')`，永远判不中 —— 屏幕上那串乱码就是这么漏过去的。
       * 所以尾巴留一个字符，等下一片拼起来再看。
       */
      let held = ''
      /* 过滤是给界面看的；解析要原文 —— 标记就是被过滤掉的那部分 */
      let rawText = ''
      const emitPiece = (piece: string) => {
        if (!piece) return
        /* 只发给界面：这一轮的正文不带上空行，历史消息本来就是分开的 */
        if (!roundStarted && step > 0) {
          registry.emit(runId, { type: 'text.delta', taskId: runId, text: '\n\n', round: step })
        }
        roundStarted = true
        text += piece
        spentChars += piece.length
        registry.emit(runId, { type: 'text.delta', taskId: runId, text: piece, round: step })
      }
      for await (const chunk of client.stream({
        baseUrl: provider.baseUrl,
        apiKey,
        /* 主回答用解析后的模型（深度模式下可能是推理模型）；
           摘要、偏好提炼、自查这些旁路调用仍用 request.model —— 它们要的是快 */
        model,
        messages,
        /**
         * 工具**永远声明**。这一行以前是 `closing ? undefined : ...`。
         *
         * 实测（2026-12-11，真实 API 三组对照）：撤掉声明或 tool_choice=none 时，
         * 模型不会停手，而是把原生调用标记当正文写出来，既没执行、又变成用户眼里的乱码；
         * 声明保留、只在文字上要求收口时，它照常给结论（0 次调用）。
         * 也就是说「撤声明」不是关掉能力，而是把它推向退化路径 —— 收口靠文字和步数上限，不靠撤工具。
         */
        tools: stepTools.filter((tool) => !banned.has(tool.name)).map(schemaOf),
        signal,
      })) {
        if (chunk.type === 'text') {
          rawText += chunk.text
          if (markup) continue
          let piece = held + chunk.text
          held = ''
          /**
           * 模型有时会把它**原生的工具标记**当正文吐出来：`<｜｜DSML｜｜ calls>` 这一串
           * 既不会被执行，也不该出现在屏幕上。触发条件几乎只有一个 —— 这一轮没有
           * 声明工具，但它仍想调（历史里刚刚调过、提示词里也写着能用）。
           *
           * 处理：一旦看见标记起点，就把这一轮剩下的正文全部丢掉，并且不写回历史 ——
           * 留着只会让下一轮继续模仿这个格式。
           */
          const at = piece.indexOf('<｜')
          if (at >= 0) {
            markup = true
            emitPiece(piece.slice(0, at))
            registry.emit(runId, {
              type: 'task.note', taskId: runId,
              text: '这一轮把工具标记写进了正文，但没有可执行的调用，已隐藏；要它动手请让它重新调工具',
            })
            continue
          }
          /* 尾巴可能是标记的前半截（`<`），留到下一片再判 */
          if (piece.endsWith('<')) {
            held = '<'
            piece = piece.slice(0, -1)
          }
          emitPiece(piece)
        } else if (chunk.type === 'tool_call') {
          const current = pending.get(chunk.index) ?? { id: '', name: '', args: '' }
          pending.set(chunk.index, {
            id: chunk.id ?? current.id,
            name: chunk.name ?? current.name,
            args: current.args + (chunk.argsDelta ?? ''),
          })
        } else if (chunk.type === 'usage') {
          spentTokens += chunk.inputTokens + chunk.outputTokens
        } else if (chunk.type === 'done') {
          reason = chunk.reason
        }
      }

      /* 尾巴里留着的那个 '<' 是正文本身（后面没跟 ｜），补发出去 */
      if (held && !markup) emitPiece(held)

      const calls = [...pending.values()]
        .filter((call) => call.name)
        /* 有的厂商只在第一个分片给 id，后面不给；空 id 会让 tool 消息配不上，
           下一轮直接被 API 拒掉，所以这里兜一个稳定的 id */
        .map((call, index) => ({ ...call, id: call.id || `call_${step}_${index}` }))

      /**
       * 兜底：没给出结构化调用，但正文里有原生标记 —— **还原成调用去执行**，而不是删掉重问。
       *
       * 为什么值得这么做：那串标记里工具名和参数是完整的（用真实的失败记录验证过：
       * `read_file liuyao/index.html offset=226 limit=80` 能一字不差地还原）。丢掉它
       * 等于让模型白说一轮、再花钱重问；执行它则这一步真的做成了。
       *
       * 收口轮不还原：那一轮的目标就是「不要再调工具」，还原等于把它又推回循环里。
       */
      const recovered = markup && !calls.length && !closing ? parseDsmlCalls(rawText) : []
      const effective = calls.length
        ? calls
        : recovered.map((call, index) => ({ id: `dsml_${step}_${index}`, name: call.name, args: call.args }))
      if (recovered.length) {
        registry.emit(runId, {
          type: 'task.note', taskId: runId,
          text: `模型把 ${recovered.length} 个调用写成了文本标记，已还原并执行：${recovered.map((call) => call.name).join('、')}`,
        })
      }

      /**
       * 它把工具标记写进了正文，却一个调用都没发出来 —— 这一轮等于「说要动手，实际没动手」。
       * 直接当答案交出去，用户就会被一段空话骗过去。给它一次重来的机会：
       * 只把前面那段正常的正文写回历史（标记已经滤掉），再明确告诉它这一轮能不能用工具。
       *
       * 收口轮也要重来：那一轮本来就不给工具，模型最容易把调用写成标记，
       * 结果就是「收口收出一段乱码」。宁可多问一次，也别交一段空的或乱的。
       */
      if (markup && !effective.length && !markupRetried && step + 1 < stepLimit) {
        markupRetried = true
        stepLimit = Math.max(stepLimit, step + 2)
        registry.emit(runId, { type: 'text.retract', taskId: runId, round: step })
        messages.push({ role: 'assistant', content: text })
        messages.push({
          role: 'user',
          content: closing
            ? '这一轮没有工具可用，不要写任何调用标记。用已经拿到的信息直接给结论：做到了什么、卡在哪、下一步怎么做。'
            : '刚才那段结尾把工具调用写成了文本标记，没有真正执行。工具是可用的：需要读文件或跑命令就直接调用；不需要就正常回答，但不要写任何标记。',
        })
        continue
      }

      if (!effective.length) {
        /* 被输出上限截断时不装作完整：这一轮正文是半截，用户需要知道 */
        if (reason === 'length') {
          registry.emit(runId, { type: 'task.note', taskId: runId, text: '这一轮触到输出上限被截断，正文可能不完整' })
        }
        /**
         * E3：它要收尾了，但改过的文件一次都没验。
         *
         * 卡在「收尾」这一刻而不是写完就提醒：模型写完文件后常常紧接着就去读/跑，
         * 那时候提醒是噪音；只有「打算就这么答完」才值得打断一次。
         * 只打断一次 —— 第二次还不验，说明它确实验不了，让它自己写「未验证」。
         */
        if (depth && !closing && writes.length && lastWriteSeq > lastVerifySeq && !verifyNudged) {
          verifyNudged = true
          /* 这一稿要被打回重写：告诉界面把它降级，别当成交付留在正文里 */
          registry.emit(runId, {
            type: 'task.note', taskId: runId,
            text: `改了 ${writes.length} 处文件但没有验证，要求回读后再交付`,
          })
          registry.emit(runId, { type: 'text.retract', taskId: runId, round: step })
          stepLimit = Math.max(stepLimit, step + 1)
          messages.push({ role: 'assistant', content: text })
          messages.push({ role: 'user', content: verifyHint(writes.length) })
          continue
        }

        /**
         * F3：交付前自查。只查「没验就下结论 / 漏了要求 / 绕了远路」三类。
         *
         * 为什么值得多花一次调用：模型看不出自己的偏差（同一个上下文里它会为结论找理由），
         * 换一次调用、只给「要求 + 动作 + 回答」，反而更容易发现缺口。
         * 只在动过文件时做 —— 纯问答没有「做没做完」这回事，查了也是空转。
         */
        if (depth && options.review !== false && writes.length && !reviewed) {
          reviewed = true
          const issues = await reviewAnswer({
            client: options.reviewClient ?? client,
            provider,
            apiKey,
            model: request.model,
            goal: request.goal,
            answer: text,
            actions,
            signal,
          }).catch(() => [])
          if (issues.length) {
            registry.emit(runId, {
              type: 'task.note', taskId: runId,
              text: `交付前自查打回重写：${issues.length} 处 —— ${issues.join('；')}`,
            })
            registry.emit(runId, { type: 'text.retract', taskId: runId, round: step })
            stepLimit = Math.max(stepLimit, step + 1)
            messages.push({ role: 'assistant', content: text })
            messages.push({ role: 'user', content: reviewHint(issues) })
            continue
          }
        }

        /**
         * 说做了却没做：这一轮没有改动任何文件，回答里却有「已建 / 已删除 / 下载完成」。
         *
         * 为什么要拦：模型在「要交一份报告」的压力下，会把「应该发生的结果」写成
         * 「已经发生」，而且写得比真的做完还详细。它自己看不出问题 ——
         * 同一个上下文里，它的「记忆」就是它自己编的那套。
         * 有具体路径的，直接查磁盘；没路径的，看这一轮有没有调过工具。
         */
        if (!closing && !claimChecked) {
          const why = await unsupportedClaim(text, stepToolCalls, evidence + `\n${request.goal}`).catch(() => null)
          if (why) {
            /* 拦下来要说一声：用户看得见「这句没证据」，才不会被一段漂亮报告骗过去 */
            claimBlocked = true
            claimChecked = true
            registry.emit(runId, { type: 'task.note', taskId: runId, text: `拦住一句没证据的完成声明：${why}` })
            registry.emit(runId, { type: 'text.retract', taskId: runId, round: step })
            stepLimit = Math.max(stepLimit, step + 1)
            messages.push({ role: 'assistant', content: text })
            messages.push({ role: 'user', content: claimHint(why) })
            continue
          }
        }

        /* 正文里可能引用了磁盘上不存在的图片（模型没调工具时照着编）。
           流式已经发出去了，这里核对后发一次整段替换，别让用户对着破图猜。 */
        let safe = await dropMissingImageRefs(text).catch(() => ({ text, dropped: [] as string[] }))

        /* 兜底：这一轮确实取到过图，但正文里一个有效地址都没有 ——
           不管是写了 [图] 占位、还是自己编了地址被上面清掉，都不该让用户空手而归。
           补在末尾，并且明确标出这是「图在这里」，不是替他写正文。 */
        safe = { text: appendDeliveredImages(safe.text, deliveredImages), dropped: safe.dropped }

        if (safe.text !== text) {
          registry.emit(runId, { type: 'text.replace', taskId: runId, text: safe.text, dropped: safe.dropped.length, round: step })
        }

        /* 收尾前把这一轮自己留下的调试脚本、日志归拢到 .sagent/scratch/：
           用户的工作区里应该只剩交付物 */
        const moved = await tidyScratch(request.workspaceDir, runId, createdPaths, safe.text).catch(() => [])
        if (moved.length) {
          registry.emit(runId, {
            type: 'task.note',
            taskId: runId,
            text: `把 ${moved.length} 个临时文件收进了 .sagent/scratch/${runId}/（${moved.slice(0, 4).join('、')}${moved.length > 4 ? ' 等' : ''}）`,
          })
        }

        /* 终态之前把偏好候选发掉：之后注册表就不收事件了 */
        await flushMemoryCandidates()

        /* F2：改过东西就把「改了几处、验没验」摆出来 —— 用户不必自己数，
           也免得模型在正文里含糊其辞时没人对账 */
        if (writes.length) {
          registry.emit(runId, {
            type: 'task.note',
            taskId: runId,
            text: `改了 ${writes.length} 处文件，${lastVerifySeq > lastWriteSeq ? '之后验证过' : '没有验证'}`,
          })
        }

        registry.finish(runId, {
          type: 'success',
          result: {
            taskId: runId,
            status: 'done',
            summary: safe.text || '（模型没有返回内容）',
            artifacts: [],
            evidence: [],
            criteria: [
              { id: 'answer', met: Boolean(safe.text) },
              /* 验收条件进结果：G3 的评测要能算出「验证覆盖率」，不能只看正文说得好听 */
              ...(writes.length
                ? [{ id: 'verified', met: lastVerifySeq > lastWriteSeq, note: lastVerifySeq > lastWriteSeq ? '改完回读过或跑过命令' : '改了但没有验证' }]
                : []),
            ],
            risks: [],
            spend: { tokens: spentTokens, ms: elapsed() },
          },
        })
        /* 被判定没证据的回答不进记忆：错结论一旦落盘，下一轮就会当事实引用 */
        void rememberWork(memory, request, writes, claimBlocked ? '（这轮回答缺少工具证据，未记录结论）' : safe.text, 'success')
        return
      }

      if (text.trim()) claims.push(text)
      messages.push({ role: 'assistant', content: text, toolCalls: calls })

      /* 已经进入收口轮还想要工具（模型不听话 / 走到这里说明没有工具可用）：
         直接用现有文字结束，绝不再续命 —— 否则会在这里转不出去 */
      if (closing) {
        const finalText = text.trim() || '工具调用次数已达上限，这一步没能完成。建议缩小范围，或换一种方式（找图直接用 fetch_images）再试。'
        await flushMemoryCandidates()
        registry.finish(runId, {
          type: 'success',
          result: {
            taskId: runId,
            status: 'done',
            summary: finalText,
            artifacts: [],
            evidence: [],
            criteria: [{ id: 'answer', met: Boolean(text.trim()) }],
            risks: ['工具调用已达上限，已强制收口'],
            spend: { tokens: spentTokens, ms: elapsed() },
          },
        })
        void rememberWork(memory, request, writes, finalText, 'success')
        return
      }

      const ordered = [...effective].sort((left, right) => Number(right.name === 'propose_session') - Number(left.name === 'propose_session'))
      const proposing = calls.some((call) => call.name === 'propose_session')
      for (const [index, call] of ordered.entries()) {
        const args = parseArgs(call.args)
        toolCalls += 1
        const used = (perTool.get(call.name) ?? 0) + 1
        perTool.set(call.name, used)

        /* 具体参数可以变，策略没变就是打转：不再判失败，而是关掉工具逼它收口 */
        if (used > maxSameTool || toolCalls > maxToolCalls) {
          const reason = used > maxSameTool
            ? `${call.name} 已经试了 ${used - 1} 次还没结果`
            : `工具调用超过 ${maxToolCalls} 次`
          closing = true
          /* 给「收口那一轮」留一步，不要刚好卡在步数上限上 */
          stepLimit = Math.max(stepLimit, step + 2)
          registry.emit(runId, {
            type: 'task.note',
            taskId: runId,
            text: `${reason}，改为收口：不再调工具，用已有信息给结论`,
          })
          /**
           * 关键：assistant 消息里已经声明了这些 tool_calls，就必须**逐个回执**。
           *
           * 早先这里是直接 break + 插一条 user 提示，结果下一轮请求里
           * 「assistant(tool_calls) 后面没有配齐 tool 消息」，API 直接 400，
           * 整个 run 就此中止（用户看到的是「运行中止：HTTP 400」）。
           * 停止也要按协议停：先给每个没执行的调用补一条回执，再说「停下来」。
           */
          for (const rest of effective.slice(index)) {
            messages.push({
              role: 'tool',
              toolCallId: rest.id,
              content: '（已停止：本轮不再执行这个调用，改用已有信息给结论）',
            })
          }
          stopNote = `停下来：${reason}。不要再调用任何工具，也不要说「我再试一次」。用已经拿到的信息回答：做到了什么、卡在哪、建议用户下一步怎么做（例如换关键词、直接给链接、或改用 fetch_images）。`
          break
        }
        /**
         * 这里原来有一条「用满 25 次就把工具从列表里移除」的规则。
         *
         * 删掉了：它按次数判断，而次数不说明任何问题 —— 批量任务里同一个工具用几十次很正常。
         * 真打转由下面两条负责：同参数三次、连续五次失败。按次数禁工具只会让正常任务
         * 在快跑通的时候突然失去工具。
         */

        const signature = signatureOf(call.name, args)
        const repeats = (seen.get(signature) ?? 0) + 1
        seen.set(signature, repeats)

        /* 第 2 次是最后的窗口：第 3 次就判打转、直接收口了 */
        if (repeats === 2) {
          const again = proposeSkill(detectRepeatTrigger({
            tool: call.name,
            repeats,
            sample: describeCall(call.name, args),
          }))
          if (again) hints.push(skillHint(again))
        }

        if (repeats >= STUCK_THRESHOLD) {
          closing = true
          stepLimit = Math.max(stepLimit, step + 2)
          registry.emit(runId, {
            type: 'task.note',
            taskId: runId,
            text: `「${describeCall(call.name, args)}」已经用同样的参数试了 ${repeats} 次，改为收口：不再调工具，用已有信息给结论`,
          })
          /* 和上面的收口一样：先给没执行的调用补回执，再说话 */
          for (const rest of effective.slice(index)) {
            messages.push({
              role: 'tool',
              toolCallId: rest.id,
              content: '（已停止：本轮不再执行这个调用，改用已有信息给结论）',
            })
          }
          stopNote = `停下来：${describeCall(call.name, args)} 已经用同样参数试了 ${repeats} 次，不会有新结果。不要再调用任何工具，用现有信息回答：做到了什么、卡在哪、建议用户下一步怎么做。`
          break
        }

        const tool = toolByName.get(call.name)
        const callStarted = Date.now()
        const callId = call.id || `${call.name}-${callStarted}`

        registry.emit(runId, {
          type: 'tool.call',
          taskId: runId,
          callId,
          tool: call.name,
          text: describeCall(call.name, args),
          target: typeof args.path === 'string' ? args.path : typeof args.url === 'string' ? args.url : undefined,
        })

        const result = tool?.needsWrite && (session.proposed || proposing || route === 'meeting' || route === 'workflow')
          ? { ok: false, content: '先等待用户确认会话方式，当前不会执行写入操作。' }
          : tool
          ? await tool.run(args, ctx).catch((error: unknown) => ({
            ok: false,
            content: error instanceof Error ? error.message : String(error),
          }))
          : { ok: false, content: `未知工具：${call.name}` }

        registry.emit(runId, {
          type: 'tool.result',
          taskId: runId,
          callId,
          ok: result.ok,
          summary: result.ok ? '完成' : '失败',
          detail: result.content.slice(0, 400),
          durationMs: Date.now() - callStarted,
        })

        toolSeq += 1
        stepToolCalls += 1
        actions.push(describeCall(call.name, args))
        /* 跑命令也算验：它至少产出了可观察的结果（exit 码、测试输出） */
        if (result.ok && (call.name === 'read_file' || call.name === 'run_command' || call.name === 'run_script')) lastVerifySeq = toolSeq
        if (result.ok && WRITE_TOOLS.has(call.name)) {
          const where = typeof args.path === 'string' ? args.path : describeCall(call.name, args)
          writes.push(String(where).slice(0, 60))
          /* 单独留一份原始路径：收尾归拢临时文件要用真的路径，不能用截断后的 */
          if (typeof args.path === 'string') createdPaths.push(args.path)
          lastWriteSeq = toolSeq
        }

        /* 工具返回进上下文前先截断：一轮任务会累积十几条，每条 8k 字符很快就烧掉预算 */
        const steer = used === STEER_AT
          ? `\n\n（提示：${call.name} 已调用 ${used} 次。先判断现有信息够不够 —— 找图请改用 fetch_images，不要继续抓页面。）`
          : ''
        const payload = `${result.content.slice(0, 6000)}${steer}`
        spentChars += payload.length
        if (evidence.length < 200_000) evidence += `\n${result.content.slice(0, 4000)}`

        /**
         * 连续失败：改参数重试是本能，但连着五次失败通常意味着「方向错了」。
         * 这时候再让它试第六次，就是在原地烧步数。
         */
        /**
         * 连续失败：改参数重试是本能，但要分两种。
         *
         * 404 / 0 字节 / 文件不存在 / 格式不支持是「确定性失败」——再试也一样，
         * 两次就喊停，别等五次把步数烧光。超时、429、5xx 是瞬态，仍给五次，
         * 不然网络抖一下就被迫改方案。
         */
        const PERMANENT_FAIL = /HTTP (400|401|403|404|405|410|451)\b|返回 0 字节|0 字节|ENOENT|no such file|not found|不存在|找不到|unsupported media/i
        if (result.ok) {
          failStreak = 0
          permanentStreak = 0
        } else {
          failStreak += 1
          permanentStreak = PERMANENT_FAIL.test(result.content) ? permanentStreak + 1 : 0

          if (permanentStreak >= 2) {
            permanentStreak = 0
            failStreak = 0
            hints.push(
              '（连续 2 次遇到「改参数也没用」的错误：404 / 0 字节 / 文件不存在 / 格式不支持。这不是重试能解决的 —— 立刻换源或换做法，不要在同一路径上继续试。）',
            )
          } else if (failStreak >= 5) {
            failStreak = 0
            hints.push(
              '（连续 5 次工具调用都失败了。不要再改参数重试 —— 先用一句话说清卡在哪、已经确认了什么，然后换一个根本不同的做法（换工具、换入口、或者先只做通一条）。）',
            )
          }
        }

        /**
         * 自相矛盾检测：前面说「已建好 / 已写好」，这里的工具却说找不到。
         *
         * 这种矛盾模型自己看不见 —— 它只记得自己说过什么，不记得工具说过什么。
         * 不拦它，它会顺着「已经建好了」继续往下写，错得越来越远。
         */
        if (!result.ok && /ENOENT|no such file|不存在|找不到/i.test(result.content)) {
          const target = typeof args.path === 'string' ? args.path : ''
          const bragged = target && claims.some((claim) => claim.includes(target) && ACTION_CLAIM.test(claim))
          if (bragged) {
            hints.push(`（你前面说「${target}」已经建好/写好了，但刚才的工具说它不存在。先查清实际状态，不要假设它存在，也不要接着往下做。）`)
          }
        }
        messages.push({ role: 'tool', toolCallId: call.id, content: payload })
        compactToolHistory(messages)
      }

      /**
       * 步数过半还没产出任何文件：说明它在「探测」里打转，而不是在「交付」。
       * 这个提醒比步数上限来得早，还留得下时间把最小闭环做完。
       */
      if (depth && !progressNudged && writes.length === 0 && step === Math.floor(stepLimit * 0.6)) {
        progressNudged = true
        hints.push('（已经用掉六成步数，还没产出任何文件。先让最小的一条端到端跑通 —— 拿到一个真实结果，再谈覆盖面。）')
      }

      /* 本轮的 tool 结果都回填完了，这时才补提示：位置错了会破坏调用配对 */
      flushHints()
      /* 收口的话排在最后：此时所有 tool 回执都齐了，插 user 才是安全的 */
      if (stopNote) {
        messages.push({ role: 'user', content: stopNote })
        stopNote = null
      }

      /* 进入收口轮：下一轮不带工具，只让它把话说完 */
      if (closing) continue
    }

    /* 到顶不等于失败得不明不白：先说清「已经做完的不会回滚」，
       再让 run.finished 带上原因（界面会追加一行说明） */
    const capReason = closing
      ? '工具调用已达上限，未能收口'
      : `用满 ${maxSteps} 个工具步骤上限，任务可能没做完；已完成的写入保留`
    registry.emit(runId, {
      type: 'task.note',
      taskId: runId,
      text: closing ? '工具调用已达上限，改为收口：用已有信息给结论' : `已用满 ${maxSteps} 个工具步骤，先停在这里。已经写入的文件保留。`,
    })
    void rememberWork(memory, request, writes, '', 'step-limit')
    if (closing) {
      await flushMemoryCandidates()
      registry.finish(runId, {
        type: 'success',
        result: {
          taskId: runId,
          status: 'done',
          summary: '工具调用次数已达上限，这一步没能完成。建议缩小范围，或换一种方式（找图直接用 fetch_images）再试。',
          artifacts: [],
          evidence: [],
          criteria: [{ id: 'answer', met: false }],
          risks: [capReason],
          spend: { tokens: spentTokens, ms: elapsed() },
        },
      })
      return
    }
    registry.fail(runId, 'internal', capReason)
  } catch (error) {
    if (signal.aborted) {
      registry.finish(runId, { type: 'cancelled', reason: '用户停止' })
      return
    }
    if (error instanceof ModelError) {
      registry.fail(runId, error.code, scrub(error.message))
      return
    }
    registry.fail(runId, 'internal', scrub(error instanceof Error ? error.message : String(error)))
  }
}
