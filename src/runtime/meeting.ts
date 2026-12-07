import type { MeetingRequest, MeetingSnapshot, SseFrame } from '../../shared/protocol'
import { readSseFrames } from './transport'

/**
 * 会议室客户端。
 *
 * 与 run 的区别只有一处：**一个会议只有一条事件流**，seq 的作用域是整个会议。
 * 所以补放游标也是会议级的，刷新页面后带 `from=<lastSeq>` 就能接着看，
 * 不需要重放已经说过的内容。
 */
export type MeetingClient = {
  start(request: MeetingRequest): Promise<{ meetingId: string }>
  events(meetingId: string, from: number, signal: AbortSignal): AsyncIterable<SseFrame>
  answer(meetingId: string, text: string): Promise<void>
  cancel(meetingId: string): Promise<void>
  snapshot(meetingId: string): Promise<MeetingSnapshot | null>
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

export function createMeetingClient(base = ''): MeetingClient {
  return {
    async start(request) {
      const response = await fetch(`${base}/api/meetings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
      })
      const text = await response.text()
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
      if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : `HTTP ${response.status}`)
      return { meetingId: String(body.meetingId) }
    },

    async *events(meetingId, from, signal) {
      let cursor = from
      let attempt = 0

      while (!signal.aborted) {
        try {
          for await (const frame of readSseFrames(
            `${base}/api/meetings/${encodeURIComponent(meetingId)}/events?from=${cursor}`,
            signal,
          )) {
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

    async answer(meetingId, text) {
      const response = await fetch(`${base}/api/meetings/${encodeURIComponent(meetingId)}/answer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answer: text }),
      })
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string }
        throw new Error(body.error ?? `HTTP ${response.status}`)
      }
    },

    async cancel(meetingId) {
      await fetch(`${base}/api/meetings/${encodeURIComponent(meetingId)}/cancel`, { method: 'POST' }).catch(() => {})
    },

    async snapshot(meetingId) {
      const response = await fetch(`${base}/api/meetings/${encodeURIComponent(meetingId)}`)
      if (response.status === 404) return null
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return await response.json() as MeetingSnapshot
    },
  }
}
