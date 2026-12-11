import test from 'node:test'
import assert from 'node:assert/strict'
import { hexagramOf, lineOf, readLiuyao } from '../src/formLiuyao.ts'

/* ── 单爻 ── */

test('三枚之和决定爻：6 老阴变、7 少阳、8 少阴、9 老阳变', () => {
  assert.deepEqual(lineOf([2, 2, 2]), { value: 6, yang: false, changing: true, mark: '✕' })
  assert.deepEqual(lineOf([2, 2, 3]), { value: 7, yang: true, changing: false, mark: '' })
  assert.deepEqual(lineOf([2, 3, 3]), { value: 8, yang: false, changing: false, mark: '' })
  assert.deepEqual(lineOf([3, 3, 3]), { value: 9, yang: true, changing: true, mark: '○' })
})

test('顺序不影响结果（三枚之和是可交换的）', () => {
  assert.deepEqual(lineOf([3, 2, 2]), lineOf([2, 3, 2]))
})

test('不足三抽返回 null，界面据此显示「还没填完」', () => {
  assert.equal(lineOf([]), null)
  assert.equal(lineOf([2, 2]), null)
})

/* ── 卦名表 ── */

test('八纯卦用「X为Y」格式', () => {
  assert.equal(hexagramOf([true, true, true, true, true, true]).full, '乾为天')
  assert.equal(hexagramOf([false, false, false, false, false, false]).full, '坤为地')
  assert.equal(hexagramOf([true, false, true, true, false, true]).full, '离为火')
})

test('上下卦组合按「上象 + 下象 + 卦名」拼全名', () => {
  /* 上离下兑 = 火泽睽 */
  const kui = hexagramOf([true, true, false, true, false, true])
  assert.equal(kui.name, '睽')
  assert.equal(kui.full, '火泽睽')
  assert.equal(kui.upper.name, '离')
  assert.equal(kui.lower.name, '兑')

  /* 上坎下乾 = 水天需 */
  const xu = hexagramOf([true, true, true, false, true, false])
  assert.equal(xu.name, '需')
  assert.equal(xu.full, '水天需')
})

/* ── 全流程：睽 → 鼎 ── */

test('完整起卦：18 抽推出本卦「睽」、变初爻三爻、之卦「鼎」', () => {
  const draws = [
    [3, 3, 3], // 初爻 9 老阳 → 变
    [2, 2, 3], // 二爻 7 少阳
    [2, 2, 2], // 三爻 6 老阴 → 变
    [2, 2, 3], // 四爻 7
    [2, 3, 3], // 五爻 8
    [2, 2, 3], // 上爻 7
  ]
  const reading = readLiuyao(draws)

  assert.equal(reading.complete, true)
  assert.equal(reading.primary?.name, '睽')
  assert.equal(reading.primary?.full, '火泽睽')
  assert.deepEqual(reading.changing, ['初爻', '三爻'])
  assert.equal(reading.changed?.name, '鼎')
  assert.equal(reading.changed?.full, '火风鼎')
  assert.match(reading.text, /本卦 上离下兑「睽」/)
  assert.match(reading.text, /变爻 初爻、三爻 → 之卦「鼎」/)
})

test('静卦（无变爻）不给之卦，并明说「六爻皆静」', () => {
  const reading = readLiuyao(Array.from({ length: 6 }, () => [2, 2, 3]))
  assert.equal(reading.complete, true)
  assert.equal(reading.primary?.full, '乾为天')
  assert.equal(reading.changed, null)
  assert.match(reading.text, /六爻皆静/)
})

test('填一半就返回 complete=false，且已经填的爻要能看见', () => {
  const reading = readLiuyao([[3, 3, 3], [2, 2, 3], [], [], [], []])
  assert.equal(reading.complete, false)
  assert.equal(reading.primary, null)
  assert.equal(reading.lines[0]?.value, 9)
  assert.equal(reading.lines[1]?.value, 7)
  assert.equal(reading.lines[2], null)
})

test('六十四卦表：每一格都能查到名字，没有 undefined', () => {
  for (let mask = 0; mask < 64; mask += 1) {
    const yangs = Array.from({ length: 6 }, (_, i) => Boolean((mask >> i) & 1))
    const hex = hexagramOf(yangs)
    assert.ok(hex.name && hex.name !== '?', `mask ${mask} 没查到卦名`)
    assert.ok(hex.full.length >= 2)
  }
})
