import { useEffect, useState } from 'react'
import { Check, Play, Plus, Refresh, Trash } from './icons'
import { api } from './api'
import type { ScheduleView } from './api'
import type { Role, Workspace } from './data'

/**
 * 定时任务：每天到点跑一条目标，结果留在这儿。
 *
 * 对话存在浏览器里，服务端看不见，所以定时结果不回写对话 ——
 * 每个任务自己存最近一次的摘要，打开这一页就能读。
 */
export function SchedulesPane({ workspace, roles }: { workspace: Workspace; roles: Role[] }) {
  const [items, setItems] = useState<ScheduleView[]>([])
  const [goal, setGoal] = useState('')
  const [time, setTime] = useState('09:00')
  const [roleId, setRoleId] = useState(roles[0]?.id ?? 'implementer')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState<string | null>(null)

  const load = async () => {
    try {
      const { items: list } = await api.listSchedules()
      setItems(list)
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem))
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const role = roles.find((item) => item.id === roleId) ?? roles[0]

  const create = async () => {
    if (!goal.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await api.createSchedule({
        goal: goal.trim(),
        time,
        workspaceId: workspace.id,
        workspaceDir: workspace.directory,
        roleId: role?.id ?? 'implementer',
        roleName: role?.name ?? '实现工程师',
        providerId: role?.provider ?? 'deepseek',
        model: role?.model ?? 'deepseek-chat',
        fullAccess: workspace.fullAccess,
      })
      setGoal('')
      await load()
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="pane sched-pane">
      <h2>定时任务</h2>
      <p className="pane-note">
        每天到点在本机跑一次；工作区是 <strong>{workspace.name}</strong>
        {workspace.directory ? `（${workspace.directory}）` : '（还没选目录）'}，
        权限为{workspace.fullAccess ? '完全访问' : '只读'}。结果保存在任务上，不写进对话。
      </p>

      <div className="sched-form">
        <label className="acc-field"><span>目标</span>
          <textarea rows={2} value={goal} placeholder="例如：检查工作区里最近的改动，写一份变更摘要"
            onChange={(event) => setGoal(event.target.value)} />
        </label>
        <div className="sched-row">
          <label className="acc-field"><span>每天</span>
            <input type="time" value={time} onChange={(event) => setTime(event.target.value)} />
          </label>
          <label className="acc-field"><span>角色</span>
            <select value={roleId} onChange={(event) => setRoleId(event.target.value)}>
              {roles.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          <button className="primary" disabled={!goal.trim() || busy} onClick={() => void create()}>
            <Plus size={13} />{busy ? '创建中…' : '添加'}
          </button>
        </div>
      </div>

      {error && <p className="sched-error">{error}</p>}

      <div className="sched-list">
        {!items.length && <p className="pane-note">还没有定时任务。</p>}
        {items.map((item) => (
          <div key={item.id} className="sched-item">
            <div className="sched-head">
              <strong>{item.time}</strong>
              <span className={item.enabled ? 'sched-state on' : 'sched-state'}>{item.enabled ? '启用' : '暂停'}</span>
              <span className="sched-goal">{item.goal}</span>
              <span className={`sched-status ${item.lastStatus ?? ''}`}>
                {item.lastStatus === 'done' ? '上次成功' : item.lastStatus === 'failed' ? '上次失败' : item.lastStatus === 'running' ? '正在跑' : '还没跑过'}
              </span>
            </div>
            {item.lastError && <p className="sched-error">{item.lastError}</p>}
            {item.lastResult && (
              <div className="sched-result">
                <button onClick={() => setOpen(open === item.id ? null : item.id)}>
                  {open === item.id ? '收起结果' : '查看最近结果'}
                </button>
                {open === item.id && <pre>{item.lastResult}</pre>}
              </div>
            )}
            <div className="sched-actions">
              <button onClick={() => void api.runSchedule(item.id).then(load).catch((problem) => setError(String(problem)))}>
                <Play size={12} />立即运行
              </button>
              <button onClick={() => void api.updateSchedule(item.id, { enabled: !item.enabled }).then(load)}>
                {item.enabled ? '暂停' : '启用'}
              </button>
              <button onClick={() => void load()} title="刷新"><Refresh size={12} /></button>
              <button className="danger" onClick={() => void api.deleteSchedule(item.id).then(load)}>
                <Trash size={12} />删除
              </button>
            </div>
          </div>
        ))}
      </div>

      <p className="pane-note"><Check size={11} />同一任务一天只跑一次；服务没开着的时候不会补跑。</p>
    </div>
  )
}
