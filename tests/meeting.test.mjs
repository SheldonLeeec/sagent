import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildConcludePrompt, buildHostSystem, buildSeatSystem, extractDigest, parseDecision } from '../server/meeting/index.ts'

/**
 * 主持人的输出是模型自由生成的 JSON，格式一定会飘：
 * 包代码围栏、前后带解释、字段缺失、next 写成不存在的角色。
 * 这层解析是会议能不能收敛的唯一关卡，所以逐种脏输入都要断言。
 */

const seats = [
  { id: 'architect', name: '架构师' },
  { id: 'implementer', name: '实现工程师' },
  { id: 'reviewer', name: '评审员' },
]

test('parseDecision：干净 JSON', () => {
  const raw = JSON.stringify({
    converged: false,
    next: 'implementer',
    instruction: '说说落地路径',
    reason: '范围已定，需要实现视角',
    missing: ['工期'],
    ask: null,
  })
  const decision = parseDecision(raw, seats, 'architect')
  assert.equal(decision.converged, false)
  assert.equal(decision.next, 'implementer')
  assert.equal(decision.instruction, '说说落地路径')
  assert.deepEqual(decision.missing, ['工期'])
  assert.equal(decision.ask, null)
})

test('parseDecision：代码围栏包裹', () => {
  const raw = '```json\n{"converged":true,"next":null,"reason":"论据已经齐了"}\n```'
  const decision = parseDecision(raw, seats, 'architect')
  assert.equal(decision.converged, true)
  assert.equal(decision.next, null)
  assert.equal(decision.reason, '论据已经齐了')
})

test('parseDecision：前后带解释文字', () => {
  const raw = '我的判断是：{"converged":false,"next":"reviewer","instruction":"查风险"} 以上。'
  const decision = parseDecision(raw, seats, 'architect')
  assert.equal(decision.next, 'reviewer')
  assert.equal(decision.instruction, '查风险')
})

test('parseDecision：不是 JSON 时退回兜底发言者，不让会议崩掉', () => {
  const decision = parseDecision('我觉得可以让评审员看看。', seats, 'reviewer')
  assert.equal(decision.converged, false)
  assert.equal(decision.next, 'reviewer')
  assert.equal(decision.instruction, '')
})

test('parseDecision：next 不在与席里时换人，避免空转', () => {
  const raw = JSON.stringify({ converged: false, next: 'cto', instruction: '拍板' })
  const decision = parseDecision(raw, seats, 'implementer')
  assert.equal(decision.next, 'implementer')
})

test('parseDecision：已收敛时不接受 next', () => {
  const raw = JSON.stringify({ converged: true, next: 'reviewer' })
  const decision = parseDecision(raw, seats, 'architect')
  assert.equal(decision.converged, true)
  assert.equal(decision.next, null)
})

test('parseDecision：解析 ask，过滤掉空选项', () => {
  const raw = JSON.stringify({
    converged: false,
    next: 'architect',
    ask: { text: '先做哪个？', options: ['契约优先', '', '界面优先'] },
  })
  const decision = parseDecision(raw, seats, 'architect')
  assert.ok(decision.ask)
  assert.equal(decision.ask.text, '先做哪个？')
  assert.deepEqual(decision.ask.options, ['契约优先', '界面优先'])
})

test('parseDecision：ask 缺 text 视为没有提问', () => {
  const raw = JSON.stringify({ converged: false, next: 'architect', ask: { options: ['A'] } })
  assert.equal(parseDecision(raw, seats, 'architect').ask, null)
})

test('prompt：与席名单与角色职责都写进主持人提示', () => {
  const text = buildHostSystem('要不要做会议室', seats, 'Sagent 是多 agent 协作工作台')
  assert.match(text, /architect：架构师/)
  assert.match(text, /Sagent 是多 agent 协作工作台/)
  assert.match(text, /只输出一个 JSON/)
})

test('prompt：座位提示带职责与背景，且要求不复述别人', () => {
  const text = buildSeatSystem({ id: 'reviewer', name: '评审员', brief: '只看风险与遗漏' }, '要不要做会议室', '背景一段')
  assert.match(text, /只看风险与遗漏/)
  assert.match(text, /背景一段/)
  assert.match(text, /不要复述别人说过的话/)
})

/* ───────────── 要点提炼：主界面靠它，格式飘了也不能空白 ───────────── */

test('extractDigest：认「**要点**」段', () => {
  const text = `**要点**
- 第一版要能跑完
- 中止要能留住内容

**展开**
详细论证写在这里。`
  const digest = extractDigest(text)
  assert.match(digest, /第一版要能跑完/)
  assert.match(digest, /中止要能留住内容/)
  assert.equal(digest.includes('详细论证'), false)
})

test('extractDigest：认「## 要点」与「【要点】」', () => {
  assert.match(extractDigest('## 要点\n- A\n- B\n\n正文'), /A/)
  assert.match(extractDigest('【要点】\n- X\n\n正文'), /X/)
})

test('extractDigest：没有标记时退回开头的列表', () => {
  const digest = extractDigest('- 支持：成本低\n- 反对：维护贵\n\n后面是论证。')
  assert.match(digest, /支持：成本低/)
  assert.match(digest, /反对：维护贵/)
  assert.equal(digest.includes('后面是论证'), false)
})

test('extractDigest：纯段落时取第一段并截断', () => {
  const long = '这是一段很长的结论。'.repeat(20)
  const digest = extractDigest(long)
  assert.ok(digest.length <= 121)
  assert.match(digest, /…$/)
})

test('extractDigest：空输入返回空串，不抛错', () => {
  assert.equal(extractDigest(''), '')
  assert.equal(extractDigest('   \n\n  '), '')
})

/* ───────────── 会议类型：辩论和评审该说的话不一样 ───────────── */

test('parseDecision：解析 kind 与 stance', () => {
  const raw = JSON.stringify({ kind: 'debate', stance: '反对方', next: 'architect', instruction: '给出反驳' })
  const decision = parseDecision(raw, seats, 'architect')
  assert.equal(decision.kind, 'debate')
  assert.equal(decision.stance, '反对方')
})

test('parseDecision：自创的 kind 当作没判，不污染类型', () => {
  const raw = JSON.stringify({ kind: 'discussion', next: 'architect' })
  assert.equal(parseDecision(raw, seats, 'architect').kind, undefined)
})

test('prompt：辩论类给立场要求，评审类给证据要求', () => {
  const debate = buildSeatSystem({ id: 'a', name: 'A' }, '议题', '', 'debate')
  assert.match(debate, /明确你的立场/)
  assert.match(debate, /不要两边都说好话/)

  const review = buildSeatSystem({ id: 'a', name: 'A' }, '议题', '', 'review')
  assert.match(review, /指出具体问题/)
  assert.equal(review.includes('明确你的立场'), false)
})

test('prompt：主持人被告知议题不一定与项目有关', () => {
  const text = buildHostSystem('要不要换工作', seats)
  assert.match(text, /不一定是项目相关的/)
  assert.match(text, /辩论/)
})

test('prompt：结论结构按类型切换', () => {
  assert.match(buildConcludePrompt('x', 'debate'), /未决分歧/)
  assert.match(buildConcludePrompt('x', 'decision'), /什么情况下应该重新考虑/)
  assert.match(buildConcludePrompt('x', 'review'), /必须改/)
})

test('辩论：要求先接招、限字数、不主动示弱', () => {
  const text = buildSeatSystem({ id: 'a', name: 'A' }, '人性本善还是本恶', '', 'debate')
  /* 这三条是「像辩论赛」和「像两篇论文互评」的分界线 */
  assert.match(text, /先接招|回应对方上一轮/)
  assert.match(text, /400 字/)
  assert.match(text, /不要主动交代自己的弱点/)
  /* 但被命中时仍要认，不能变成死撑 */
  assert.match(text, /确实无法反驳/)
})

test('辩论结论要判胜负，不许和稀泥', () => {
  const text = buildConcludePrompt('人性本善还是本恶', 'debate')
  assert.match(text, /判定/)
  assert.match(text, /最佳辩手/)
  /* 回应质量是独立的评分维度：说得漂亮不等于接住了攻击 */
  assert.match(text, /回应质量/)
  assert.match(text, /不要写「各有道理」/)
})

test('主持人：辩论时盯住「有没有接招」', () => {
  const text = buildHostSystem('人性本善还是本恶', seats)
  assert.match(text, /有没有接招/)
  assert.match(text, /别让同一方连续发言/)
  /* 收敛条件更严：承认对方有点道理不算打完 */
  assert.match(text, /不是收敛/)
})
