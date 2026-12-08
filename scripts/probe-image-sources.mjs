/** 多源检索：看看每个词从哪些站点拿到了图 */
import { searchImagesAll } from '../server/imageSearch.ts'

const queries = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['兰亭集序', '猎户座大星云', '蒙娜丽莎', '腾龙 28-200mm', '北京 秋天']

for (const query of queries) {
  const hits = await searchImagesAll(query, 12).catch(() => [])
  const bySite = new Map()
  for (const hit of hits) bySite.set(hit.site ?? '?', (bySite.get(hit.site ?? '?') ?? 0) + 1)
  console.log(`\n=== ${query} === 共 ${hits.length} 条`)
  for (const [site, count] of bySite) console.log(`  ${site}: ${count}`)
  hits.slice(0, 4).forEach((hit, index) => console.log(`   ${index + 1}. ${hit.title.slice(0, 42)} · ${hit.width}x${hit.height}`))
}
process.exit(0)
