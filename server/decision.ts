/**
 * 产物决策层：回答该用什么形状，用规则判，不交给生成模型。
 *
 * 为什么不让模型自己决定：它刚写完那段话，天然觉得值得展示；而且配图对它零成本，
 * 成本全在用户那边（注意力 + 等待）。所以「要不要画」这一层必须由确定性代码做，
 * 模型只负责「画什么」。
 *
 * 判据的顺序就是 C-01 里的六道闸门，第一个「否」就退回文字。
 */

export type Shape = 'table' | 'steps' | 'timeline' | 'metric' | 'chart' | 'svg' | 'interactive' | 'mockup' | 'form'

export type Role = 'overview' | 'detail' | 'evidence' | 'input'

export type Proposal = {
  role: Role
  shape: Shape
  /** L2 模板 id（碰撞、六爻这类有固定内核的） */
  template?: string
  /** 一句话说明为什么给这个形状，用于埋点复盘 */
  reason: string
}

export type Features = {
  /** 已经写完的正文 */
  text: string
  /** 用户这一条说的什么 */
  userTurn: string
  /** 前几轮已经用过的角色，避免连着三轮同一种 */
  recentRoles?: Role[]
  /** 上限，默认 3 */
  limit?: number
}

const ROLE_ORDER: Role[] = ['overview', 'detail', 'evidence', 'input']

/**
 * 模板路由：请求形态是确定的那几类，直接点名用哪个模板，不必再走后面的闸门。
 *
 * 起卦是典型 —— 六爻要用户逐爻抛六次、再由代码查六十四卦表，
 * 这件事既不是「写一段 HTML 让用户点」，也不是「文字里问一句」，
 * 它有固定的形状。让模型每次临场设计一遍，是最好的浪费。
 */
const TEMPLATES: { match: RegExp; template: string; reason: string }[] = [
  { match: /(六爻|起.{0,2}卦|算卦|卜卦|抽签|占卜|易经|卦象)/, template: 'liuyao', reason: '起卦有固定的抛掷与推卦流程，用模板' },
]

/** 第 1 关：用户下一步是「读」还是「做」 */
const ACTION = /(怎么|如何|步骤|流程|对比|比较|选|挑|哪个|区别|差别|看看|画|图|表|展示|演示|模拟|调|拖|试|算|多少|多久|多大|填|记录|设计|样式|配色|排版|页面|界面|首页|结构|原理|分级|写|生成|做一|整一|来一|帮我)/

/** 反向闸门：这些是在问判断/立场，给文字更诚实 */
const JUDGEMENT = /(你觉得|你认为|你建议|好不好|值得吗|该不该|是不是|有没有必要|靠不靠谱|值不值)/

/** 第 2 关：结构特征 */
const SEQUENCE = /(第一步|第二步|首先|然后|接着|之后|最后|先.{0,8}再|流程|阶段|依次)/
const HIERARCHY = /(包括|分为|分为|由.{0,6}组成|上层|下层|外面|里面|包含|层级|剖面|结构)/

/** 第 4 关：必须动手 */
const INTERACTIVE = /(如果.{0,10}会|改变.{0,6}会|随.{0,6}变化|调大|调小|参数|滑块|拖|模拟|随时间|变化趋势)/

/**
 * 第 4 关（前半）：空间关系。
 *
 * 和 INTERACTIVE 分开是因为它们常被混为一谈 —— 月食不需要拖任何东西就能说清，
 * 但它的本质是「月球进了影锥的哪一段」，表格列不出来。把两者绑在一起，
 * 「不用动手」就会被误判成「不用画图」，最后交一张表格了事（2026-12-11 实测）。
 */
const SPATIAL = /(影锥|本影|半影|遮挡|挡住|挡光|倒影|影子|轨道面|黄道|轨道倾[斜角]|倾角|剖面|截面|几何|球面|极轴|仰角|方位角|掠过|上方.{0,4}掠过|下方.{0,4}掠过)/
/** 第 4 关：外观 */
const APPEARANCE = /(设计|样式|配色|排版|字体|首页|界面|页面|布局|视觉|好看)/
/** 第 5 关：缺的信息只能由用户给 */
const NEEDS_INPUT = /(取决于你的|需要你|请提供|告诉我你的|你的型号|你用什么|填一下)/

/**
 * 回答里在向用户反问。
 *
 * 这是「该给表单」最可靠的信号 —— 模型写着写着开始问「你更看重哪个」，
 * 说明它卡在一个只有用户能回答的分叉上。此时给一张表，用户点两下就过去了；
 * 而让它把这几个问题摊成一段文字，用户要打一整句，还得对齐顺序。
 *
 * 但只认「明确的二选一 / 让用户挑」这类句式。单纯的「你觉得呢」不算 ——
 * 那是把判断推回给用户，不是收集参数。
 */
const ASK_BACK = /(你更?(看重|在意|关心|倾向|喜欢|想要|希望)|你要不要|你偏好|你想(要|让|用)|你(来)?选一个|你勾一下|你挑一个|哪一种|哪个(更|方案)|还是[^。！\n]{0,12}[？?]|请选)/

const countMatches = (text: string, pattern: RegExp): number => (text.match(pattern) ?? []).length

const bulletLines = (text: string): number =>
  text.split('\n').filter((line) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(line)).length

const tableRows = (text: string): number =>
  text.split('\n').filter((line) => /^\s*\|.*\|\s*$/.test(line)).length

/** 数值密度：够多才值得画趋势 */
const numbers = (text: string): number => countMatches(text, /(?<!\w)-?\d+(?:\.\d+)?\s*(?:%|km|kg|m\/s|天|小时|次|年|月|元|万|亿)?/g)

/**
 * 主入口。
 *
 * 返回空数组是**正常结果**，不是失败 —— 大部分回答都该是纯文字。
 */
export function decide(features: Features): Proposal[] {
  const text = features.text ?? ''
  const turn = features.userTurn ?? ''
  const limit = Math.max(1, Math.min(3, features.limit ?? 3))
  const recent = new Set(features.recentRoles ?? [])

  /* 模板路由优先：形状已经确定的请求，不必再过闸门 */
  const template = TEMPLATES.find((item) => item.match.test(turn))
  if (template) {
    return [{ role: 'input', shape: 'form', template: template.template, reason: template.reason }]
  }

  /* 闸门 1：下一步是读还是做 */
  if (!ACTION.test(turn)) return []

  /* 先算「要不要收集」：它决定反向闸门放不放行 */
  const needsInput = NEEDS_INPUT.test(text) || NEEDS_INPUT.test(turn) || ASK_BACK.test(text)

  /**
   * 反向闸门：问的是判断，不是要动手 —— 但如果模型是在**向用户收集偏好**，
   * 那就该放行。「这三个选哪个」不该配一张结论图，但「你更看重成本还是效果」
   * 恰恰是一张选择题表最该出现的时刻。
   */
  if (JUDGEMENT.test(turn) && !needsInput) return []

  /* 闸门 2：结构承重吗。缺信息也算结构 —— 表单本身就是一种结构 */
  const bullets = bulletLines(text)
  const rows = tableRows(text)
  const nums = numbers(text)
  const hasSequence = SEQUENCE.test(text)
  const hasHierarchy = HIERARCHY.test(text)
  const wantsVisual = APPEARANCE.test(turn)
  const wantsInteractive = INTERACTIVE.test(turn) || INTERACTIVE.test(text)
  const wantsSpatial = SPATIAL.test(turn) || SPATIAL.test(text)
  /* 用户明确要「看外观」或「自己动手」时，结构由产物本身提供 —— 正文不必是列表 */
  const structured = bullets >= 3 || rows >= 3 || nums >= 4 || hasSequence || hasHierarchy
    || needsInput || wantsVisual || wantsInteractive || wantsSpatial
  if (!structured) return []

  /* 太短的回答撑不起一张图：十几个字配一张卡，是「为了丰富」而不是「为了说清」 */
  if (text.trim().length < 12 && !needsInput) return []

  const proposals: Proposal[] = []

  /* 待填是独立角色：不抢别人的位置，但要占住「input」这一格 */
  if (needsInput) {
    proposals.push({ role: 'input', shape: 'form', reason: '缺的信息只能由用户给，问一句不如给张表' })
  }

  /* 闸门 4：外观 / 空间 / 动手 —— 这三类声明式组件表达不了 */
  if (wantsVisual) {
    proposals.push({ role: 'overview', shape: 'mockup', reason: '用户在问外观，静态图表答不了' })
  } else if (wantsSpatial && !wantsInteractive) {
    /* 空间关系不需要动手，但表格排不出来 —— 给静态图 */
    proposals.push({ role: 'overview', shape: 'svg', reason: '是空间关系，表格表达不了谁在谁的影子里' })
  } else if (wantsInteractive) {
    proposals.push({ role: 'evidence', shape: 'interactive', reason: '要改变量才说得清，给可调参数' })
  } else {
    /* 闸门 3：现成组件够用就不用写代码 */
    if (hasSequence) {
      proposals.push({ role: 'overview', shape: 'steps', reason: '正文有先后关系，用步骤条最省' })
    } else if (rows >= 3 || bullets >= 3) {
      proposals.push({ role: 'evidence', shape: 'table', reason: '有并列项，表格比段落快三倍' })
    } else if (nums >= 4) {
      proposals.push({ role: 'evidence', shape: 'chart', reason: '数值够多，趋势画出来比列数字清楚' })
    } else if (hasHierarchy) {
      proposals.push({ role: 'overview', shape: 'svg', reason: '有层级或空间关系，示意图能一次说清' })
    }
  }

  /* 角色去重 + 挡住前三轮用过的 + 截断 */
  const seen = new Set<Role>()
  const picked = proposals
    .filter((item) => {
      if (seen.has(item.role)) return false
      seen.add(item.role)
      return !recent.has(item.role)
    })
    .slice(0, limit)

  return picked.sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role))
}

/** 给人看的决策轨迹，排查「为什么这次没出图」时用 */
export function explain(features: Features): string[] {
  const text = features.text ?? ''
  const turn = features.userTurn ?? ''
  return [
    `下一步是读还是做：${ACTION.test(turn) ? '做' : '读'}`,
    `正文长度：${text.trim().length}`,
    `并列项 ${bulletLines(text)} / 表格行 ${tableRows(text)} / 数值 ${numbers(text)}`,
    `先后 ${SEQUENCE.test(text)} / 层级 ${HIERARCHY.test(text)}`,
    `外观 ${APPEARANCE.test(turn)} / 空间 ${SPATIAL.test(turn) || SPATIAL.test(text)} / 动手 ${INTERACTIVE.test(turn) || INTERACTIVE.test(text)}`,
    `判断类提问：${JUDGEMENT.test(turn)}`,
    `在反问用户：${ASK_BACK.test(text)}`,
  ]
}
