import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseImageSearch } from '../server/imageSearch.ts'

/** 解析层要宽容：字段缺一个就少一条结果，绝不整段报错 */
const payload = {
  total: 159,
  list: [
    { title: '索尼A7RII 塞舌尔人像', img: 'http://n1.itc.cn/a.JPEG', thumb: 'https://p3.ssl.qhimgs1.com/t1.jpg', width: 1680, height: 1121, site: 'www.sohu.com', link: 'http://www.sohu.com/a/1' },
    { title: 'ZOL 样张', img: 'https://imgk.zol.com.cn/b.jpg', width: '800', height: '535', site: 'detail.zol.com.cn' },
    /* 没有可用地址：跳过 */
    { title: '空条目' },
    null,
    '杂项',
    { title: '只有缩略图', thumb: 'https://p4.ssl.qhimgs1.com/t2.jpg' },
  ],
}

test('解析：只保留能下载的条目，宽高字符串也认', () => {
  const hits = parseImageSearch(payload, 10)
  assert.equal(hits.length, 3)
  assert.equal(hits[0].width, 1680)
  assert.equal(hits[1].width, 800)
  assert.equal(hits[1].height, 535)
  assert.equal(hits[2].original, undefined)
  assert.equal(hits[2].thumb.startsWith('https://'), true)
})

test('limit 生效', () => {
  assert.equal(parseImageSearch(payload, 2).length, 2)
})

test('坏数据不炸：null / 非数组 / 空对象', () => {
  assert.deepEqual(parseImageSearch(null, 5), [])
  assert.deepEqual(parseImageSearch({ list: 'x' }, 5), [])
  assert.deepEqual(parseImageSearch({}, 5), [])
})

test('字段改名或缺失时，至少不抛错', () => {
  const odd = { list: [{ t: 'x', u: 'y' }] }
  assert.deepEqual(parseImageSearch(odd, 5), [])
})
