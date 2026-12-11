/**
 * 「说做了却没做」的判定。
 *
 * 核心是数字：模型编执行记录时最爱用量出来的数（213,784 字节、2,861.6 km）。
 * 但字面比对会误伤 —— 它会把 2861.6 写成「2,862」，于是整段回答被打回，
 * 连里面已经画好的产物一起折叠（2026-12-11 实测）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { unsupportedClaim } from '../server/execute.ts'

test('四舍五入不算编造：evidence 是 2861.6，正文写 2,862', async () => {
  const verdict = await unsupportedClaim('临界半径 2,862 km。', 1, 'theta=4.761 r= 2861.6 km TOTAL')
  assert.equal(verdict, null)
})

test('差得远仍然拦：正文写 9,999，evidence 里只有 2861.6', async () => {
  const verdict = await unsupportedClaim('临界半径 9,999 km。', 1, 'theta=4.761 r= 2861.6 km')
  assert.match(String(verdict), /9,999/)
})

test('字面能对上的直接放行', async () => {
  const verdict = await unsupportedClaim('共 213,784 字节。', 1, 'wrote 213,784 bytes')
  assert.equal(verdict, null)
})

test('凭空写的完成声明仍然拦', async () => {
  const verdict = await unsupportedClaim('已删除旧目录。', 0, '（没有工具输出）')
  assert.match(String(verdict), /一次工具都没调/)
})
