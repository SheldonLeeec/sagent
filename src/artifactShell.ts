/**
 * 产物的沙箱外壳：把「模型写的片段」包成一份能独立运行的文档。
 *
 * 为什么必须包：
 * 1. iframe 是独立文档，拿不到主界面的 `:root` 变量 —— 不注入就是深色界面里一块白板；
 * 2. iframe 里没有 reset，`body{margin:8px}` 会让每个产物都偏一点；
 * 3. 主题要能**热切换**：换主题不能重载 iframe，否则用户拖了一半的滑块就没了。
 *
 * 所以外壳 = CSP + 主题变量 + reset + 基础排版 + 一个只认白名单消息的监听器。
 * 模型只写正文片段，不写 doctype、不写 reset、不写字体栈。
 */

/** 注入到产物里的变量：够用即可，多了等于把整个设计系统摊给模型 */
export const TOKEN_NAMES = [
  '--bg', '--panel', '--card', '--sunken', '--hover',
  '--line', '--line-strong', '--text', '--muted', '--muted-2',
  '--accent', '--accent-dim', '--on-accent', '--danger',
] as const

import { BRIDGE_SCRIPT } from './artifactBridge.ts'
import { PROBE_SCRIPT } from './artifactProbe.ts'

export type Tokens = Record<string, string>

const CDN = 'https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh'

/** 与 sandboxCsp 保持一致：默认全禁，只放行内联样式/脚本与白名单 CDN */
const CSP = [
  "default-src 'none'",
  'img-src data: https:',
  `style-src 'unsafe-inline' ${CDN}`,
  `script-src 'unsafe-inline' ${CDN}`,
  'font-src data: https:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ')

const RESET = `
*,*::before,*::after{box-sizing:border-box}
/* iframe 自己的画布默认是白的，靠 transparent 交给父页在 Chrome 里不成立；
   显式给 --bg，深色主题下才不会出现一块白板。设计稿要自带底色就覆盖 body。
   body 必须 min-height:100vh —— 否则它只铺到内容高度，窗格下半截会露出
   html 的底色，看起来像「页面断了」。 */
html,body{margin:0;padding:0}
html{background:var(--bg)}
body{min-height:100vh;background:var(--bg);
  color:var(--text);
  font:13px/1.7 -apple-system,"Segoe UI Variable Text","Segoe UI","PingFang SC","Microsoft YaHei UI",system-ui,sans-serif;
  -webkit-font-smoothing:antialiased;
}
h1,h2,h3,h4,p,ul,ol,figure{margin:0}
a{color:var(--accent)}
::selection{background:var(--accent-dim);color:var(--text)}
::-webkit-scrollbar{width:8px;height:8px}
::-webkit-scrollbar-thumb{background:var(--line-strong);border-radius:8px}
::-webkit-scrollbar-track{background:transparent}
@media (prefers-reduced-motion: reduce){*{animation-duration:.001ms !important;transition-duration:.001ms !important}}
`.trim()

/**
 * 主题热切换的监听器。
 *
 * 沙箱没有 `allow-same-origin`，`event.origin` 是字符串 "null"，拿它当白名单等于没校验。
 * 唯一可靠的判据是 `event.source === window.parent`。
 */
const THEME_LISTENER = `
(function(){
  window.addEventListener('message', function(event){
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || data.t !== 'theme' || !data.vars) return;
    var root = document.documentElement;
    for (var key in data.vars) {
      if (key.indexOf('--') !== 0) continue;
      root.style.setProperty(key, data.vars[key]);
    }
  });
})();
`.trim()

/** 把 token 表拼成 `--a:#111;--b:#222` */
export function tokenCss(tokens: Tokens): string {
  return Object.entries(tokens)
    .filter(([name, value]) => name.startsWith('--') && typeof value === 'string' && value.trim())
    .map(([name, value]) => `${name}:${value.trim()}`)
    .join(';')
}

/**
 * 拼出完整的沙箱文档。
 * 正文只作为 `<body>` 的内容插入 —— 模型不需要、也不允许自己写 head。
 */
export function buildShell({ body, tokens, probe = true }: { body: string; tokens: Tokens; probe?: boolean }): string {
  const vars = tokenCss(tokens)
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
    `<style>:root{${vars}}</style>`,
    `<style>${RESET}</style>`,
    '</head><body>',
    body,
    `<script>${THEME_LISTENER}<\/script>`,
    `<script>${BRIDGE_SCRIPT}<\/script>`,
    probe ? `<script>${PROBE_SCRIPT}<\/script>` : '',
    '</body></html>',
  ].join('')
}

/**
 * 把一段裸 SVG 处理成「能作为独立文档渲染」的样子。
 *
 * 两件事，都踩过：
 * 1. **补 xmlns**。`<svg>` 内联在 HTML 里时浏览器隐式给命名空间，但作为 `<img>` 的
 *    独立文档时不给 —— 缺了它整张图就是破的。模型写的 SVG 十有八九不带这个属性，
 *    所以这一步不是可选优化，是必须。
 * 2. **塞主题变量**。独立文档不继承主界面样式，var(--text) 全是空值，
 *    深色主题下等于画在黑板上的黑线。
 */
export function prepareSvg(svg: string, tokens: Tokens): string {
  const open = /<svg\b[^>]*>/i.exec(svg)
  if (!open) return svg

  const tag = /\bxmlns\s*=/.test(open[0])
    ? open[0]
    : open[0].replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"')

  const vars = tokenCss(tokens)
  const style = vars ? `<style>:root{${vars}}</style>` : ''
  const at = open.index + open[0].length
  return `${svg.slice(0, open.index)}${tag}${style}${svg.slice(at)}`
}

/** 从当前文档读出注入用的变量值。非浏览器环境返回空表（单测用） */
export function readTokens(root?: HTMLElement): Tokens {
  if (typeof document === 'undefined') return {}
  const el = root ?? document.documentElement
  const style = getComputedStyle(el)
  const tokens: Tokens = {}
  for (const name of TOKEN_NAMES) {
    const value = style.getPropertyValue(name).trim()
    if (value) tokens[name] = value
  }
  return tokens
}

/** 两张 token 表是否等价 —— 用它挡住无意义的重渲染 */
export function sameTokens(a: Tokens, b: Tokens): boolean {
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  return ka.every((key) => a[key] === b[key])
}

export { CSP as ARTIFACT_CSP }
