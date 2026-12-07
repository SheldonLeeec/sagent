import type { SseFrame } from '../../shared/protocol'

/**
 * 传输层：客户端只认这两个方法，不认识 SSE 细节，也不认识地址。
 *
 * 现在打本地服务；以后上线上服务只换 baseURL —— 协议不变。
 * 补放靠 `from` 游标：断线重连时从最后收到的 seq 继续，不重不漏。
 */
export type RunTransport = {
  start(request: unknown): Promise<{ runId: string }>
  events(runId: string, from: number, signal: AbortSignal): AsyncIterable<SseFrame>
  cancel(runId: string): Promise<void>
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) {
    reject(new Error('aborted'))
    return
  }
  const timer = setTimeout(() => {
    signal.removeEventListener('abort', onAbort)
    resolve()
  }, ms)
  const onAbort = () => {
    clearTimeout(timer)
    reject(new Error('aborted'))
  }
  signal.addEventListener('abort', onAbort, { once: true })
})

/** 读一次 SSE 连接，按 `data:` 行切帧 */
async function* readOnce(base: string, runId: string, from: number, signal: AbortSignal): AsyncGenerator<SseFrame> {
  const response = await fetch(`${base}/api/runs/${encodeURIComponent(runId)}/events?from=${from}`, {
    signal,
    headers: { accept: 'text/event-stream' },
  })

  if (!response.ok) throw new Error(`订阅失败：HTTP ${response.status}`)
  if (!response.body) throw new Error('响应没有流')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })

      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)

        const data = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('')

        if (data) {
          try {
            yield JSON.parse(data) as SseFrame
          } catch {
            /* 半帧或心跳，忽略 */
          }
        }
        boundary = buffer.indexOf('\n\n')
      }
    }
  } finally {
    reader.cancel().catch(() => {})
  }
}

export function createHttpTransport(base = ''): RunTransport {
  return {
    async start(request) {
      const response = await fetch(`${base}/api/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
      })
      const text = await response.text()
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
      if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : `HTTP ${response.status}`)
      return { runId: String(body.runId) }
    },

    async *events(runId, from, signal) {
      let cursor = from
      let attempt = 0

      while (!signal.aborted) {
        try {
          for await (const frame of readOnce(base, runId, cursor, signal)) {
            cursor = Math.max(cursor, frame.event.seq)
            attempt = 0
            yield frame
          }
          return
        } catch (error) {
          if (signal.aborted) return
          attempt += 1
          if (attempt > 3) throw error
          await sleep(300 * attempt, signal)
        }
      }
    },

    async cancel(runId) {
      await fetch(`${base}/api/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' }).catch(() => {})
    },
  }
}
