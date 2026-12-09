import type { IncomingMessage } from 'node:http'

/**
 * 本机服务的信任边界。
 *
 * 两件事必须同时成立：
 * 1. Host 是本机 —— 防 DNS rebinding（恶意域名解析到 127.0.0.1 就能读本地接口）；
 * 2. 改状态的请求，Origin 是本机页面 —— 防别的网站跨站驱动 agent。
 *
 * 再往上还有可选的 token：只有把服务暴露到局域网时才需要（SAGENT_TOKEN）。
 * 浏览器端没有存 token 的地方，所以默认不开，开了要自己在请求里带。
 */

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

function hostnameOf(host?: string): string {
  if (!host) return ''
  /* [::1]:8787 / 127.0.0.1:8787 */
  const withoutBrackets = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host
  return withoutBrackets.replace(/^\[|\]$/g, '').split(':')[0]
}

export function isTrustedRequest(method: string, origin?: string, host?: string): boolean {
  if (!LOCAL_HOSTS.has(hostnameOf(host))) return false
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true
  /* 没有 Origin：curl、本机脚本、SSE 客户端 —— 不经过浏览器，不存在跨站问题 */
  if (!origin) return true
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin)
}

/** 设了 SAGENT_TOKEN 才校验；EventSource 带不了头，所以也接受 ?token= */
export function tokenOk(req: IncomingMessage, url: URL, token = process.env.SAGENT_TOKEN): boolean {
  if (!token) return true
  if (req.headers.authorization === `Bearer ${token}`) return true
  return url.searchParams.get('token') === token
}
