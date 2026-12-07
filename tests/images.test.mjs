import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_IMAGE_BYTES, captionOf, imageId, isServeableId, readImage, saveImage, sniffMime,
} from '../server/images.ts'
import { fileIdOf, imageKind } from '../src/imageSrc.ts'

/** 图片通道：只认四种位图、按内容去重、可读回；外链一律不放行 */

const png = (extra = 0) => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 1),
  Buffer.alloc(extra, 2),
])
const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 3)])
const gif = () => Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(32, 4)])
const webp = () => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4, 0), Buffer.from('WEBP'), Buffer.alloc(32, 5)])

test('魔数嗅探：认四种位图，拒 HTML 与 SVG', () => {
  assert.equal(sniffMime(png()), 'image/png')
  assert.equal(sniffMime(jpeg()), 'image/jpeg')
  assert.equal(sniffMime(gif()), 'image/gif')
  assert.equal(sniffMime(webp()), 'image/webp')
  /* 伪装成图片的文本一律拒：防「Content-Type 说 image 实际是页面/脚本」 */
  assert.equal(sniffMime(Buffer.from('<html><body>hi</body></html>')), null)
  assert.equal(sniffMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null)
})

test('落盘与读回：同一张图只存一份，id 由内容决定', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-img-'))
  try {
    const a = await saveImage(png(), dir)
    const b = await saveImage(png(), dir)
    assert.equal(a.id, b.id)
    assert.equal(a.id, imageId(png()))
    assert.equal(a.mime, 'image/png')

    const found = await readImage(a.id, dir)
    assert.ok(found)
    assert.equal(found.mime, 'image/png')
    assert.equal(found.buffer.length, png().length)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('超过 8MB 直接拒，不落盘', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-img-'))
  try {
    const huge = png(MAX_IMAGE_BYTES)
    await assert.rejects(() => saveImage(huge, dir), /图片过大/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('id 形状校验：只接受 20 位十六进制，防目录穿越', async () => {
  assert.equal(isServeableId('a'.repeat(20)), true)
  assert.equal(isServeableId('../etc/passwd'), false)
  assert.equal(isServeableId('a'.repeat(19)), false)
  assert.equal(await readImage('../../etc/passwd', '/tmp'), null)
})

test('captionOf：机型/镜头/参数按固定顺序拼接，ISO 带前缀', () => {
  const caption = captionOf({
    id: 'x', mime: 'image/jpeg', bytes: 1, width: 1800, height: 1200,
    exif: { 机型: 'SONY ILCE-7RM2', 镜头: 'FE 90mm', 光圈: 'f/2.2', 快门: '1/399s', ISO: 'ISO200' },
  })
  assert.match(caption, /ILCE-7RM2/)
  assert.match(caption, /f\/2\.2/)
  assert.match(caption, /ISO200/)
  assert.match(caption, /1800×1200/)
})

test('渲染放行规则：本地代理放行、白名单 https 放行、其余外链拦', () => {
  assert.equal(imageKind(`/api/file/${'a'.repeat(20)}`), 'local')
  assert.equal(imageKind('https://raw.githubusercontent.com/a/b.png'), 'remote')
  assert.equal(imageKind('https://img5.pcpop.com/x.jpg'), 'blocked')
  assert.equal(imageKind('http://img5.pcpop.com/x.jpg'), 'blocked')
  assert.equal(imageKind('javascript:alert(1)'), 'blocked')
  assert.equal(fileIdOf(`/api/file/${'b'.repeat(20)}`), 'b'.repeat(20))
  assert.equal(fileIdOf('/api/file/nope'), null)
})
