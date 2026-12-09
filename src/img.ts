/**
 * 图片地址：正文/列表用缩略图，放大时才拉原图。
 *
 * 只改 /api/file/<id> 的本地图；外链在渲染层已经被拦掉了，不在这里处理。
 */

const LOCAL = '/api/file/'

export function thumbSrc(src: string, width: number): string {
  if (!src.startsWith(LOCAL)) return src
  const [base, query] = src.split('?')
  const params = new URLSearchParams(query ?? '')
  params.set('w', String(width))
  return `${base}?${params.toString()}`
}

export function fullSrc(src: string): string {
  if (!src.startsWith(LOCAL)) return src
  const [base, query] = src.split('?')
  const params = new URLSearchParams(query ?? '')
  params.delete('w')
  const rest = params.toString()
  return rest ? `${base}?${rest}` : base
}
