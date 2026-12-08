import type { IncomingMessage } from 'node:http'
import { openSecure, readAll } from './egress.ts'

/**
 * 模型客户端：只做「把消息发出去、把流读回来」，不碰业务。
 *
 * 一份 OpenAI 兼容实现吃下 DeepSeek / OpenAI / 任何同协议的端点。
 * 真正的地址与密钥由调用方（runs）从服务端配置解析后传进来，这里不读配置。
 */

/** 用户消息可以只发文字，也可以图文混排 —— 图片核对要靠这个 */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ContentPart[] }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string }

export type ToolCall = { id: string; name: string; args: string }

export type ToolSchema = {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export type ModelRequest = {
  baseUrl: string
  apiKey: string
  model: string
  messages: ChatMessage[]
  tools?: ToolSchema[]
  temperature?: number
  maxTokens?: number
  /** 视觉模型默认会先思考，核对这种判断题关掉能省一半 token */
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high'
  signal?: AbortSignal
  timeoutMs?: number
}

export type ModelChunk =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; index: number; id?: string; name?: string; argsDelta?: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'done'; reason: 'stop' | 'tool_calls' | 'length' | 'unknown' }

export class ModelError extends Error {
  code: 'auth' | 'rate_limit' | 'context_overflow' | 'timeout' | 'upstream' | 'cancelled'
  status?: number
  constructor(code: ModelError['code'], message: string, status?: number) {
    super(message)
    this.code = code
    this.status = status
  }
}

function classify(status: number): ModelError['code'] {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'rate_limit'
  if (status === 413) return 'context_overflow'
  return 'upstream'
}

/** 上游的报错体通常是 JSON，取 error.message 比截一段原文可读得多 */
export function upstreamMessage(status: number, text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } }
    if (parsed.error?.message) return `HTTP ${status}：${parsed.error.message}`
  } catch {
    /* 不是 JSON，退回原文 */
  }
  return `HTTP ${status}：${text.slice(0, 160)}`
}

/** 从 SSE 文本流里切出 `data:` 负载。抽成纯函数，方便不联网测。 */
export function parseSseLines(text: string): string[] {
  const payloads: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    payloads.push(payload)
  }
  return payloads
}

type StreamDelta = {
  choices?: {
    delta?: {
      content?: string | null
      tool_calls?: {
        index: number
        id?: string
        function?: { name?: string; arguments?: string }
      }[]
    }
    finish_reason?: string | null
  }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

/** 把一条 SSE 负载翻译成 ModelChunk。抽出来是为了能单测，不依赖网络。 */
export function translate(payload: string): ModelChunk[] {
  let parsed: StreamDelta
  try {
    parsed = JSON.parse(payload) as StreamDelta
  } catch {
    return []
  }

  const chunks: ModelChunk[] = []
  const choice = parsed.choices?.[0]

  const text = choice?.delta?.content
  if (text) chunks.push({ type: 'text', text })

  for (const call of choice?.delta?.tool_calls ?? []) {
    chunks.push({
      type: 'tool_call',
      index: call.index,
      id: call.id,
      name: call.function?.name,
      argsDelta: call.function?.arguments,
    })
  }

  if (parsed.usage) {
    chunks.push({
      type: 'usage',
      inputTokens: parsed.usage.prompt_tokens ?? 0,
      outputTokens: parsed.usage.completion_tokens ?? 0,
    })
  }

  const reason = choice?.finish_reason
  if (reason) {
    const mapped: 'stop' | 'tool_calls' | 'length' | 'unknown' =
      reason === 'stop' ? 'stop'
        : reason === 'tool_calls' ? 'tool_calls'
          : reason === 'length' ? 'length'
            : 'unknown'
    chunks.push({ type: 'done', reason: mapped })
  }

  return chunks
}

/** 逐行消费响应流，边到边翻译。 */
async function* readSse(response: IncomingMessage): AsyncGenerator<ModelChunk> {
  let buffer = ''

  for await (const chunk of response) {
    buffer += (chunk as Buffer).toString('utf8')

    let boundary = buffer.indexOf('\n')
    while (boundary >= 0) {
      const line = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 1)

      const trimmed = line.trim()
      if (trimmed.startsWith('data:')) {
        const payload = trimmed.slice(5).trim()
        if (payload && payload !== '[DONE]') {
          for (const item of translate(payload)) yield item
        }
      }
      boundary = buffer.indexOf('\n')
    }
  }

  if (buffer.trim()) {
    for (const item of parseSseLines(buffer).flatMap(translate)) yield item
  }
}

export type ModelClient = {
  stream(request: ModelRequest): AsyncIterable<ModelChunk>
}

export const openAICompatClient: ModelClient = {
  async *stream(request: ModelRequest): AsyncGenerator<ModelChunk> {
    const url = `${request.baseUrl.replace(/\/+$/, '')}/chat/completions`
    const body = JSON.stringify({
      model: request.model,
      messages: request.messages.map(toWireMessage),
      stream: true,
      stream_options: { include_usage: true },
      ...(request.tools?.length ? { tools: request.tools.map(toWireTool) } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      ...(request.reasoningEffort ? { reasoning_effort: request.reasoningEffort } : {}),
    })

    let response: IncomingMessage
    try {
      response = await openSecure(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${request.apiKey}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
        },
        body,
        signal: request.signal,
        timeoutMs: request.timeoutMs ?? 60_000,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (request.signal?.aborted || /已取消/.test(message)) throw new ModelError('cancelled', '已取消')
      if (/超时/.test(message)) throw new ModelError('timeout', message)
      throw new ModelError('upstream', message)
    }

    const status = response.statusCode ?? 0
    if (status !== 200) {
      const text = await readAll(response).catch(() => '')
      throw new ModelError(classify(status), upstreamMessage(status, text), status)
    }

    yield* readSse(response)
  },
}

function toWireMessage(message: ChatMessage): Record<string, unknown> {
  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.toolCallId, content: message.content }
  }
  if (message.role === 'assistant' && message.toolCalls?.length) {
    return {
      role: 'assistant',
      content: message.content,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.args },
      })),
    }
  }
  return { role: message.role, content: message.content }
}

function toWireTool(tool: ToolSchema): Record<string, unknown> {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }
}
