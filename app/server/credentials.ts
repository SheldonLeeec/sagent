import { randomUUID } from 'node:crypto'

type Action = 'status' | 'read' | 'write' | 'remove'
type Pending = (error?: Error, value?: unknown) => void
const pending = new Map<string, Pending>()

if (process.send && process.env.SAGENT_DESKTOP_TOKEN) {
  process.on('message', (message: unknown) => {
    if (!message || typeof message !== 'object' || !('credentialReply' in message) || typeof message.credentialReply !== 'string') return
    const finish = pending.get(message.credentialReply)
    if (!finish) return
    if ('error' in message && message.error) finish(new Error(String(message.error)))
    else finish(undefined, 'value' in message ? message.value : undefined)
  })
  process.once('disconnect', () => {
    for (const finish of pending.values()) finish(new Error('桌面凭据服务已断开'))
  })
}

export function desktopCredential(action: Action, scope: string, key?: string): Promise<unknown> {
  if (!process.send || !process.connected || !process.env.SAGENT_DESKTOP_TOKEN) {
    if (action === 'read') return Promise.resolve(undefined)
    if (action === 'status') return Promise.resolve({ available: false, saved: false })
    return Promise.reject(new Error('请在 Sagent 桌面版保存 API Key'))
  }
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const finish: Pending = (error, value) => {
      if (!pending.delete(id)) return
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new Error('桌面凭据服务响应超时')), 10000)
    pending.set(id, finish)
    process.send?.({ credentialRequest: id, action, scope, key }, (error) => {
      if (error) finish(new Error('无法连接桌面凭据服务'))
    })
  })
}
