/**
 * 图片地址的放行规则。纯函数，便于断言。
 *
 * 三类：
 * - local：`/api/file/<id>` —— 由本地服务代理出来的图，必然安全；
 * - remote：白名单 https 域名（少数公认的图床 / 代码托管）；
 * - blocked：其余一律不加载。
 *
 * 为什么默认拦外链：浏览器直连第三方图片，等于把 IP、Referer、阅读时间送出去。
 * 想看外图就走 `fetch_image`：服务端下载、校验、落盘，再给一个本地地址。
 */

const TRUSTED_HOSTS = new Set([
  'raw.githubusercontent.com',
  'user-images.githubusercontent.com',
  'cdn.jsdelivr.net',
])

export type ImageKind = 'local' | 'remote' | 'blocked'

export function imageKind(src: string): ImageKind {
  if (/^\/api\/file\/[a-f0-9]{20}$/.test(src)) return 'local'
  try {
    const url = new URL(src)
    if (url.protocol === 'https:' && TRUSTED_HOSTS.has(url.host)) return 'remote'
  } catch {
    return 'blocked'
  }
  return 'blocked'
}

/** 从 `/api/file/<id>` 里取 id；不是这个形状就返回 null */
export function fileIdOf(src: string): string | null {
  const match = /^\/api\/file\/([a-f0-9]{20})$/.exec(src)
  return match ? match[1] : null
}
