import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { HostDecision, MeetingKind } from '../../shared/protocol.ts'
import { seatIdentity } from '../identity.ts'

/**
 * 会议的提示词与解析：全是纯函数，可以离线断言，不碰网络也不碰状态。
 *
 * 这里集中了会议「说什么」的部分。改话术、改解析规则、调温度常量都在这个文件，
 * 不会碰到状态机和存储。
 */

export const KIND_LABEL: Record<MeetingKind, string> = {
  review: '评审',
  debate: '辩论',
  decision: '抉择',
  brainstorm: '发散',
  planning: '规划',
}

/**
 * 座位发言的要求，按会议类型切换 —— 辩论和评审该说的话完全不一样。
 *
 * 辩论这条是重写的：原来只有一句「明确立场、攻击最弱一环」，
 * 实测六轮下来像两篇同题论文互相评审 —— 每轮都开新战场，谁也不接招，
 * 每人每轮还主动写一段「我最不确定的是……」。真实赛制不长这样。
 */
const KIND_SEAT: Record<MeetingKind, string> = {
  review: '这是评审：指出具体问题、影响、以及怎么改。不要只说「有风险」而不说在哪一行、什么条件下会触发。',
  debate: [
    '这是辩论赛，不是同题论文互评。四条硬规矩：',
    '1. **先接招，再出招**。开头必须先回应对方上一轮最狠的那一击（「你说 X，我的回答是……」）。',
    '   没有正面回应就开始讲自己的新论点，等于回避 —— 这种发言在赛场上是要被扣分的。',
    '2. **明确你的立场，不要两边都说好话**。你的任务是让己方立场站得住，不是给出一份平衡的综述。',
    '3. **压到 400 字以内**。陈词只有三分钟，不是写论文。宁可少讲一个点，也要把最狠的那个讲透。',
    '4. **一次只打一个点**。挑对方最弱的一环打穿，不要一口气列五个质疑 —— 那样每个都不痛。',
    '',
    '关于示弱：「我不确定的是……」只在被对方直接命中、且你确实无法反驳时才写。',
    '除此之外不要主动交代自己的弱点 —— 那等于开局就把刀递给对手。',
  ].join('\n'),
  decision: '这是抉择：给出你推荐的选项、理由，以及「什么情况下你会改变推荐」。不要列完优缺点就不选。',
  brainstorm: '这是发散：多给想法，先不评判对错，但每条要能落地。不要重复别人已经说过的。',
  planning: '这是规划：给步骤、依赖关系、以及最容易卡住的地方。不要写「先做 A 再做 B」这种没有信息量的排序。',
}

/** 结论的结构，按会议类型切换 */
const KIND_CONCLUDE: Record<MeetingKind, string> = {
  review: '按「必须改 / 建议改 / 可以不改」三档分组，每条一句话。',
  debate: [
    '分四段写：',
    '**判定** — 正方 / 反方 / 平局，一句话说明赢在哪：是论据更硬，还是把对方的框架拆掉了。',
    '**打分** — 论证完整性 / 回应质量 / 证据强度，每项 1–5 分，给双方各一行。',
    '  「回应质量」看的是有没有正面接住对方的攻击，不是看谁说得漂亮。',
    '**未决分歧** — 逐条写清双方各自最强的理由，以及「要什么证据才能判决」。不要假装一致。',
    '**最佳辩手** — 一个人，一句话理由。',
    '不要写「各有道理」「建议综合考虑」这类和稀泥的话：辩论就要判胜负，判错了下一场可以改。',
  ].join('\n'),
  decision: '先给推荐选项和一句话理由，再列其他选项为什么不选，最后写「什么情况下应该重新考虑」。',
  brainstorm: '按主题分组列想法，标注哪些现在就能做、哪些需要先验证。',
  planning: '按执行顺序给步骤，标出依赖和风险点。',
}

const KIND_RULE = [
  '先判断会议类型（第一次判断时必须给出 kind，之后可以省略）：',
  '- review 评审：评价已有的方案 / 代码 / 文档，找风险与遗漏',
  '- debate 辩论：有对立立场，需要正反论证',
  '- decision 抉择：在几个选项里选一个',
  '- brainstorm 发散：先要想法，不急着收敛',
  '- planning 规划：拆步骤、排优先级',
  '',
  '议题不一定是项目相关的 —— 产品选型、日常决定、观点辩论都可能。按它实际的性质归类，',
  '不要硬套成「评审」。辩论类还要在 stance 里给出下一个人的立场（支持方 / 反对方 / 中立）。',
].join('\n')

export type Seat = { id: string; name: string; brief?: string }

/**
 * 解析主持人的 JSON。模型经常把 JSON 包在 ```json 里，或在前后加一句解释，
 * 所以不能直接 JSON.parse。解析失败时返回一个安全的默认决定 ——
 * 宁可让会议继续一轮，也不要因为格式问题整场崩掉。
 */
export function parseDecision(raw: string, seats: Seat[], fallbackNext: string | null): HostDecision {
  const text = raw.replace(/```(?:json)?/gi, '').trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  const body = start >= 0 && end > start ? text.slice(start, end + 1) : ''

  let parsed: Record<string, unknown> = {}
  if (body) {
    try {
      const candidate: unknown = JSON.parse(body)
      if (candidate && typeof candidate === 'object') parsed = candidate as Record<string, unknown>
    } catch {
      /* 走默认 */
    }
  }

  const ids = new Set(seats.map((seat) => seat.id))
  const converged = parsed.converged === true
  const rawNext = typeof parsed.next === 'string' ? parsed.next : null
  /* 已收敛就忽略 next：模型常会既说收敛又点一个人，留着会让界面显示「下一个是评审员」 */
  const next = converged ? null : (rawNext && ids.has(rawNext) ? rawNext : fallbackNext)

  const askRaw = parsed.ask
  let ask: HostDecision['ask'] = null
  if (askRaw && typeof askRaw === 'object') {
    const record = askRaw as Record<string, unknown>
    const text = typeof record.text === 'string' ? record.text.trim() : ''
    const options = Array.isArray(record.options)
      ? record.options.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
      : []
    if (text) ask = { text, options }
  }

  /* 类型只认白名单里的值：模型偶尔会自创一个（比如 "discussion"），
     那不如当作没判，让它下一轮再给 */
  const kindRaw = typeof parsed.kind === 'string' ? parsed.kind.trim() : ''
  const kind = kindRaw in KIND_LABEL ? (kindRaw as MeetingKind) : undefined
  const stance = typeof parsed.stance === 'string' && parsed.stance.trim()
    ? parsed.stance.trim()
    : undefined

  return {
    converged,
    next,
    instruction: typeof parsed.instruction === 'string' ? parsed.instruction.trim() : '',
    reason: typeof parsed.reason === 'string' ? parsed.reason.trim() : '',
    missing: Array.isArray(parsed.missing)
      ? parsed.missing.filter((item): item is string => typeof item === 'string')
      : [],
    ask,
    kind,
    stance,
  }
}

export function transcriptText(transcript: { name: string; text: string }[]): string {
  if (!transcript.length) return '（还没有人发言）'
  return transcript.map((line, index) => `[${index + 1}] ${line.name}：${line.text}`).join('\n\n')
}

export function buildSeatSystem(seat: Seat, topic: string, brief?: string, kind?: MeetingKind): string {
  return [
    seatIdentity(seat.name),
    `你在参加一场多人圆桌会议。`,
    seat.brief ? `你的职责：${seat.brief}` : '',
    '',
    brief ? `工作区里的项目背景（只在议题与该项目有关时参考；议题无关就忽略，不要硬扯回来）：${brief}` : '',
    brief ? '' : '',
    `会议议题：${topic}`,
    '',
    kind ? KIND_SEAT[kind] : '按议题性质给出你的判断。',
    '',
    '发言格式（必须遵守）：',
    '第一段先写 **要点**，用 2–4 条短句概括你这一轮的核心结论，每条不超过 30 字；',
    '然后再展开论证。要点会被抽出来放在会议主界面，展开部分在右侧看。',
    '',
    '查证：你可以用只读工具核实事实 —— read_file / list_dir / glob / grep 查工作区，',
    'web_fetch 抓网页（https）。最多两步，只查最关键的一两个点，不要做成研究项目。',
    '查过就在发言最后单列一行「查证：<查了什么、看到什么>」；没查就不要把推测说成事实。',
    '',
    '其他规则：',
    '- 直接给判断和理由，不要客套，不要复述别人说过的话',
    '- 只谈你职责范围内的事，把别的领域留给别人',
    '- 有具体依据就说依据；具体事实拿不准就说「这点需要查证」，但别因此把整个立场说成不确定',
    '',
    '关于分歧：',
    '- 不同意就直说不同意，并指出是哪一句、为什么。不要为了显得配合而改口。',
    '- 如果你被说服了，说清「哪一条论据让我改变判断」，而不是笼统地说「同意」。',
    '- 如果你仍然坚持，就重申结论和理由 —— 少数意见被记下来比虚假的共识有价值。',
  ].filter(Boolean).join('\n')
}

export function buildHostSystem(topic: string, seats: Seat[], brief?: string, userAsk?: string): string {
  const roster = seats.map((seat) => `- ${seat.id}：${seat.name}${seat.brief ? `（${seat.brief}）` : ''}`).join('\n')
  return [
    seatIdentity('主持人'),
    '这场会议里你只做判断和调度，不发表自己的观点。',
    '',
    `会议议题：${topic}`,
    userAsk ? `用户原话：${userAsk}` : '',
    userAsk ? '如果讨论要砍掉用户原话里明确要求的东西（功能、范围、验收标准），必须用 ask 向用户确认，不要替他决定。' : '',
    brief ? `工作区里的项目背景（只在议题与该项目有关时参考；无关就忽略）：${brief}` : '',
    '与席：',
    roster,
    '',
    KIND_RULE,
    '',
    '每轮按这五个问题自问：',
    '1. 议题解决了吗？',
    '2. 最近的发言在原地打转吗（只是换个说法重复）？',
    '3. 最近一条有实质新信息吗？',
    '4. 下一个该谁说？给他什么具体指令？',
    '5. 还缺什么？',
    '',
    '只输出一个 JSON 对象，不要任何解释文字、不要代码围栏：',
    '{"kind":"review","converged":false,"next":"角色id","instruction":"给下一个人的具体指令",',
    ' "stance":"辩论时的立场，其他类型可省略","reason":"为什么这么安排（一句话）",',
    ' "missing":["还缺的信息"],"ask":null}',
    '',
    '规则：',
    `- next 必须是以下 id 之一：${seats.map((seat) => seat.id).join(', ')}`,
    '- 连续两条发言都没有新增论据，就判定收敛（converged=true，next=null）',
    '- 只有当「缺的信息只有用户本人知道」时，才把 ask 填成 {"text":"问题","options":["选项A","选项B"]}；',
    '  能从讨论中推出来的，不要问用户',
    '- 已经说过的事不要让人再说一遍',
    '- 第一轮（还没人发过言）如果是 decision / planning / review：先点信息型角色（名字里带「调研」「研究」「分析」的，其次「架构」），',
    '  把事实和边界摆出来，再让执行角色讲方案。实测先讲方案会多返工一轮。辩论不受这条限制。',
    '',
    '判断收敛时要警惕「虚假一致」：如果大家只是互相附和而没有拿出新证据，',
    '那不算收敛，应该点名让某个角色去查证或给出反例。',
    '',
    '辩论类（kind=debate）的额外职责：',
    '- 盯住「有没有接招」。上一位如果只是抛出自己的新论点、没回应对方的攻击，',
    '  instruction 里就明确要求他先回答那一击，再讲别的；连着两轮回避，直接点名追问。',
    '- 别让同一方连续发言两次以上：辩论要交替，否则就变成单方面陈述。',
    '- 收敛条件比其他类型严：只要还有一条核心分歧没被正面处理过，就不算收敛。',
    '  「双方都承认对方有一点道理」不是收敛，是还没打完。',
  ].join('\n')
}

export function buildConcludePrompt(topic: string, kind?: MeetingKind, userAsk?: string): string {
  return [
    `议题：${topic}`,
    userAsk ? `用户原话：${userAsk}` : '',
    '',
    '基于上面的讨论，写出会议结论。要求：',
    kind ? KIND_CONCLUDE[kind] : '3–5 条可执行条目，按执行顺序排列。',
    '- 有分歧就写清分歧点和各自理由，不要假装一致',
    '- 如果结论里有「不做用户明确要求的东西」，单列一节「与原要求的差异」：哪条没做、为什么、什么时候补',
    '- 最后必须有「## 未决项」一节：每条写成「- [ ] 事项 — 负责人：<席上的角色名> — 截止：<时间或条件>」；',
    '  没有未决项就写「- 无」。不要把未决项散在正文里 —— 散会后没人认领。',
    '- 不要复述讨论过程，不要客套',
    '- 直接给结论正文，不要加「结论：」这样的前缀',
  ].join('\n')
}

/**
 * 从一段发言里抽出要点，给主界面用。
 *
 * 优先认模型自己写的「要点」段；模型不守格式时依次退到开头的列表、第一段。
 * 降级很重要 —— 不能因为格式飘了，主界面就什么都不显示。
 */
export function extractDigest(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')

  const marker = lines.findIndex((line) => /^\s*(\*\*要点\*\*|##+\s*要点|【要点】|要点[:：])/.test(line))
  if (marker >= 0) {
    const picked: string[] = []
    for (const line of lines.slice(marker + 1)) {
      const trimmed = line.trim()
      if (!trimmed) {
        if (picked.length) break
        continue
      }
      if (picked.length && /^(\*\*|##|【)/.test(trimmed)) break
      picked.push(trimmed)
      if (picked.length >= 5) break
    }
    if (picked.length) return picked.join('\n')
  }

  const bullets: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) {
      if (bullets.length) break
      continue
    }
    if (/^[-*+]\s+/.test(trimmed)) {
      bullets.push(trimmed)
      continue
    }
    if (bullets.length) break
  }
  if (bullets.length >= 2) return bullets.slice(0, 5).join('\n')

  const first = text.split(/\n{2,}/)[0]?.replace(/\*\*/g, '').trim() ?? ''
  if (!first) return ''
  return first.length > 120 ? `${first.slice(0, 118)}…` : first
}

/**
 * 读一段项目背景喂给会议。
 *
 * 没有它，模型只能凭议题的字面意思猜 —— 实测「给 Sagent 加会议室功能」
 * 会被理解成「会议室预订系统」，整个讨论跑偏。README 的首段是成本最低的
 * 项目自述，比文件树有用得多。
 */
export async function readProjectBrief(dir: string): Promise<string> {
  try {
    const raw = await readFile(join(dir, 'README.md'), 'utf8')
    const plain = raw
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/^#+\s*/gm, '')
      .replace(/\s+/g, ' ')
      .trim()
    return plain.slice(0, 800)
  } catch {
    return ''
  }
}

export function seatPrompt(
  topic: string,
  instruction: string,
  transcript: { name: string; text: string }[],
  independent = false,
): string {
  if (independent) {
    return [
      `议题：${topic}`,
      '',
      instruction ? `主持人给你的任务：${instruction}` : '请就议题给出你的判断。',
      '',
      '**这是你的开场独立判断：现在看不到别人的发言，也不要猜他们会说什么。**',
      '写三件事：你的结论、你的依据、你最不确定的一点。',
    ].join('\n')
  }

  return [
    `议题：${topic}`,
    '',
    instruction ? `主持人给你的任务：${instruction}` : '主持人没有给具体任务，请就议题给出你的判断。',
    '',
    '此前发言：',
    transcriptText(transcript),
    '',
    '现在轮到你发言。',
  ].join('\n')
}

/** 主持人是判断题，温度要低；CrewAI 实测 0.6–0.9 的通过率只有 0.0–0.3 的八成 */
export const HOST_TEMPERATURE = 0.2
export const SEAT_TEMPERATURE = 0.7
export const CONCLUDE_TEMPERATURE = 0.3

/**
 * 让主持人做一次判断。它的输出不流式展示（是一段 JSON），只在解析后广播。
 *
 * 两条后处理规则：
 * 1. **同一人不能连续发言**（AutoGen 的 `allow_repeated_speaker` 默认就是 False）。
 *    实测放任的话，主持人会连着两次派给同一个人，第二次基本是重复劳动。
 * 2. 收敛判断要警惕虚假一致 —— 这条写在 prompt 里，代码层只能做上面那条硬规则。
 */
