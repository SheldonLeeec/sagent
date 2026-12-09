import type { AgentAdapter, Emit, RunEvent, RunOutcome, TaskSpec } from '../../../shared/contracts'
import { PROTOCOL_VERSION } from '../../../shared/protocol'
import type { RunRequest } from '../../../shared/protocol'
import type { RunTransport } from '../transport'

/**
 * 真实适配器：把一次 TaskSpec 变成一次服务端 run，再把 SSE 帧折回 RunEvent。
 *
 * 与 mock 实现同一个接口，所以界面完全不知道现在是假跑还是真跑。
 *
 * 两条约定：
 * - 终态由 runStore 统一发出，这里只**返回** outcome，不 emit `run.finished`；
 * - 取消要通知服务端（`cancel`），否则上游请求会一直跑下去烧钱。
 */
export function createHttpAdapter(transport: RunTransport): AgentAdapter {
  return {
    id: 'http',
    async run(spec: TaskSpec, emit: Emit, signal: AbortSignal): Promise<RunOutcome> {
      const origin = spec.origin
      const request: RunRequest = {
        protocol: PROTOCOL_VERSION,
        runId: spec.id,
        threadId: origin?.threadId ?? spec.id,
        workspaceId: origin?.workspaceId ?? '',
        conversationId: origin?.conversationId ?? '',
        roleId: spec.assignee.roleId,
        roleName: spec.assignee.roleName,
        roleBrief: spec.assignee.roleBrief,
        providerId: spec.assignee.provider,
        model: spec.assignee.model,
        goal: spec.goal,
        workspaceDir: origin?.workspaceDir ?? '',
        fullAccess: Boolean(origin?.fullAccess),
        ...(origin?.depth ? { depth: origin.depth } : {}),
        roster: origin?.roster,
        history: spec.history ?? [],
        ...(spec.images?.length ? { images: spec.images } : {}),
      }

      await transport.start(request)

      try {
        for await (const frame of transport.events(request.runId, 0, signal)) {
          if (frame.kind === 'error') throw new Error(frame.event.message)
          /* 这条流只承载 run 事件；会议事件走自己的通道 */
          if (frame.kind !== 'run') continue

          const { seq: _seq, ts: _ts, runId: _runId, ...event } = frame.event
          if (event.type === 'run.finished') return event.outcome
          emit(event as RunEvent)
        }
      } catch (error) {
        if (signal.aborted) {
          await transport.cancel(request.runId)
          return { type: 'cancelled', reason: '用户停止' }
        }
        throw error
      }

      /* 流结束了却没见到终态：服务端异常关闭，按失败处理而不是假装成功 */
      return { type: 'failed', code: 'internal', message: '连接中断，没有收到终态' }
    },
  }
}
