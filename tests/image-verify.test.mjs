import assert from 'node:assert/strict'
import test from 'node:test'
import { parseVerdict, wantsSample } from '../server/imageVerify.ts'
import { queryHasModel, titleMatchesQuery } from '../server/imageSearch.ts'

/**
 * 看图核对：判定解析要严（宁可退回未核对，也不能把无关图当相关），
 * 标题筛选要能挡住「腾龙洞」和别的型号。
 */

test('解析判定：正常 JSON', () => {
  const verdict = parseVerdict('{"match":true,"kind":"product","caption":"黑色镜头外观"}')
  assert.deepEqual(verdict, { match: true, kind: 'product', caption: '黑色镜头外观' })
})

test('解析判定：包在围栏里也能认', () => {
  const verdict = parseVerdict('```json\n{"match":false,"kind":"unrelated","caption":"一片竹林"}\n```')
  assert.equal(verdict?.match, false)
  assert.equal(verdict?.kind, 'unrelated')
})

test('解析判定：没有画面描述就是没核对，不返回半成品', () => {
  assert.equal(parseVerdict('{"match":true,"kind":"sample"}'), null)
  assert.equal(parseVerdict('乱码'), null)
})

test('解析判定：match 只认布尔真值，不认字符串', () => {
  assert.equal(parseVerdict('{"match":"true","kind":"sample","caption":"x"}')?.match, false)
})

test('样片意图：只有明确要照片时才放宽', () => {
  assert.equal(wantsSample('腾龙 28-200 实拍样片'), true)
  assert.equal(wantsSample('Tamron 28-200 sample images'), true)
  assert.equal(wantsSample('腾龙 28-200 外观'), false)
})

test('标题筛选：型号对不上就淘汰（18-200 ≠ 28-200）', () => {
  assert.equal(titleMatchesQuery('腾龙28-200mm f2.8 评测', '腾龙 28-200mm'), true)
  assert.equal(titleMatchesQuery('腾龙18-200mm 镜头导购', '腾龙 28-200mm'), false)
  /* 景区「腾龙洞」不能当成腾龙镜头 */
  assert.equal(titleMatchesQuery('恩施大峡谷-腾龙洞世界地质公园', '腾龙 28-200mm 样片'), false)
})

test('标题筛选：品牌中英文互认', () => {
  assert.equal(titleMatchesQuery('Tamron 28-200 review', '腾龙 28-200mm'), true)
})

test('标题筛选：没写型号的查询不做无谓淘汰', () => {
  assert.equal(titleMatchesQuery('北京 秋天 银杏', '北京 的照片'), true)
  assert.equal(queryHasModel('腾龙 28-200mm'), true)
  assert.equal(queryHasModel('北京 照片'), false)
})

test('必应解析：iusc 里的 JSON 能还原出原图、来源页和标题', async () => {
  const { parseBing } = await import('../server/imageSources/bing.ts')
  const html = [
    '<a class="iusc" m="{&quot;murl&quot;:&quot;https://img.example.com/1.jpg&quot;,',
    '&quot;turl&quot;:&quot;https://img.example.com/1t.jpg&quot;,',
    '&quot;purl&quot;:&quot;https://post.smzdm.com/p/123&quot;,',
    '&quot;t&quot;:&quot;腾龙 28-200mm 评测&quot;}"></a>',
    '<a class="iusc" m="{坏掉的 JSON"></a>',
  ].join('')

  const hits = parseBing(html, 5)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].original, 'https://img.example.com/1.jpg')
  assert.equal(hits[0].site, 'post.smzdm.com')
  assert.equal(hits[0].title, '腾龙 28-200mm 评测')
})

test('查询改写：中文品牌换英文，样片补 sample', async () => {
  const { expandQueries } = await import('../server/imageSearch.ts')
  const list = expandQueries('腾龙 28-200mm 实拍样片')
  assert.equal(list[0], '腾龙 28-200mm 实拍样片')
  assert.ok(list.some((item) => item.includes('Tamron')))
  assert.ok(list.some((item) => /sample/i.test(item)))
  assert.ok(list.length <= 3)

  /* 没有品牌可换时不要硬造 */
  const plain = expandQueries('北京 秋天')
  assert.equal(plain[0], '北京 秋天')
  assert.ok(plain.length <= 3)
})
