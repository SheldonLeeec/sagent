import { lookup as dnsLookup } from 'node:dns'
import { request as httpsRequest } from 'node:https'
import type { IncomingMessage } from 'node:http'
import type { LookupFunction } from 'node:net'
import { isIP } from 'node:net'

/**
 * 出站校验：服务端拿着用户的密钥去请求用户填的地址，所以每一次连接都要自己把关。
 *
 * 三条闸（对应 ROADMAP 1.1.1）：
 * 1. 只允许 https；
 * 2. **在连接时**校验解析出的每一个 IP，拒绝私网 / 回环 / 链路本地 / 保留地址。
 *    保存配置时查一次不够 —— DNS 可以在保存之后改（DNS rebinding），
 *    所以校验放在 socket 的 lookup 里，每次真正建连都过一遍；
 * 3. 重定向逐跳重新校验，且不允许降级到 http。
 *
 * 测试连接与正式请求共用这一层，不允许测试走宽松路径。
 */

export class EgressError extends Error {}

const V4_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]

function v4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet > 255) return null
    value = value * 256 + octet
  }
  return value
}

function isPublicV4(ip: string): boolean {
  const value = v4ToInt(ip)
  if (value === null) return false
  return !V4_BLOCKED.some(([base, bits]) => {
    const start = v4ToInt(base)!
    const size = 2 ** (32 - bits)
    return value >= start && value < start + size
  })
}

function isPublicV6(ip: string): boolean {
  const value = ip.toLowerCase().split('%')[0]
  if (value === '::' || value === '::1') return false
  /* IPv4-mapped：::ffff:127.0.0.1 之类，按 v4 规则判 */
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value)
  if (mapped) return isPublicV4(mapped[1])
  if (value.startsWith('fc') || value.startsWith('fd')) return false   // 唯一本地
  if (value.startsWith('fe80')) return false                            // 链路本地
  if (value.startsWith('ff')) return false                              // 组播
  return true
}

export function isPublicAddress(ip: string): boolean {
  return ip.includes(':') ? isPublicV6(ip) : isPublicV4(ip)
}

/**
 * 连接时校验：DNS 解析出来的每一个地址都必须公网，否则直接拒绝建连。
 * 用 `all: true` 是为了防止「第一条公网、第二条内网」这种绕过。
 *
 * 注意：Node 20+ 默认开 `autoSelectFamily`，此时 lookup 会以 `options.all = true`
 * 调用，回调必须给**数组**；给单个地址会报 `Invalid IP address: undefined`。
 */
const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error) {
      callback(error, '', 4)
      return
    }
    if (!addresses.length) {
      callback(new EgressError(`无法解析主机：${hostname}`), '', 4)
      return
    }
    const blocked = addresses.find((item) => !isPublicAddress(item.address))
    if (blocked) {
      callback(new EgressError(`拒绝连接到非公网地址：${blocked.address}`), '', 4)
      return
    }

    if (options.all) {
      ;(callback as unknown as (err: null, list: { address: string; family: number }[]) => void)(null, addresses)
      return
    }
    callback(null, addresses[0].address, addresses[0].family)
  })
}

export type EgressInit = {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
  timeoutMs?: number
  maxRedirects?: number
}

function once(url: URL, init: EgressInit): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    /* IP 字面量不走 DNS，lookup 根本不会被调用，必须在这里单独拦一道 */
    const literal = url.hostname.replace(/^\[|\]$/g, '')
    if (isIP(literal) && !isPublicAddress(literal)) {
      reject(new EgressError(`拒绝连接到非公网地址：${literal}`))
      return
    }

    const request = httpsRequest(
      url,
      {
        method: init.method ?? 'GET',
        headers: init.headers,
        lookup: guardedLookup,
      },
      (response) => resolve(response),
    )

    request.on('error', reject)
    request.setTimeout(init.timeoutMs ?? 20_000, () => {
      request.destroy(new EgressError(`连接超时（${init.timeoutMs ?? 20_000}ms）`))
    })

    if (init.signal) {
      if (init.signal.aborted) {
        request.destroy(new EgressError('已取消'))
        return
      }
      init.signal.addEventListener('abort', () => request.destroy(new EgressError('已取消')), { once: true })
    }

    if (init.body !== undefined) request.write(init.body)
    request.end()
  })
}

/**
 * 打开一个通过校验的 HTTPS 响应流。重定向逐跳重新校验，且不允许降级到 http。
 * 返回的流由调用方消费（测试连接读 JSON，模型调用读 SSE）。
 */
export async function openSecure(rawUrl: string, init: EgressInit = {}): Promise<IncomingMessage> {
  let current: URL
  try {
    current = new URL(rawUrl)
  } catch {
    throw new EgressError(`地址不合法：${rawUrl}`)
  }

  const maxRedirects = init.maxRedirects ?? 3

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (current.protocol !== 'https:') throw new EgressError('只允许 https 地址')

    const response = await once(current, init)
    const status = response.statusCode ?? 0

    if (status >= 300 && status < 400) {
      const location = response.headers.location
      response.resume()
      if (!location) throw new EgressError(`重定向缺少 Location（${status}）`)
      const next = new URL(location, current)
      if (next.protocol !== 'https:') throw new EgressError('拒绝降级到 http 的重定向')
      current = next
      continue
    }

    return response
  }

  throw new EgressError('重定向次数过多')
}

/** 读完整响应体，带体积上限，避免上游返回巨大内容把内存打满 */
export async function readAll(response: IncomingMessage, limit = 64 * 1024): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > limit) {
      response.destroy()
      throw new EgressError('响应体过大')
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}
