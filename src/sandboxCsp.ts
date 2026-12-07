/**
 * 沙箱的 CSP 与注入逻辑。放在纯 TS 里，方便离线断言。
 */

const CDN = 'https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh'

const CSP = [
  "default-src 'none'",
  "img-src data: https:",
  `style-src 'unsafe-inline' ${CDN}`,
  `script-src 'unsafe-inline' ${CDN}`,
  'font-src data: https:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ')

/** 把 CSP 塞进文档头。没有 head 就放最前面（浏览器允许 meta 在 body 前） */
export function withCsp(html: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${CSP}">`
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (match) => `${match}${meta}`)
  return `${meta}${html}`
}

