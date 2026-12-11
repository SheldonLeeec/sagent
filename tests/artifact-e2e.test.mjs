/**
 * E1 端到端验收：四个真实场景，从围栏原文一路走到「可以交给卡片渲染」。
 *
 * 这里验的是**契约能承载**，不是「模型一定写得出」。两件事要分开：
 * 前者可以断言，后者只能拿真模型跑，要人工看返工轮数。
 * 但契约这一关过不了，后面一定过不了 —— 所以先把它钉死。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { parseArtifact } from '../src/artifactSpec.ts'
import { buildShell, prepareSvg, tokenCss } from '../src/artifactShell.ts'
import { scanSvg } from '../src/artifactSvg.ts'
import { describeAnswers, missingFields, parseForm } from '../src/artifactForm.ts'
import { readLiuyao } from '../src/formLiuyao.ts'
import { decide } from '../server/decision.ts'

const TOKENS = { '--bg': '#17171a', '--text': '#e6e6e6', '--accent': '#7fd6b0', '--line': '#2a2a2e' }

const spec = (raw) => {
  const parsed = parseArtifact(raw)
  assert.equal(parsed.ok, true, parsed.ok ? '' : `解析失败：${parsed.failure.detail}`)
  if (!parsed.ok) throw new Error('unreachable')
  return parsed.spec
}

/* ── ① 叙事型：阿波罗登月剖面 ── */

const APOLLO = `{"id":"apollo-flow","title":"阿波罗登月任务剖面","kind":"svg"}
<svg viewBox="0 0 900 480" role="img" aria-label="阿波罗任务剖面">
  <g data-s="1">
    <circle cx="120" cy="250" r="46" fill="var(--sunken)" stroke="var(--line-strong)"/>
    <text x="120" y="332" text-anchor="middle" fill="var(--muted)">地球</text>
  </g>
  <g data-s="3">
    <circle cx="800" cy="150" r="28" fill="var(--sunken)" stroke="var(--line-strong)"/>
    <text x="800" y="112" text-anchor="middle" fill="var(--muted)">月球</text>
  </g>
  <path data-s="2" d="M186 240 C 250 118, 400 62, 548 76" fill="none" stroke="var(--accent)" stroke-width="1.4"/>
  <text x="430" y="44" fill="var(--muted)">地月转移 ≈ 76 小时</text>
</svg>`

test('① 阿波罗：SVG 解析通过，且能过白名单内联（文字可选中）', () => {
  const item = spec(APOLLO)
  assert.equal(item.kind, 'svg')
  assert.equal(item.id, 'apollo-flow')
  assert.equal(item.warnings.length, 0)

  const scan = scanSvg(item.body)
  assert.equal(scan.ok, true)
})

test('① 阿波罗：内联所需的两件事都做到了（补 xmlns、注入主题变量）', () => {
  const item = spec(APOLLO)
  const out = prepareSvg(item.body, TOKENS)
  assert.match(out, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  assert.ok(out.includes('--accent:#7fd6b0'))
  /* 变量是字面量注入的，所以深色/浅色都能跟着变 */
  assert.ok(out.includes('var(--muted)'))
})

test('① 阿波罗：带 script 的版本会被拦下，退回图片路线', () => {
  const evil = `<svg viewBox="0 0 10 10"><script>fetch('/api/keys')</script><rect width="10" height="10"/></svg>`
  const scan = scanSvg(evil)
  assert.equal(scan.ok, false)
})

/* ── ② 设计型：博客首页 ── */

const BLOG = `{"id":"blog-home","title":"个人博客首页","kind":"html"}
<!doctype html><html><head><style>
body{background:#fbf9f6;color:#1b1b19;padding:0 18px;font-family:Georgia,serif}
.grid{display:grid;grid-template-columns:1fr;gap:20px}
@media(min-width:900px){.grid{grid-template-columns:repeat(3,1fr)}}
</style></head><body>
<h1>在噪声里找信号</h1>
<div class="grid"><div>赤道仪的第一课</div><div>双炮同拍</div><div>零下十度</div></div>
</body></html>`

test('② 博客：HTML 进沙箱，CSP 四条底线都在', () => {
  const item = spec(BLOG)
  assert.equal(item.kind, 'html')

  const doc = buildShell({ body: item.body, tokens: TOKENS })
  assert.match(doc, /default-src 'none'/)
  /* 沙箱里绝不能发请求 —— 这一条松了口子，产物就等于任意代码执行 */
  assert.match(doc, /connect-src 'none'/)
  assert.match(doc, /form-action 'none'/)
  assert.match(doc, /base-uri 'none'/)
  /* 桥接脚本必须在，不然产物没法上报高度、没法追问 */
  assert.ok(doc.includes('window.sagent'))
})

test('② 博客：正文自带底色时，主题变量仍然注入（换主题不白板）', () => {
  const doc = buildShell({ body: spec(BLOG).body, tokens: TOKENS })
  assert.ok(doc.includes('--bg:#17171a'))
})

/* ── ③ 收集型（模板）：六爻 ── */

const LIUYAO = `{"id":"liuyao","title":"六爻起卦","kind":"form","template":"liuyao"}
{"note":"抛完六爻，卦名和变爻我来推算。"}`

test('③ 六爻：模板不依赖通用字段，说明文字也能解析', () => {
  const item = spec(LIUYAO)
  assert.equal(item.kind, 'form')
  assert.equal(item.template, 'liuyao')
})

test('③ 六爻：抛满六爻后推出「火泽睽 → 火风鼎」，与手算一致', () => {
  /* 背=3、字=2：三背 9 老阳变、两背一字 8 少阴、三字 6 老阴变 */
  const draws = [
    [3, 3, 3], // 初爻 9 → 变
    [2, 2, 3], // 二爻 7
    [2, 2, 2], // 三爻 6 → 变
    [2, 2, 3], // 四爻 7
    [2, 3, 3], // 五爻 8
    [2, 2, 3], // 上爻 7
  ]
  const reading = readLiuyao(draws)
  assert.equal(reading.primary?.full, '火泽睽')
  assert.equal(reading.changed?.full, '火风鼎')
  assert.deepEqual(reading.changing, ['初爻', '三爻'])
})

/* ── ④ 收集型（通用）：追问「定个调子」 ── */

const ASK = `{"id":"ask-tone","title":"定个调子","kind":"form"}
{"note":"选完我直接写，不再追问","submit":"按这个来","fields":[
  {"key":"style","type":"choice","label":"风格","options":["克制的叙述","带点随笔感"]},
  {"key":"scope","type":"multi","label":"要包含哪些部分","options":["拍摄经过","器材清单","后期思路"]},
  {"key":"depth","type":"scale","label":"技术深度","min":1,"max":5,"low":"看个大概","high":"能照着做"},
  {"key":"len","type":"slider","label":"篇幅","min":500,"max":3000,"step":100,"unit":"字"}
]}`

test('④ 追问：四个字段都能读出来，顺序不乱', () => {
  const item = spec(ASK)
  const form = parseForm(item.body)
  assert.equal(form.ok, true)
  if (!form.ok) return
  assert.deepEqual(form.schema.fields.map((f) => f.type), ['choice', 'multi', 'scale', 'slider'])
  assert.equal(form.schema.submit, '按这个来')
})

test('④ 追问：没选完之前提交不了，且能点名缺哪几项', () => {
  const form = parseForm(spec(ASK).body)
  if (!form.ok) return assert.fail('应解析成功')

  const empty = { style: '', scope: [], depth: 3, len: 2000 }
  assert.deepEqual(missingFields(form.schema, empty), ['风格', '要包含哪些部分'])

  const filled = { style: '克制的叙述', scope: ['拍摄经过'], depth: 4, len: 2000 }
  assert.deepEqual(missingFields(form.schema, filled), [])
  /* 提交出去的是人话，不是 JSON —— 用户要能读懂、能改一个字重发 */
  const text = describeAnswers(form.schema, filled)
  assert.match(text, /^已选 —— /)
  assert.match(text, /风格：克制的叙述/)
  assert.doesNotMatch(text, /[{}"]/)
})

/* ── ⑤ 反例：不该出图的时候一张都不出 ── */

test('⑤ 判断类提问：不出任何产物', () => {
  const out = decide({
    userTurn: '这三个方案你觉得哪个好',
    text: '如果只选一个，我建议第二个。它的维护成本更低，而且团队已经熟悉这套栈。',
  })
  assert.deepEqual(out, [])
})

test('⑤ 纯解释：不出任何产物', () => {
  const out = decide({
    userTurn: '什么是赤道仪',
    text: '赤道仪是让望远镜跟着天球转的支架。它的一个轴对准天极，转动速度与地球自转相同。',
  })
  assert.deepEqual(out, [])
})

/* ── ⑥ 四个 prompt 的决策回放（C-01 的验收口径） ── */

test('⑥ 决策回放：四个 prompt 各自的形状建议符合预期', () => {
  const cases = [
    {
      name: '阿波罗流程',
      turn: '讲讲阿波罗登月全流程',
      text: '第一步是发射入轨，然后进入停泊轨道，接着做地月转移，最后进入环月轨道。',
      expect: (shapes) => shapes.includes('steps') || shapes.includes('svg'),
    },
    {
      name: '博客设计',
      turn: '给我看个博客首页设计',
      text: '做了一个偏纸感的方案，标题用衬线体，正文留白比较多。',
      expect: (shapes) => shapes.includes('mockup'),
    },
    {
      name: '起卦',
      turn: '帮我起一卦',
      text: '',
      expect: (shapes) => shapes.includes('form'),
    },
    {
      name: '三选一（判断）',
      turn: '这三个我该选哪个',
      text: '选第二个。',
      expect: (shapes) => shapes.length === 0,
    },
  ]

  for (const item of cases) {
    const out = decide({ userTurn: item.turn, text: item.text })
    const shapes = out.map((proposal) => proposal.shape)
    assert.ok(item.expect(shapes), `${item.name} 期望不符，实际 ${JSON.stringify(shapes)}`)
  }
})

/* ── ⑦ 坏输入不能连累正文 ── */

test('⑦ 没有配置的围栏：判失败，界面退回代码块而不是白屏', () => {
  const parsed = parseArtifact('<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>')
  assert.equal(parsed.ok, false)
  if (parsed.ok) return
  assert.equal(parsed.failure.reason, 'no-meta')
})

test('⑦ 变量表为空时不生成空 style（会污染产物文档）', () => {
  assert.equal(tokenCss({}), '')
  const out = prepareSvg('<svg viewBox="0 0 1 1"></svg>', {})
  assert.doesNotMatch(out, /<style>/)
})
