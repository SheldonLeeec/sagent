import { useEffect, useRef, useState } from 'react'
import { initialFlow } from '../FlowView'
import type { FlowBlock, FlowState } from '../FlowView'
import type { Role } from '../data'
import { loadJson, saveJson } from '../storage'

/**
 * 工作流画布的状态与撤销栈。
 *
 * 从 App.tsx 抽出来：画布的增删改、历史、持久化和会话/工作区无关，
 * 留在 App 里只会让那个组件继续变大。
 *
 * 两条约定：
 * 1. 运行中的状态变化不进历史 —— 动画步骤不是用户操作，撤销它们没有意义。
 * 2. 只持久化结构（积木、连线、起点、视图），不持久化播放进度。
 */

const saved = loadJson<Partial<FlowState>>('sagent-flow', {})

export function useFlow(roles: Role[]) {
  const [flow, setFlow] = useState<FlowState>(() => ({
    ...initialFlow,
    ...saved,
    running: false,
    activeIds: [],
    doneIds: [],
    log: [],
    progress: '',
  }))
  const history = useRef<FlowState[]>([])

  useEffect(() => {
    const { blocks, edges, startId, zoom, panX, panY, goal, workspaceId, sourceConversationId, rounds, maxConcurrency, roleGaps } = flow
    saveJson('sagent-flow', { blocks, edges, startId, zoom, panX, panY, goal, workspaceId, sourceConversationId, rounds, maxConcurrency, roleGaps })
  }, [flow])

  /** 所有画布改动都走这里，顺带记历史 */
  function update(next: FlowState | ((current: FlowState) => FlowState)) {
    setFlow((current) => {
      const resolved = typeof next === 'function' ? next(current) : next
      if (!current.running && resolved !== current) {
        history.current.push(current)
        if (history.current.length > 40) history.current.shift()
      }
      return resolved
    })
  }

  const undo = () => {
    const previous = history.current.pop()
    if (previous) setFlow({ ...previous, running: false, activeIds: [] })
  }

  const addBlock = (roleId: string) => {
    update((current) => {
      const index = current.blocks.length
      const block: FlowBlock = {
        id: `b-${Date.now().toString(36)}-${index}`,
        kind: 'agent',
        roleId,
        label: roles.find((item) => item.id === roleId)?.name ?? '任务',
        x: 40 + (index % 3) * 210,
        y: 40 + Math.floor(index / 3) * 96,
      }
      return { ...current, blocks: [...current.blocks, block], startId: current.startId ?? block.id }
    })
  }

  return { flow, update, undo, addBlock, canUndo: () => history.current.length > 0 }
}
