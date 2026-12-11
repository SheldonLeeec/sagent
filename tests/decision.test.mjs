/**
 * 决策层的标注集。
 *
 * 断言的重点不是「能不能选中某个形状」，而是两件会毁掉体验的事：
 * ① 该出的时候没出（能力白做）② 不该出的时候出了（用户开始滑着跳过）。
 * 第二类比第一类严重，所以「必不出」那一档写得比「必出」更狠。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { decide, explain } from '../server/decision.ts'

const run = (userTurn, text, extra = {}) => decide({ text, userTurn, ...extra })

/* ── 必出：不出就是能力缺失 ── */

test('登月流程 → 步骤条', () => {
  const out = run(
    '阿波罗计划具体是怎么一步步登月的？',
    '整个过程分三段。第一步是发射入轨，约 11 分钟进入停泊轨道。\n然后 TLI 点火进入地月转移。\n最后再入溅落。',
  )
  assert.equal(out.length, 1)
  assert.equal(out[0].shape, 'steps')
  assert.equal(out[0].role, 'overview')
})

test('三级结构 → 示意图', () => {
  const out = run(
    '土星五号的三级结构是怎么分工的？',
    '火箭从上到下包括：逃逸塔、指令舱、服务舱、登月舱、第三级、第二级、第一级。\n每一级烧完就抛掉，剩下的继续加速。',
  )
  assert.equal(out[0].shape, 'svg')
  assert.equal(out[0].role, 'overview')
})

test('方案对比 → 表格', () => {
  const out = run(
    '帮我把这三个方案对比一下',
    '- 方案 A：自建，成本高一倍，可控性最好\n- 方案 B：现成服务，半天上手\n- 方案 C：社区方案，文档不全',
  )
  assert.equal(out[0].shape, 'table')
  assert.equal(out[0].role, 'evidence')
})

test('要拖参数看变化 → 交互产物', () => {
  const out = run(
    '月相是怎么变的？我想自己拖着看',
    '一个朔望月 29.53 天，亮面始终朝向太阳那一侧。\n拖日期就能看到亮面比例变化。',
  )
  assert.equal(out[0].shape, 'interactive')
})

test('问外观 → 设计稿', () => {
  const out = run(
    '帮我做个博客首页的设计，要安静的阅读感',
    '做了一版暖白纸感的：标题用衬线，正文无衬线。\n导航只有三个入口。\n首屏留白加大。',
  )
  assert.equal(out[0].shape, 'mockup')
})

test('数值多 → 趋势图', () => {
  const out = run(
    '这几个月的增长怎么看',
    '一月 12%、二月 18%、三月 26%、四月 31%、五月 38%，一直在涨。',
  )
  assert.equal(out[0].shape, 'chart')
})

test('缺用户信息 → 表单', () => {
  const out = run(
    '帮我算这个配置能不能拍到那个目标',
    '这取决于你的赤道仪型号和主镜焦距。\n需要你告诉我相机像元大小，我才能算采样率。',
  )
  assert.ok(out.some((item) => item.shape === 'form'))
  assert.equal(out.find((item) => item.shape === 'form')?.role, 'input')
})

test('起卦 → 表单（收集型）', () => {
  const out = run(
    '帮我起一卦，看看要不要接这个项目',
    '每爻抛三枚铜钱，背面记阳、字面记阴。\n需要你把六爻的结果填进来。\n填完我按卦象解。',
  )
  assert.ok(out.some((item) => item.shape === 'form'))
})

/* ── 必不出：出了就是噪音 ── */

test('问判断 → 不画', () => {
  assert.deepEqual(run('你觉得这三个方案哪个好？', '我倾向 B，因为你要的是这周就能用。方案 A 的迁移成本会吃掉两周。'), [])
})

test('问理由且正文很短 → 不画', () => {
  assert.deepEqual(run('为什么会这样？', '因为没有外力。'), [])
})

test('寒暄 → 不画', () => {
  assert.deepEqual(run('谢谢', '不客气，随时叫我。'), [])
})

test('短问答 → 不画（正文不够长）', () => {
  assert.deepEqual(run('这句话怎么翻译？', 'It means hello.'), [])
})

test('代码小改 → 不画', () => {
  assert.deepEqual(run('帮我改一下这个函数的命名', '改成 parseArtifact 就行。'), [])
})

test('事实性提问 → 不画', () => {
  assert.deepEqual(run('今天几号', '12 月 11 日，星期五。'), [])
})

test('问报错含义但没结构 → 不画', () => {
  assert.deepEqual(run('这个报错什么意思', '是端口被占了，换个端口就行。'), [])
})

test('让重复上一轮的数字 → 不画', () => {
  assert.deepEqual(run('把刚才那个数字再念一遍', '4.00 kg·m/s。'), [])
})

test('用户只说「继续」→ 不画（没给动作信号）', () => {
  assert.deepEqual(
    run('嗯，继续', '- 第一点\n- 第二点\n- 第三点\n- 第四点，这些都讲完了。'),
    [],
  )
})

test('问是否靠谱 → 不画', () => {
  assert.deepEqual(run('这个方案靠不靠谱？', '从三个角度看都站得住。\n成本可控，风险有限，时间够。'), [])
})

/* ── 边界：行为要可预期，不追求「对」 ── */

test('结构很足但用户只问「是什么」→ 仍然给（形状由结构决定）', () => {
  const out = run('这个流程是什么', '第一步收集，然后清洗，接着建模，最后上线。')
  assert.equal(out.length, 1)
  assert.equal(out[0].shape, 'steps')
})

test('前三轮已经用过 overview → 这一轮跳过', () => {
  const out = run(
    '这个流程怎么走',
    '第一步收集，然后清洗，接着建模，最后上线。',
    { recentRoles: ['overview'] },
  )
  assert.deepEqual(out, [])
})

test('角色不重复：同一回答里不会出现两个证据', () => {
  const out = run(
    '对比一下这几个数',
    '- A 12%\n- B 18%\n- C 26%\n- D 31%',
  )
  const roles = out.map((item) => item.role)
  assert.equal(new Set(roles).size, roles.length)
})

test('上限 3：再复杂也不会甩四张', () => {
  const out = run(
    '这几张图怎么设计，顺便算一下数值',
    '- 甲 12%\n- 乙 18%\n- 丙 26%\n需要你的屏幕宽度才能定断点。',
  )
  assert.ok(out.length <= 3)
})

test('解释接口：能说清为什么', () => {
  const lines = explain({ text: '第一步，然后第二步。', userTurn: '怎么做' })
  assert.ok(lines.some((line) => line.includes('下一步')))
  assert.ok(lines.some((line) => line.includes('先后')))
})

test('确定性：同一输入跑两次结果一致', () => {
  const features = { userTurn: '这三步怎么做', text: '第一步 A，然后 B，最后 C。' }
  assert.deepEqual(decide(features), decide(features))
})

/* ── 追问型：模型在向用户收集，这时候该出表 ── */

test('模型反问「你更看重哪个」→ 出一张待填表', () => {
  const out = run(
    '帮我写篇拍星的文章',
    '这篇可以有几种写法，你更看重哪一种？是讲过程，还是讲器材？',
  )
  const form = out.find((item) => item.shape === 'form')
  assert.ok(form, '应给表单')
  assert.equal(form.role, 'input')
})

test('判断类提问里在收集偏好：不该被反向闸门拦死', () => {
  const out = run(
    '这两个方案你觉得哪个好',
    '两个都能做，但在动手前我想确认一下：你更在意上线速度，还是后期的维护成本？',
  )
  assert.ok(out.some((item) => item.shape === 'form'), '收集偏好时应该放行')
})

test('判断类提问但没有收集：仍然不出图', () => {
  const out = run(
    '你觉得这个方案靠谱吗',
    '整体靠谱。风险集中在上游依赖，如果那家服务停了，整条链路要重做。',
  )
  assert.deepEqual(out, [])
})

test('一句「你觉得呢」不算收集，不要硬塞一张表', () => {
  const out = run(
    '这两个方案你觉得哪个好',
    '我更倾向第一个。第二个的维护成本会随时间上升。你觉得呢？',
  )
  assert.equal(out.filter((item) => item.shape === 'form').length, 0)
})

test('待填和总览可以同时出现（不同角色，不冲突）', () => {
  const out = run(
    '帮我设计个页面，需要什么告诉我',
    '先确认两件事，你更想要深色还是浅色？另外这是第一步，然后第二步再调排版。',
  )
  const shapes = out.map((item) => item.shape)
  assert.ok(shapes.includes('form'), '缺信息时要有表')
  assert.ok(shapes.includes('mockup'), '问外观时要有稿')
  assert.ok(out.length <= 3)
})

test('「帮我写…」这类做东西的请求能通过第一道闸门', () => {
  const out = run('帮我写一份发布说明', '你更希望是给内部看，还是对外发布？')
  assert.ok(out.some((item) => item.shape === 'form'))
})

test('explanin 能看出「在反问用户」', () => {
  const lines = explain({ text: '你更想要哪种排版？', userTurn: '帮我排版' })
  assert.ok(lines.some((line) => line.includes('反问')))
})

/* ── 模板路由 ── */

test('问六爻/起卦 → 直接点名 liuyao 模板，不走闸门', () => {
  const out = decide({ userTurn: '帮我起一卦看看最近的运势', text: '' })
  assert.equal(out.length, 1)
  assert.equal(out[0].shape, 'form')
  assert.equal(out[0].template, 'liuyao')
})

test('模板路由不看正文长度：正文是空的也能判', () => {
  const out = decide({ userTurn: '六爻怎么起', text: '' })
  assert.equal(out[0]?.template, 'liuyao')
})

test('不相干的请求不会被模板路由误伤', () => {
  const out = decide({ userTurn: '讲讲阿波罗登月的流程', text: '第一步是发射，然后进入停泊轨道，接着做地月转移。' })
  assert.ok(!out.some((item) => item.template === 'liuyao'))
})

/* ── 空间关系：不需要动手，但表格表达不了 ── */

test('月食原理 → 静态 SVG，不是表格（2026-12-11 实测：模型只给了 markdown 表格）', () => {
  const out = run(
    '给我展示一下月食的原理',
    '地球在背后投出一个圆锥形的影子。本影锥在月球距离处直径约是月球的 2.6 倍。'
    + '月球轨道相对黄道面倾斜约 5.1°，多数满月从影子上下方掠过。',
  )
  assert.equal(out[0]?.shape, 'svg')
  assert.equal(out[0]?.role, 'overview')
})

test('「展示」也算「做」：不该被第一道闸门拦掉', () => {
  const out = run('展示一下地球的影锥', '本影和半影是两个同轴的锥。')
  assert.ok(out.length > 0)
})

test('纯解释且没有空间关系：仍然不出图', () => {
  const out = run(
    '为什么天是蓝的',
    '大气分子对短波长的散射更强，蓝光被散射到各个方向，所以你抬头看到的是蓝的。',
  )
  assert.deepEqual(out, [])
})

test('有并列项的普通对比仍然给表格，不被空间规则抢走', () => {
  const out = run(
    '对比一下这几种存储',
    '| 类型 | 速度 | 成本 |\n| SSD | 快 | 高 |\n| HDD | 慢 | 低 |\n| 磁带 | 最慢 | 最低 |',
  )
  assert.equal(out[0]?.shape, 'table')
})
