/**
 * 图片通道探针：真实打 360 图片检索 + 真实下载落盘。
 * 目的不是单测（单测已覆盖解析），而是回答「这四个词到底能不能拿到能显示的图」。
 *
 * 用法：node --experimental-strip-types scripts/probe-images.mjs
 */
import { searchImages } from '../server/imageSearch.ts'
import { fetchAndSaveImage, captionOf } from '../server/images.ts'

const queries = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['蒙娜丽莎', '兰亭集序', '历史事件', '索尼 A7R2 样片']

const WANT_DOWNLOAD = 3

for (const query of queries) {
  console.log(`\n=== ${query} ===`)
  let hits
  try {
    hits = await searchImages(query, 12)
  } catch (error) {
    console.log(`  检索失败：${error.message}`)
    continue
  }
  console.log(`  命中 ${hits.length} 条`)
  hits.slice(0, 6).forEach((hit, index) => {
    const size = hit.width && hit.height ? ` ${hit.width}x${hit.height}` : ''
    console.log(`   ${index + 1}. ${hit.title.slice(0, 40)}${size}`)
  })

  let ok = 0
  for (const hit of hits) {
    if (ok >= WANT_DOWNLOAD) break
    const url = hit.original ?? hit.thumb
    if (!url) continue
    try {
      const saved = await fetchAndSaveImage(url)
      ok++
      console.log(`   ✓ ${saved.id} ${saved.mime} ${Math.round(saved.bytes / 1024)}KB ${captionOf(saved) || '(无参数)'} ← ${saved.source}`)
    } catch (error) {
      console.log(`   ✗ 下载失败 ${error.message} ← ${url.slice(0, 80)}`)
    }
  }
  console.log(`  下载成功 ${ok} 张`)
}
