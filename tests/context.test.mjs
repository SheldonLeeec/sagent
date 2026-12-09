/**
 * 上下文断言：历史裁剪要从最新往回留，且如实报告丢了多少。
 * 工作区地图要真的列出文件，不是空字符串。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSystemPrompt, buildWorkspaceMap, estimateTokens, trimHistory } from '../server/context.ts'

const turn = (text) => ({ role: 'user', text })

test('历史裁剪：预算够就全留', () => {
  const history = [turn('a'), turn('bb'), turn('ccc')]
  const result = trimHistory(history, 100)
  assert.equal(result.turns.length, 3)
  assert.equal(result.dropped, 0)
})

test('历史裁剪：从最旧的开始丢，保留最近的', () => {
  const history = [turn('a'.repeat(50)), turn('b'.repeat(50)), turn('c'.repeat(50))]
  const result = trimHistory(history, 120)
  assert.equal(result.turns.length, 2)
  assert.equal(result.turns[0].text[0], 'b')
  assert.equal(result.turns[1].text[0], 'c')
  assert.equal(result.dropped, 1)
  assert.equal(result.droppedChars, 50)
})

test('历史裁剪：单条就超预算时不吞掉全部', () => {
  const result = trimHistory([turn('x'.repeat(500))], 100)
  assert.equal(result.turns.length, 0)
  assert.equal(result.dropped, 1)
})

test('token 估算随长度增长', () => {
  assert.ok(estimateTokens('x'.repeat(100)) > estimateTokens('x'.repeat(10)))
})

test('模式判断排在规则表前面，并且给出可数的触发线', () => {
  const prompt = buildSystemPrompt({
    roleId: 'implementer',
    fullAccess: true,
    workspaceDir: 'D:/work',
    map: { text: '', files: 0 },
    roster: [{ id: 'architect', name: '架构师', group: '研发' }],
  })
  const mode = prompt.indexOf('动手之前')
  const rules = prompt.indexOf('规则：')
  assert.ok(mode > 0, '没有模式判断这一节')
  assert.ok(mode < rules, '模式判断必须排在规则表之前')
  /* 只讲道理不管用：实测它会把四阶段的活一口气做完，所以必须留下可数的线 */
  assert.match(prompt, /3 个以上阶段/)
  assert.match(prompt, /10 次以上工具调用/)
  assert.match(prompt, /第一次 write_file/)
})

test('工作区地图列出目录与文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-map-'))
  try {
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
    await writeFile(join(root, 'README.md'), '# hi\n', 'utf8')

    const map = await buildWorkspaceMap(root)
    assert.equal(map.files, 2)
    assert.match(map.text, /src\//)
    assert.match(map.text, /a\.ts/)
    assert.match(map.text, /README\.md/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('工作区地图受字符预算限制', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-map2-'))
  try {
    for (let i = 0; i < 30; i++) {
      await writeFile(join(root, `file-${i}.txt`), 'x', 'utf8')
    }
    const map = await buildWorkspaceMap(root, 120)
    assert.ok(map.text.length <= 140)
    assert.equal(map.truncated, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('会议结论进上下文：议题、结论、纪要路径都在，且不许再说看不到', () => {
  const prompt = buildSystemPrompt({
    roleId: 'implementer',
    fullAccess: true,
    workspaceDir: 'D:/work',
    map: { text: '', files: 0 },
    meetings: [{
      topic: '闲鱼雷达的架构',
      result: '契约定稿：cursor 不透明，A 级缺失即丢弃。',
      minutesPath: 'docs/会议纪要-2026-12-08-2003-闲鱼雷达.md',
      endedAt: Date.parse('2026-12-08T12:03:00Z'),
      turns: 6,
    }],
  })
  assert.match(prompt, /本对话开过的会/)
  assert.match(prompt, /契约定稿/)
  assert.match(prompt, /docs\/会议纪要-2026-12-08-2003-闲鱼雷达\.md/)
  assert.match(prompt, /不要让用户把纪要贴一遍/)
})

test('没开过会时不留空段', () => {
  const prompt = buildSystemPrompt({
    roleId: 'implementer',
    fullAccess: true,
    workspaceDir: 'D:/work',
    map: { text: '', files: 0 },
  })
  assert.doesNotMatch(prompt, /本对话开过的会/)
})

/* ---------- E1 / E4：提示词里关于「想多深」的措辞 ---------- */

const depthPrompt = () => buildSystemPrompt({
  roleId: 'implementer',
  fullAccess: true,
  workspaceDir: 'D:/work',
  map: { text: '', files: 0 },
})

test('去掉「别翻仓库」的绝对禁令：该看的要看', () => {
  const prompt = depthPrompt()
  assert.doesNotMatch(prompt, /为了显得严谨而把仓库翻一遍/, '这条会把「少看」写成美德')
  assert.match(prompt, /读到能说清为止/)
  assert.match(prompt, /读三五个文件是应该的/)
})

test('「简短」只约束表达，不约束调查', () => {
  const prompt = depthPrompt()
  assert.match(prompt, /表达要短，但\*\*调查不必短\*\*/)
  assert.match(prompt, /别用「看起来没问题」代替「我跑过了」/)
})

test('有不确定性要标出来，不许编一个圆得过去的答案', () => {
  const prompt = depthPrompt()
  assert.match(prompt, /我假设 X/)
  assert.match(prompt, /不确定就说不知道/)
  assert.match(prompt, /读不到就说缺什么/)
})

test('改过文件要验，验不了要写「未验证」', () => {
  const prompt = depthPrompt()
  assert.match(prompt, /改过文件就要验/)
  assert.match(prompt, /未验证/)
})

test('提示词最前面就有「别编执行记录」这条', () => {
  const prompt = depthPrompt()
  const head = prompt.slice(0, prompt.indexOf('规则：'))
  assert.match(head, /先看这一轮的工具结果/)
  assert.match(head, /编一条执行记录/)
})
