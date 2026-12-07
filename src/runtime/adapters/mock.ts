import type { AgentAdapter, Emit, FileChange, RunOutcome, TaskResult, TaskSpec } from '../../../shared/contracts'

/**
 * 演示适配器：按固定节奏把一段假过程发成 RunEvent。
 *
 * 它和 http 适配器实现同一个接口，所以界面完全不知道现在是假跑还是真跑 ——
 * P2 接上本地服务后，只需把 createMockAdapter() 换成 createHttpAdapter()。
 */

type Step =
  | { kind: 'tool'; text: string; command?: string; files?: FileChange[]; detail?: string; durationMs?: number }
  | { kind: 'note'; text: string }

const script: Step[] = [
  { kind: 'tool', text: '查看文件、运行校验：Composer.tsx', files: [{ path: 'src/Composer.tsx', additions: 18, deletions: 6 }], durationMs: 1800 },
  { kind: 'note', text: '先把输入区的角色选择拆成两层：常用按使用次数取前五，其余走完整的角色库。' },
  { kind: 'tool', text: '运行校验、修改：RoleLibrary.tsx', command: 'npx vite build', durationMs: 2600 },
  { kind: 'tool', text: '已读取 34 张图片', detail: 'clipboard/*.png · 4.2 MB', durationMs: 900 },
  { kind: 'tool', text: '运行测试：找到卡住的原因了', command: 'node --experimental-strip-types tests/flow-engine.test.mjs', durationMs: 1400 },
  { kind: 'note', text: '父节点等子节点、子节点又在等父节点，互相等把运行锁死了；改成只等「自己被激活」。' },
]

const conclusion = '改完了：输入区「常用前五 + 其他角色…」，其余走文件夹式角色库；`npm test` 6 项断言通过，`vite build` 通过。'

const PACE = 640
const TAIL = 1280

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function createMockAdapter(): AgentAdapter {
  return {
    id: 'mock',
    async run(spec: TaskSpec, emit: Emit, signal: AbortSignal): Promise<RunOutcome> {
      const startedAt = Date.now()
      let callSeq = 0
      emit({ type: 'task.started', taskId: spec.id, depth: 0, title: spec.title })

      for (const step of script) {
        await sleep(PACE, signal)
        if (step.kind === 'note') {
          emit({ type: 'task.note', taskId: spec.id, text: step.text })
        } else {
          const callId = `call-${startedAt.toString(36)}-${callSeq++}`
          emit({
            type: 'tool.call',
            taskId: spec.id,
            callId,
            tool: 'tool',
            text: step.text,
            command: step.command,
            files: step.files,
            detail: step.detail,
          })
          /* 演示里结果立刻回来；真实链路中这里是工具真正执行完的时刻 */
          emit({
            type: 'tool.result',
            taskId: spec.id,
            callId,
            ok: true,
            summary: '完成',
            durationMs: step.durationMs,
          })
        }
      }
      await sleep(TAIL, signal)

      const result: TaskResult = {
        taskId: spec.id,
        status: 'done',
        summary: conclusion,
        artifacts: [],
        /* 对话轮次没有机器可验收的产物，所以不带 evidence；
           P3 的工具任务必须带，缺 evidence 的 done 会被派发者打回。 */
        evidence: [],
        criteria: spec.doneCriteria.map((criterion) => ({ id: criterion.id, met: true })),
        risks: [],
        spend: { tokens: 0, ms: Date.now() - startedAt },
      }
      emit({ type: 'task.returned', taskId: spec.id, result })
      return { type: 'success', result }
    },
  }
}
