/**
 * 渲染冒烟：把「解析出来的块」真的渲染成 HTML，断言结构对不对。
 *
 * 为什么需要这一层：解析层测试只能证明 parseBlocks 认出了 `:::gallery`，
 * 证明不了 Component 那个 switch 真的把它渲染成了图组 —— 这中间隔着一个
 * 分发表，之前「::: 跟在正文后面被吞掉」就是在这条缝里漏了几轮才发现。
 *
 * 用 Vite 的 SSR 加载 .tsx（Node 的 strip-only 不支持 JSX），
 * 用 react-dom/server 渲染成字符串。不需要浏览器，跑得比 e2e 快，也不会
 * 受内置浏览器 CDP 超时的影响。
 *
 * 它测不到的：CSS 布局、点击与灯箱翻页、图片真正的加载。
 * 那些留给真浏览器（scripts/smoke-ui.mjs，手动跑）。
 */
import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { createServer } from 'vite'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

let server
let Markdown

const img = (id) => `/api/file/${id}`

before(async () => {
  server = await createServer({
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'error',
  })
  const mod = await server.ssrLoadModule('/src/MarkdownView.tsx')
  Markdown = mod.Markdown
}, { timeout: 120_000 })

after(async () => {
  await server?.close()
})

const html = (text) => renderToStaticMarkup(React.createElement(Markdown, { text }))

test('普通段落与强调：最基本的不能崩', () => {
  const out = html('hello **world**')
  assert.match(out, /<p>/)
  assert.match(out, /<strong>world<\/strong>/)
})

test('图片渲染成 figure + img，地址是本地代理', () => {
  const id = 'a'.repeat(20)
  const out = html(`![图注（来源：x.com） · 1024×684](${img(id)})`)
  assert.match(out, /<figure class="md-figure">/)
  assert.match(out, new RegExp(`<img[^>]+src="${img(id)}\\?w=\\d+"`))
  assert.match(out, /<figcaption class="md-figure-cap">/)
})

test('图片带尺寸时写进 width/height（加载前占位，不推正文）', () => {
  const id = 'b'.repeat(20)
  const out = html(`![某图（来源：x.com） · 1024×684](${img(id)})`)
  assert.match(out, /width="1024"/)
  assert.match(out, /height="684"/)
})

test('图组渲染成网格，每张一个 figure，带标签', () => {
  const out = html([
    ':::gallery 不同焦段拍风景',
    `- 20mm | 广阔山川 | ${img('c'.repeat(20))}`,
    `- 50mm | 局部风景 | ${img('d'.repeat(20))}`,
    ':::',
  ].join('\n'))
  assert.match(out, /class="cb cb-gallery"/)
  assert.match(out, /cb-gallery-grid/)
  assert.equal((out.match(/<figure class="md-figure">/g) ?? []).length, 2)
  assert.match(out, /cb-gallery-title.*不同焦段拍风景/)
  assert.match(out, /md-figure-lead[^>]*>20mm/)
})

test('图组没有合法图片时整块不渲染（别把模型的道歉话摊成代码）', () => {
  const out = html([':::gallery', '这节没有合适的图，抱歉。', ':::'].join('\n'))
  assert.ok(!out.includes('抱歉'), '不该把说明文字直接摊出来')
  assert.ok(!out.includes('cb-gallery'))
})

test('callout 渲染成提示块，语气词进 class', () => {
  const out = html([':::callout warn', '下载失败了 3 张。', ':::'].join('\n'))
  assert.match(out, /cb-callout/)
  assert.match(out, /cb-callout-warn|warn/)
  assert.match(out, /下载失败了 3 张/)
})

test('product 卡片：名称/参数/价格/判断各就各位', () => {
  const out = html([
    ':::product',
    `图: ${img('e'.repeat(20))}`,
    '名称: 唯卓仕 AF 50mm F2.0 Air',
    '参数: 全画幅 | 自动对焦',
    '价格: 989 元',
    '判断: 千元档性价比高',
    ':::',
  ].join('\n'))
  assert.match(out, /cb-product/)
  assert.match(out, /唯卓仕 AF 50mm F2\.0 Air/)
  assert.match(out, /cb-product-price.*989 元/)
})

test('围栏没闭合但已收尾：按内容渲染，不画骨架', () => {
  /* 旧策略是一律画骨架，结果模型忘了写结尾时用户只看到两条灰条、内容全丢 */
  const out = html([':::steps', '1. 第一步'].join('\n'))
  assert.match(out, /cb-steps/)
  assert.match(out, /第一步/)
  assert.equal(/cb-skeleton/.test(out), false)
})

test('围栏跟在正文后面也能渲染（被段落吞掉的老 bug）', () => {
  const out = html(['结论如下。:::callout info', '这是一句提醒。', ':::'].join('\n'))
  assert.match(out, /结论如下/)
  assert.match(out, /cb-callout/)
  assert.ok(!out.includes(':::'), '正文里不该留指令')
})

test('流式中未闭合的图片语法不露出来', () => {
  const out = html('前一句 ![正在下载](/api/file/abcd')
  assert.match(out, /前一句/)
  assert.ok(!out.includes('!['), '半截语法不该出现在正文里')
  assert.ok(!out.includes('/api/file/abcd'))
})

test('外链图片不加载，降级成文字（避免暴露 IP）', () => {
  const out = html('![外链图](https://img5.pcpop.com/x.jpg)')
  assert.match(out, /md-file-chip/)
  assert.ok(!out.includes('<img'), '外链不该发请求')
  assert.match(out, /外链图/)
})

test('表格与代码块：结构不能被行内样式糊掉', () => {
  const table = html(['| a | b |', '| --- | --- |', '| 1 | 2 |'].join('\n'))
  assert.match(table, /<table/)
  assert.match(table, /<td/)

  const code = html(['```ts', 'const x = 1', '```'].join('\n'))
  assert.match(code, /md-codeblock/)
  assert.match(code, /hljs|const/)
})

test('对比组件与时间线：只认自己认得的名字', () => {
  const compare = html([':::compare', '| 方案 | 成本 |', '| --- | --- |', '| A | 高 |', ':::'].join('\n'))
  assert.match(compare, /cb-compare/)

  /* 不认识的围栏名按代码块原样显示，不猜 */
  const unknown = html([':::nonsense', '内容', ':::'].join('\n'))
  assert.match(unknown, /md-code/)
})

test('产品卡：名称写在围栏行上，也要把图显示出来', () => {
  const id = 'a'.repeat(20)
  const out = html([
    ':::product 马头星云 Barnard 33（IC 434）',
    `图: ![马头星云（来源：img1.baidu.com） · 800×1000](/api/file/${id})`,
    ':::',
    '',
    '就是这张，800×1000。',
  ].join('\n'))
  /* 实测就是这么消失的：模型把标题写在围栏行，body 里只剩图，
     parseProduct 拿不到 name 返回 null → 整块连图一起没了，
     用户只看到「就是这张」，然后反复要求「贴出来」 */
  assert.match(out, new RegExp(`<img[^>]+src="/api/file/${id}\\?w=\\d+"`), '图必须显示')
  assert.match(out, /马头星云/)
})

test('产品卡：连名称都解析不出来时降级成正文，不许整块吞掉', () => {
  const id = 'c'.repeat(20)
  /* body 全是键值行 → parseProduct 必然返回 null，走的是降级分支 */
  const out = html([
    ':::product',
    `图: ![只剩一张图（来源：x.com） · 800×1000](/api/file/${id})`,
    ':::',
  ].join('\n'))
  assert.match(out, new RegExp(`<img[^>]+src="/api/file/${id}\\?w=\\d+"`), '降级后图仍要显示')
  assert.match(out, /cb-fallback/)
})

test('图组：解析不出条目但 body 里有图，降级成正文也不许吞掉', () => {
  const id = 'b'.repeat(20)
  const out = html([
    ':::gallery',
    `随便写点什么 ![一张图（来源：x.com） · 800×600](/api/file/${id})`,
    ':::',
  ].join('\n'))
  assert.match(out, new RegExp(`<img[^>]+src="/api/file/${id}\\?w=\\d+"`))
})

test('空产品卡（只有个「图:」没填东西）不该渲染成孤零零的「图:」', () => {
  const out = html([':::product', '图:', ':::', '', '正文照旧。'].join('\n'))
  assert.ok(!out.includes('图:'), '空壳不该露出来')
  assert.match(out, /正文照旧/)
})

test('会议条目：结论和纪要回到对话，并询问是否搭建工作流', async () => {
  const { ChatView } = await server.ssrLoadModule('/src/ChatView.tsx')
  const conversation = {
    id: 'c1',
    title: '闲鱼雷达',
    updatedAt: '刚刚',
    role: 'implementer',
    entries: [{
      id: 'm-mtg-1',
      kind: 'meeting',
      title: '会议结论',
      text: '结论：不拆独立包，先在包内按状态拆三个文件。',
      at: '20:31',
      meeting: { id: 'mtg-1', topic: '小工具要不要拆成独立包', minutesPath: 'docs/会议纪要-2026-12-08-2031.md', turns: 6 },
    }],
  }

  const out = renderToStaticMarkup(React.createElement(ChatView, {
    conversation,
    roleName: '实现工程师',
    onRegenerate() {},
    onEditUser() {},
    onRewind() {},
    onPickSample() {},
    onProposal() {},
    onDismissProposal() {},
    onEditRoles() {},
    onUndo() {},
    onPlanMeeting: async () => true,
  }))

  assert.match(out, /会议结论/)
  assert.match(out, /不拆独立包/)
  assert.match(out, /需要按这个方案搭建工作流吗/)
  assert.match(out, /确认搭建工作流/)
  assert.match(out, /docs\/会议纪要-2026-12-08-2031\.md/)
  assert.match(out, /6 次发言/)
})

test('新建工作区：有「浏览…」，目录没选时不给创建', async () => {
  const { WorkspaceDialog } = await server.ssrLoadModule('/src/WorkspaceDialog.tsx')
  const out = renderToStaticMarkup(React.createElement(WorkspaceDialog, {
    onClose() {},
    onCreate() {},
  }))

  assert.match(out, /浏览…/)
  assert.match(out, /agent 的读写和执行都只在这个目录下/)
  /* 目录为空时「创建」必须是禁用态：空目录会被服务当成自己的启动目录 */
  const create = out.match(/<button[^>]*class="primary"[^>]*>/)?.[0] ?? ''
  assert.match(create, /disabled/)
})

test('会议记录：查过的标「已查证」，没查的标「未查证」', async () => {
  const { MeetingView } = await server.ssrLoadModule('/src/MeetingView.tsx')
  const state = {
    meetingId: 'm1',
    topic: '接口能拿到哪些字段',
    seats: ['host', 'analyst', 'architect'],
    kind: 'decision',
    round: 1,
    speaking: null,
    running: false,
    hostThinking: false,
    log: [
      { id: 'l1', roleId: 'analyst', name: '调研员', round: 1, kind: 'talk', text: '查到了 itemId', evidence: [{ tool: 'web_fetch', ok: true }] },
      { id: 'l2', roleId: 'architect', name: '架构师', round: 1, kind: 'talk', text: '我认为该拆', evidence: [] },
    ],
    asking: null,
    result: null,
    streaming: null,
    error: null,
  }

  const out = renderToStaticMarkup(React.createElement(MeetingView, {
    state,
    onChange() {},
    onStart() {},
    onAnswer() {},
    onStop() {},
    onReset() {},
  }))

  assert.match(out, /已查证 1/)
  assert.match(out, /未查证/)
})

test('画布：只读工作区在工具栏给出提醒', async () => {
  const { FlowView } = await server.ssrLoadModule('/src/FlowView.tsx')
  const state = {
    blocks: [{ id: 'b1', kind: 'agent', roleId: 'implementer', label: '实现', x: 80, y: 160 }],
    edges: [], zoom: 1, panX: 0, panY: 0, running: false,
    activeIds: [], doneIds: [], startId: 'b1', log: [], progress: '', outputs: {},
  }
  const base = {
    state, onChange() {}, roles: [], canUndo: false,
    onUndo() {}, onOpenLibrary() {}, onRun() {}, onStop() {},
  }

  const blocked = renderToStaticMarkup(React.createElement(FlowView, { ...base, readOnly: true }))
  assert.match(blocked, /只读工作区 · 节点不能写文件/)

  const writable = renderToStaticMarkup(React.createElement(FlowView, { ...base, readOnly: false }))
  assert.doesNotMatch(writable, /只读工作区/)
})

test('用户贴图：气泡里出现本地代理的缩略图', async () => {
  const { ChatView } = await server.ssrLoadModule('/src/ChatView.tsx')
  const conversation = {
    id: 'c-img',
    title: '看图',
    updatedAt: '刚刚',
    role: 'implementer',
    entries: [{
      id: 'u1', kind: 'user', title: '你', text: '这是什么？', at: '21:00', images: ['abc123def456'],
    }],
  }

  const out = renderToStaticMarkup(React.createElement(ChatView, {
    conversation,
    roleName: '实现工程师',
    onRegenerate() {}, onEditUser() {}, onRewind() {}, onPickSample() {},
    onProposal() {}, onDismissProposal() {}, onEditRoles() {}, onUndo() {},
    onPlanMeeting: async () => true,
  }))

  assert.match(out, /class="bubble-images"/)
  assert.match(out, /\/api\/file\/abc123def456/)
})

test('贴图链路：chatSpec 必须把图片带到运行请求上', async () => {
  /* 用户实测：界面里图显示了，模型却回「这一轮没有附带任何图片」。
     根因是 chatSpec 没有 images 字段 —— 多出来的键被静默丢掉。 */
  const { chatSpec } = await server.ssrLoadModule('/src/runtime/spec.ts')

  const spec = chatSpec({
    id: 'r1',
    goal: '你看看我拍的怎么样',
    roleId: 'implementer',
    provider: 'deepseek',
    model: 'deepseek-chat',
    images: ['abc123def456'],
    history: [{ role: 'user', text: '看这张', images: ['aaaabbbbcccc'] }],
  })

  assert.deepEqual(spec.images, ['abc123def456'])
  assert.deepEqual(spec.history[0].images, ['aaaabbbbcccc'])

  const bare = chatSpec({ id: 'r2', goal: 'x', roleId: 'implementer', provider: 'deepseek', model: 'deepseek-chat' })
  assert.equal(bare.images, undefined)
})

test('危险命令：对话框里出现「允许执行」，并显示原命令', async () => {
  const { ChatView } = await server.ssrLoadModule('/src/ChatView.tsx')
  const conversation = {
    id: 'c-ap', title: '清理', updatedAt: '刚刚', role: 'implementer',
    entries: [{
      id: 'r1', kind: 'reply', title: '实现工程师', text: '我要清理一下根目录。', at: '10:20',
      approval: { id: 'ap-1', command: 'rm -rf /', reason: '递归删除根目录或家目录' },
    }],
  }

  const out = renderToStaticMarkup(React.createElement(ChatView, {
    conversation, roleName: '实现工程师',
    onRegenerate() {}, onEditUser() {}, onRewind() {}, onPickSample() {},
    onProposal() {}, onDismissProposal() {}, onEditRoles() {}, onUndo() {},
    onPlanMeeting: async () => true, onApprove() {},
  }))

  assert.match(out, /需要确认/)
  assert.match(out, /rm -rf \//)
  assert.match(out, /允许执行/)
  assert.match(out, /拒绝/)
})

test('围栏忘了写结尾：收尾后照样渲染表格，不能只剩骨架', () => {
  /* 模型偶尔漏掉结尾的 :::，之前会一直画灰条，内容全丢 */
  const text = [
    ':::compare',
    '| 方案 | 成本 |',
    '| --- | --- |',
    '| A | 3 |',
  ].join('\n')
  const out = html(text)
  assert.match(out, /<table>/)
  assert.match(out, /成本/)
  assert.equal(/cb-skeleton/.test(out), false, '收尾后不该再画骨架')
})

test('流式未闭合：仍然画骨架（内容还会长出来）', () => {
  const text = ':::compare\n| 方案 | 成本 |'
  const out = renderToStaticMarkup(React.createElement(Markdown, { text, streaming: true }))
  assert.match(out, /cb-skeleton/)
})
