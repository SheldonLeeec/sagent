import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_IMAGE_BYTES, captionOf, dropMissingImageRefs, imageExists, imageId, imageSize, isPlaceholder,
  isServeableId, readImage, saveImage, sniffMime,
} from '../server/images.ts'
import { fileIdOf, imageKind } from '../src/imageSrc.ts'

/** 图片通道：只认四种位图、按内容去重、可读回；外链一律不放行 */

/* 只造头部够解析、体积过占位图门槛的假图 —— 不追求能被解码，追求判定逻辑可断言 */
const png = (extra = 4096, width = 800, height = 600) => {
  const buffer = Buffer.alloc(24 + extra, 1)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0)
  buffer.write('IHDR', 12, 'ascii')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

/** 带 SOF0 的 JPEG：FFD8 + APP0(len 4) + SOF0(高/宽) + 填充 */
const jpegSized = (width = 1600, height = 1067, extra = 4096) => {
  const head = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
  ])
  return Buffer.concat([head, Buffer.alloc(extra, 3), Buffer.from([0xff, 0xd9])])
}

const jpeg = () => jpegSized()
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

test('尺寸解析：png / jpeg 都能读出宽高（不依赖解码库）', () => {
  assert.deepEqual(imageSize(png(0, 1280, 835), 'image/png'), { width: 1280, height: 835 })
  assert.deepEqual(imageSize(jpegSized(1600, 1067), 'image/jpeg'), { width: 1600, height: 1067 })
  /* 认不出来就返回 null，让调用方按体积兜底 */
  assert.equal(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]), 'image/jpeg'), null)
})

test('占位图拦截：24×24 的图床小图标不能当样片存下来', async () => {
  /* 实测 360 图片对盗链会回一个 130 字节、24×24 的 PNG —— 能过魔数，但是个空块 */
  const stub = png(106, 24, 24)
  assert.equal(stub.length, 130)
  assert.match(String(isPlaceholder(stub, 'image/png')), /占位图|缩略图/)

  const dir = await mkdtemp(join(tmpdir(), 'sagent-img-'))
  try {
    await assert.rejects(() => saveImage(stub, dir), /占位图|缩略图/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  /* 正常的照片尺寸不该被误伤 */
  assert.equal(isPlaceholder(png(4096, 640, 427), 'image/png'), null)
  assert.equal(isPlaceholder(jpegSized(1600, 1067), 'image/jpeg'), null)
})

test('失效引用清洗：磁盘上没有的 id 会被换掉，有效的原样留下', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-img-'))
  try {
    const saved = await saveImage(png(4096, 800, 600), dir)
    const ghost = 'deadbeef'.repeat(2) + 'dead'  // 20 位，但没落过盘
    const text = [
      '第一张是有效的：',
      `![蒙娜丽莎](/api/file/${saved.id})`,
      '第二张是编的：',
      `![编出来的图](/api/file/${ghost})`,
      `裸地址也要清：/api/file/${ghost}`,
    ].join('\n')

    const result = await dropMissingImageRefs(text, dir)
    assert.ok(result.text.includes(`/api/file/${saved.id}`), '有效地址不能被误删')
    assert.ok(!result.text.includes(ghost), '不存在的地址必须清掉')
    assert.match(result.text, /图片未取到/)
    assert.equal(result.dropped.length, 1)
    assert.equal(result.dropped[0], '编出来的图')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('全部有效时不做任何改动（避免无谓的整段替换）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-img-'))
  try {
    const saved = await saveImage(png(4096, 800, 600), dir)
    const text = `![ok](/api/file/${saved.id})`
    const result = await dropMissingImageRefs(text, dir)
    assert.equal(result.text, text)
    assert.deepEqual(result.dropped, [])
    assert.equal(await imageExists(saved.id, dir), true)
    assert.equal(await imageExists('0'.repeat(20), dir), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('PNG/WebP 没有 EXIF，也要能从文件头补出尺寸（图注要能显示）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-img-'))
  try {
    const saved = await saveImage(png(4096, 1280, 835), dir)
    assert.equal(saved.width, 1280)
    assert.equal(saved.height, 835)
    assert.match(captionOf(saved), /1280×835/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const imagesModule = await import('../server/images.ts')

test('兜底：取到过图但正文一个有效地址都没有，就补在末尾', () => {
  const { appendDeliveredImages } = imagesModule
  const lines = [
    `![故宫雪景（来源：a.com） · 1280×853](/api/file/${'a'.repeat(20)})`,
    `![角楼（来源：b.com） · 1280×853](/api/file/${'b'.repeat(20)})`,
  ]

  /* 模型写了占位符：补 */
  const placeholder = appendDeliveredImages('图在这里：\n[图]\n[图]', lines)
  assert.match(placeholder, /图在这里（取到 2 张）/)
  assert.match(placeholder, new RegExp(`/api/file/${'a'.repeat(20)}`))

  /* 模型自己编了地址、被清洗成说明文字：也补 */
  const cleaned = appendDeliveredImages('（图片未取到：猎户座大星云）', lines)
  assert.match(cleaned, /取到 2 张/)

  /* 模型贴对了：一个字都不动（不能重复铺图） */
  const good = `已经贴好了：\n${lines[0]}`
  assert.equal(appendDeliveredImages(good, lines), good)

  /* 这轮没取到图：不补 */
  assert.equal(appendDeliveredImages('没找到合适的图。', []), '没找到合适的图。')
})
