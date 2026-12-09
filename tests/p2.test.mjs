import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isTrustedRequest } from '../server/trust.ts'
import { parseOpenItems } from '../server/meeting/openItems.ts'
import { dueNow, timeValid } from '../server/schedules.ts'
import { readThumb, saveImage } from '../server/images.ts'

/** P2：本机来源校验、未决项归属、定时命中、缩略图 */

test('来源校验：只接受本机 Host，改状态要求本机 Origin', () => {
  assert.equal(isTrustedRequest('GET', undefined, '127.0.0.1:8787'), true)
  assert.equal(isTrustedRequest('POST', 'http://127.0.0.1:5179', '127.0.0.1:8787'), true)
  assert.equal(isTrustedRequest('POST', 'http://localhost:5179', 'localhost:8787'), true)
  /* 别的网站想驱动本机 agent */
  assert.equal(isTrustedRequest('POST', 'https://evil.com', '127.0.0.1:8787'), false)
  /* DNS rebinding：Host 不是本机 */
  assert.equal(isTrustedRequest('GET', undefined, 'evil.com'), false)
  /* curl / 本机脚本没有 Origin */
  assert.equal(isTrustedRequest('POST', undefined, '127.0.0.1:8787'), true)
})

test('未决项：解析负责人与截止', () => {
  const items = parseOpenItems([
    '## 结论',
    '定稿。',
    '## 未决项',
    '- [ ] 实测手机端接口能否拿到字段 — 负责人：调研员 — 截止：下次会前',
    '- [ ] 补一版压测数据',
  ].join('\n'))

  assert.equal(items.length, 2)
  assert.equal(items[0].text, '实测手机端接口能否拿到字段')
  assert.equal(items[0].owner, '调研员')
  assert.equal(items[0].due, '下次会前')
  assert.equal(items[1].owner, undefined)
})

test('定时：时间格式与「同一天只跑一次」', () => {
  assert.equal(timeValid('09:00'), true)
  assert.equal(timeValid('24:00'), false)
  const job = { enabled: true, time: '09:30', lastRunAt: undefined }
  assert.equal(dueNow(job, new Date(2026, 11, 9, 9, 30)), true)
  assert.equal(dueNow(job, new Date(2026, 11, 9, 9, 31)), false)
  assert.equal(dueNow({ ...job, lastRunAt: new Date(2026, 11, 9, 9, 30).getTime() }, new Date(2026, 11, 9, 9, 30)), false)
  assert.equal(dueNow({ ...job, enabled: false }, new Date(2026, 11, 9, 9, 30)), false)
})

test('缩略图：小图、webp、有缓存', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-thumb-'))
  try {
    const sharp = (await import('sharp')).default
    const png = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#336699' } }).png().toBuffer()
    const saved = await saveImage(png, root)

    const thumb = await readThumb(saved.id, 480, root)
    assert.equal(thumb?.mime, 'image/webp')
    assert.ok((thumb?.buffer.length ?? 0) > 0)
    assert.ok((thumb?.buffer.length ?? 0) < png.length)

    const again = await readThumb(saved.id, 480, root)
    assert.deepEqual(again?.buffer, thumb?.buffer)
    assert.equal(again?.mime, 'image/webp')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
