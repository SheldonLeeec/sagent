/**
 * 纯 SVG 的内联白名单。
 *
 * 为什么不一概走 `<img>`：内联之后文字能被选中、能被 Ctrl+F 搜到、能继承主界面字体，
 * 而且不需要把主题变量当字面量塞进去。
 *
 * 代价是它和主文档同一个运行时 —— 一个 `<script>` 就能拿到整个应用。所以这里做
 * **校验后原样插入**（不是清洗后插入）：宁可退回 `<img>`，也不要一边猜一边改。
 *
 * 威胁模型说明：内容来自模型，不是外部攻击者。所以这里只做「保守拒绝」，
 * 不做「尽力放行」—— 判不准的一律拒绝，`<img>` 那条路一样能看。
 */

/** 允许的元素：够画示意图、流程图、剖面图、图表，不够写文档 */
const TAGS = new Set([
  'svg', 'g', 'defs', 'title', 'desc', 'symbol',
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan',
  'linearGradient', 'radialGradient', 'stop',
  'clipPath', 'mask', 'pattern', 'marker',
  'use',
])

/** 允许的属性：几何、样式、无障碍。`on*` 一律不在表里 */
const ATTRS = new Set([
  'xmlns', 'xmlns:xlink', 'viewBox', 'preserveAspectRatio', 'version', 'href', 'xlink:href',
  'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'fx', 'fy',
  'd', 'points', 'transform', 'pathLength',
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity',
  'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit',
  'opacity', 'clip-path', 'clip-rule', 'mask', 'filter', 'style', 'class', 'id',
  'font-size', 'font-family', 'font-weight', 'font-style', 'letter-spacing', 'word-spacing',
  'text-anchor', 'dominant-baseline', 'alignment-baseline', 'dx', 'dy', 'rotate', 'textLength',
  'marker-start', 'marker-mid', 'marker-end', 'orient', 'refX', 'refY', 'markerWidth', 'markerHeight', 'markerUnits',
  'gradientUnits', 'gradientTransform', 'offset', 'stop-color', 'stop-opacity', 'spreadMethod',
  'patternUnits', 'patternContentUnits', 'patternTransform',
  'role', 'aria-label', 'aria-hidden', 'aria-describedby', 'focusable',
])

/** 出现即拒绝：这些不是「需要清洗」，是「不该出现在产物里」 */
const FORBIDDEN = [
  /<\s*script/i,
  /<\s*style/i,
  /<\s*foreignObject/i,
  /<\s*iframe/i,
  /<\s*object/i,
  /<\s*embed/i,
  /<\s*image/i,
  /<\s*animate/i,
  /<\s*set\b/i,
  /<!\s*ENTITY/i,
  /<!\s*DOCTYPE/i,
  /<\?xml-stylesheet/i,
]

export type SvgScan = { ok: true } | { ok: false; reason: string }

const TAG_RE = /<([a-zA-Z][\w:.-]*)([^>]*)>/g
const ATTR_RE = /([a-zA-Z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g

/** 外链一律拒绝：产物不该在网上取东西（CSP 也拦，但别依赖第二道防线） */
function badValue(value: string): string | null {
  const flat = value.replace(/[\s\u0000]/g, '').toLowerCase()
  if (flat.includes('javascript:')) return '含 javascript: 协议'
  if (/url\((?!#)/.test(flat) && flat.includes('url(http')) return '含外链 url()'
  if (/(href)=["']?(https?:)?\/\//.test(flat)) return '含外链 href'
  return null
}

/**
 * 扫描一段 SVG。通过则调用方可以直接内联；不通过就退回 `<img>`。
 * 这里不修改内容 —— 「边扫边改」是这类校验最容易翻车的地方。
 */
export function scanSvg(markup: string): SvgScan {
  if (!markup.trim()) return { ok: false, reason: '空的' }
  if (!/^\s*<svg\b/i.test(markup.trim())) return { ok: false, reason: '不是以 <svg 开头' }

  for (const pattern of FORBIDDEN) {
    if (pattern.test(markup)) return { ok: false, reason: `含禁止内容 ${pattern.source}` }
  }

  let tags = 0
  for (const match of markup.matchAll(TAG_RE)) {
    const name = match[1]
    tags += 1
    if (!TAGS.has(name)) return { ok: false, reason: `元素 <${name}> 不在白名单` }

    const attrs = match[2] ?? ''
    for (const attr of attrs.matchAll(ATTR_RE)) {
      const key = attr[1]
      const raw = attr[3] ?? attr[4] ?? ''

      if (/^on/i.test(key)) return { ok: false, reason: `含事件属性 ${key}` }
      /**
       * `data-*` 一律放行。它不是样式也不是脚本，只是「这块是第几阶段」这类标记 ——
       * 而分步高亮（点第三级、看月面段）恰恰全靠它。不放行等于把叙事型图
       * 全部逼回 `<img>`，那些图就再也点不动了。
       *
       * 仍然拦 `data:` 开头的值，那是协议不是属性名。
       */
      if (!key.startsWith('data-') && !ATTRS.has(key) && !ATTRS.has(key.toLowerCase())) {
        return { ok: false, reason: `属性 ${key} 不在白名单` }
      }
      if (key.startsWith('data-') && /^\s*data:/i.test(raw)) {
        return { ok: false, reason: `属性 ${key} 的值是 data: 协议` }
      }
      /* use / 图形引用只允许指向文档内部 */
      if ((key === 'href' || key === 'xlink:href') && !raw.trim().startsWith('#')) {
        return { ok: false, reason: '外部引用 href' }
      }
      if (key === 'style' && /url\(|@import|expression/i.test(raw)) {
        return { ok: false, reason: 'style 里有外链或表达式' }
      }
      const bad = badValue(raw)
      if (bad) return { ok: false, reason: bad }
    }
  }

  if (!tags) return { ok: false, reason: '没有可渲染的元素' }
  return { ok: true }
}
