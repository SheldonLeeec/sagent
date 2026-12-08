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

test('排序：资讯配图/海报靠后，成片与大图靠前，同分保持原序', async () => {
  const { rankHits } = await import('../server/imageSearch.ts')
  const hits = [
    { title: '浦东美术馆看展 揭秘蒙娜丽莎', width: 800, height: 600 },
    { title: '蒙娜丽莎 高清原图 画作', width: 1280, height: 900 },
    { title: '蒙娜丽莎 展览海报', width: 600, height: 800 },
    { title: '蒙娜丽莎的微笑', width: 900, height: 600 },
  ]
  const ranked = rankHits(hits)
  assert.equal(ranked[0].title, '蒙娜丽莎 高清原图 画作')
  /* 海报和看展新闻都该排到朴素标题后面 */
  assert.ok(ranked.findIndex((hit) => hit.title.includes('海报')) > 1)
  /* 两个都没命中的条目保持原来的相对顺序 */
  const plain = ranked.filter((hit) => hit.title === '蒙娜丽莎的微笑' || hit.title.includes('看展'))
  assert.equal(plain[0].title, '浦东美术馆看展 揭秘蒙娜丽莎')
})

test('核心词提取：去掉「的画作 / 的高清原图」这类尾巴', async () => {
  const { queryTokens } = await import('../server/imageSearch.ts')
  assert.deepEqual(queryTokens('蒙娜丽莎的画作'), ['蒙娜丽莎'])
  assert.deepEqual(queryTokens('索尼 A7R2 的实拍样片'), ['索尼', 'A7R2'])
  assert.deepEqual(queryTokens('兰亭集序 高清原图'), ['兰亭集序'])
})

test('标题不含查询词的泛类推荐要被压到后面', async () => {
  const { rankHits } = await import('../server/imageSearch.ts')
  /* 实测搜「蒙娜丽莎」会夹一条画作拼图类推荐，标题里根本没有「蒙娜丽莎」 */
  const hits = [
    { title: '名画启示录经典画作的现代「翻新」术', width: 1200, height: 800 },
    { title: '蒙娜丽莎 卢浮宫 原作', width: 900, height: 1200 },
    { title: '蒙娜丽莎的微笑为何神秘', width: 800, height: 600 },
  ]
  const ranked = rankHits(hits, '蒙娜丽莎的画作')
  assert.equal(ranked[0].title, '蒙娜丽莎 卢浮宫 原作')
  assert.equal(ranked[2].title, '名画启示录经典画作的现代「翻新」术')
})

test('Bing 备用源解析：从实体编码的 m="{...}" 里取原图/标题/出处', async () => {
  const { parseBingImages } = await import('../server/imageSearch.ts')
  const html = [
    '<a class="iusc" m="{&quot;sid&quot;:&quot;&quot;,&quot;purl&quot;:&quot;https://www.deutschland.de/zh-hans/wall&quot;,' +
      '&quot;murl&quot;:&quot;https://www.deutschland.de/wall.jpg?itok=abc&quot;,' +
      '&quot;turl&quot;:&quot;https://ts1.mm.bing.net/th?id=OIP.x&quot;,' +
      '&quot;t&quot;:&quot;柏林墙倒塌 1989 现场照&quot;}">',
    /* 没有原图地址的条目要跳过 */
    '<a class="iusc" m="{&quot;t&quot;:&quot;没有原图&quot;}">',
  ].join('\n')

  const hits = parseBingImages(html, 5)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].original, 'https://www.deutschland.de/wall.jpg?itok=abc')
  assert.equal(hits[0].title, '柏林墙倒塌 1989 现场照')
  assert.equal(hits[0].site, 'www.deutschland.de')
  assert.equal(hits[0].page, 'https://www.deutschland.de/zh-hans/wall')
})
