/**
 * 行级 diff 断言。这段逻辑不难但很容易写错（行号、前后缀重叠加、空文件），
 * 所以边界都要钉住 —— 界面上的 +/- 一旦错位，用户会以为改错了文件。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { diffLines, diffStat, withContext } from '../src/diff.ts'

const shape = (lines) => lines.map((line) => `${line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}${line.text}`).join('\n')

test('改一行：只标那一行，上下文照旧', () => {
  const out = diffLines('a\nb\nc', 'a\nB\nc')
  assert.equal(shape(out), ' a\n-b\n+B\n c')
  const changed = out.find((line) => line.type === 'del')
  assert.equal(changed.oldNo, 2)
  assert.equal(out.find((line) => line.type === 'add').newNo, 2)
})

test('只在末尾追加：不应有任何删除行', () => {
  const out = diffLines('a\nb', 'a\nb\nc')
  assert.equal(shape(out), ' a\n b\n+c')
  assert.equal(diffStat(out).removed, 0)
  assert.equal(diffStat(out).added, 1)
})

test('从空文件新建', () => {
  const out = diffLines('', 'x\ny')
  assert.equal(shape(out), '+x\n+y')
  assert.equal(diffStat(out).added, 2)
})

test('清空文件', () => {
  const out = diffLines('x\ny', '')
  assert.equal(shape(out), '-x\n-y')
  assert.equal(diffStat(out).removed, 2)
})

test('完全相同：全是 same，不该冒出一增一删', () => {
  const out = diffLines('a\nb\nc', 'a\nb\nc')
  assert.equal(out.every((line) => line.type === 'same'), true)
  assert.deepEqual(diffStat(out), { added: 0, removed: 0 })
})

test('中间插一段：前后缀都要留在原位，行号不能错位', () => {
  const out = diffLines('1\n2\n5', '1\n2\n3\n4\n5')
  assert.equal(shape(out), ' 1\n 2\n+3\n+4\n 5')
  /* 最后那行 5：旧第 3 行、新第 5 行 */
  const last = out[out.length - 1]
  assert.equal(last.oldNo, 3)
  assert.equal(last.newNo, 5)
})

test('前后缀重叠时不会重复计数（只改中间一个字符的情况）', () => {
  /* before 与 after 共享前缀 "x"、共享后缀 "x" —— 剥前缀后不能把同一行再算进后缀 */
  const out = diffLines('x\nx\nx', 'x\nx\nx')
  assert.equal(out.length, 3)

  const changed = diffLines('x\na\nx', 'x\nb\nx')
  assert.equal(shape(changed), ' x\n-a\n+b\n x')
})

test('大文件不做 LCS，但要把改动范围标出来（不能卡住）', () => {
  const bigBefore = Array.from({ length: 900 }, (_, i) => `line ${i}`).join('\n')
  const bigAfter = Array.from({ length: 900 }, (_, i) => `line ${i === 450 ? 'CHANGED' : i}`).join('\n')
  const out = diffLines(bigBefore, bigAfter)
  /* 剥掉前后缀之后中间只剩 1 行，不会走大文件分支 */
  assert.equal(diffStat(out).added, 1)
  assert.equal(diffStat(out).removed, 1)

  /* 真的整块替换：两边中间段都很长 */
  const allA = Array.from({ length: 600 }, (_, i) => `a${i}`).join('\n')
  const allB = Array.from({ length: 600 }, (_, i) => `b${i}`).join('\n')
  const block = diffLines(allA, allB)
  assert.equal(diffStat(block).removed, 600)
  assert.equal(diffStat(block).added, 600)
})

test('withContext：只留改动附近的行', () => {
  const lines = diffLines(
    Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n'),
    Array.from({ length: 30 }, (_, i) => (i === 15 ? 'X' : `l${i}`)).join('\n'),
  )
  const trimmed = withContext(lines, 2)
  /* 1 行删除 + 1 行新增 + 前后各 2 行上下文 */
  assert.equal(trimmed.length, 6)
})
