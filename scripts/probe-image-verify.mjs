/**
 * 看图核对实测：同一批候选，看视觉模型会不会把不相关的挑出来。
 *
 * 用用户截图里那台镜头当例子 —— 之前四张里至少两张是风景/无关图。
 *
 * 用法：node scripts/probe-image-verify.mjs "腾龙 28-200mm F2.8-5.6 Di III RXD"
 */

import { queryHasModel, searchImagesAll, titleMatchesQuery } from '../server/imageSearch.ts'
import { fetchAndSaveImage } from '../server/images.ts'
import { verifyImage } from '../server/imageVerify.ts'

const query = process.argv[2] ?? '腾龙 28-200mm F2.8-5.6 Di III RXD'
const hits = await searchImagesAll(query, 18)
console.log(`检索命中 ${hits.length} 条，取前 6 张核对\n`)

const titled = hits.filter((hit) => titleMatchesQuery(hit.title, query))
const pool = titled.length ? titled : (queryHasModel(query) ? [] : hits)
console.log(`标题筛后 ${titled.length} 条，候选池 ${pool.length} 条\n`)
if (!pool.length) {
  console.log('没有对得上型号的候选 —— 工具会直接说没找到，不会拿错图凑数')
  process.exit(0)
}

const picked = []
for (const hit of pool.slice(0, 9)) {
  if (picked.length >= 6) break
  const candidates = [hit.original, hit.thumb].filter(Boolean)
  for (const url of candidates) {
    try {
      picked.push({ hit, saved: await fetchAndSaveImage(url) })
      break
    } catch { /* 下一张 */ }
  }
}

const rows = []
for (const item of picked) {
  const verdict = await verifyImage(item.saved, query).catch(() => null)
  rows.push({ title: item.hit.title.slice(0, 30), verdict })
  console.log(`${verdict ? (verdict.match ? '✓' : '✗') : '?'} [${verdict?.kind ?? '未核对'}] ${item.hit.title.slice(0, 34)}`)
  console.log(`    ${verdict?.caption ?? '（核对失败）'}`)
}

const kept = rows.filter((row) => row.verdict?.match).length
console.log(`\n核对 ${rows.length} 张，相关 ${kept} 张，剔除 ${rows.length - kept} 张`)
process.exit(0)
