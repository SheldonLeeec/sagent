import { useEffect, useRef, useState } from 'react'
import { addEdge, Background, Controls, ReactFlow } from '@xyflow/react'
import type { Connection, ReactFlowInstance } from '@xyflow/react'
import '@xyflow/react/style.css'
import { Plus, RotateCcw, Save, Trash2, Unlink } from 'lucide-react'
import { id } from './model'
import type { Role } from './model'
import { exampleGraph, kindLabels, phaseLabels, validateWorkflowTemplate, workflowTemplates, type WorkflowTemplate } from './workflow'
import type { FlowNode, Graph, Kind, Phase } from './workflow'

export function Canvas({ graph, update, roles, locked, templates, saveTemplate }: {
  graph: Graph; update: (change: (current: Graph) => Graph) => void; roles: Role[]; locked: boolean
  templates: WorkflowTemplate[]; saveTemplate: (template: WorkflowTemplate) => void
}) {
  const [selectedTemplate, setSelectedTemplate] = useState('')
  const [demoStep, setDemoStep] = useState(-1)
  const [flow, setFlow] = useState<ReactFlowInstance<FlowNode> | null>(null)
  const host = useRef<HTMLDivElement>(null)
  // 画布宽度变化（切模式、拖窗口、收起侧栏）时重新适配，避免节点被裁到视野外。
  useEffect(() => {
    if (!flow || !host.current) return
    let frame = 0
    let last = host.current.clientWidth
    const observer = new ResizeObserver(() => {
      const width = host.current?.clientWidth ?? 0
      if (!width || Math.abs(width - last) < 24) return
      last = width
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => flow.fitView({ padding: 0.18 }))
    })
    observer.observe(host.current)
    return () => { observer.disconnect(); cancelAnimationFrame(frame) }
  }, [flow])
  const allTemplates = [...workflowTemplates, ...templates]
  const template = allTemplates.find((item) => item.id === selectedTemplate)
  const selected = graph.nodes.find((node) => node.selected)
  const patch = (data: Partial<NonNullable<typeof selected>['data']>) => {
    update((current) => ({
      ...current,
      nodes: current.nodes.map((node) => node.id === selected?.id ? { ...node, data: { ...node.data, ...data } } : node),
    }))
  }
  const addNode = () => update((current) => ({
    ...current,
    nodes: [...current.nodes.map((node) => ({ ...node, selected: false })), {
      id: id(), position: { x: current.nodes.length * 40, y: 210 }, selected: true,
      data: { label: '新节点', kind: 'work', phase: 'each', role: roles[0]?.id || '', instruction: '', tools: false },
    }],
  }))
  const connect = (edge: Connection) => update((current) => ({ ...current, edges: addEdge(edge, current.edges) }))
  return (
    <section className="workflow-editor" aria-label="工作流画布">
      <div className="canvas-actions" aria-label="画布工具">
        <label className="template-picker">工作流模板<select value={selectedTemplate} onChange={(event) => {
          const next = allTemplates.find((item) => item.id === event.target.value)
          setSelectedTemplate(event.target.value)
          setDemoStep(-1)
          if (next) update(() => structuredClone(next.graph))
        }}><option value="">选择用途与模板…</option>
          {[...new Set(allTemplates.map((item) => item.category))].map((category) => <optgroup key={category} label={category}>
            {allTemplates.filter((item) => item.category === category).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </optgroup>)}
        </select></label>
        <button className="primary-button" onClick={addNode} disabled={locked}><Plus size={13} />添加节点</button>
        <button disabled={locked || !selected} onClick={() => update((current) => ({
          nodes: current.nodes.filter((node) => node.id !== selected?.id),
          edges: current.edges.filter((edge) => edge.source !== selected?.id && edge.target !== selected?.id),
        }))}><Trash2 size={13} />删除节点</button>
        <button disabled={locked || (!graph.edges.some((edge) => edge.selected))} onClick={() => update((current) => ({
          ...current, edges: current.edges.filter((edge) => !edge.selected),
        }))}><Unlink size={13} />删除连线</button>
        <button disabled={locked} onClick={() => update(exampleGraph)}><RotateCcw size={13} />载入示例</button>
        {graph.nodes.length > 0 && <button disabled={locked} onClick={() => {
          const name = window.prompt('给此工作流模板命名')?.trim()
          if (!name) return
          const category = window.prompt('模板分类', '自定义')?.trim() || '自定义'
          const template = { id: `user-${id()}`, name, category: category as WorkflowTemplate['category'],
            description: '用户保存的自定义工作流模板。', steps: graph.nodes.map((node) => node.data.label),
            graph: structuredClone(graph), messages: [] } satisfies WorkflowTemplate
          const errors = validateWorkflowTemplate(template, roles)
          if (errors.length) { window.alert(errors.join('\n')); return }
          saveTemplate(template)
        }}><Save size={13} />保存为模板</button>}
      </div>
      {template && <section className="template-detail" aria-label="工作流模板说明">
        <div><strong>{template.name}</strong><span>{template.category} · {template.description}</span>
          <span>流程：{template.steps.join(' → ')}</span></div>
        {template.messages.length > 0 && <div className="template-demo">
          <div><strong>消息流演示 {demoStep < 0 ? '· 准备就绪' : `· ${demoStep + 1}/${template.messages.length}`}</strong>
            <div className="template-demo-actions">
              <button onClick={() => setDemoStep((step) => Math.max(0, step - 1))} disabled={demoStep <= 0}>上一步</button>
              <button className="primary-button" onClick={() => setDemoStep((step) => step < template.messages.length - 1 ? step + 1 : -1)}>
                {demoStep < 0 ? '演示消息如何流动' : demoStep === template.messages.length - 1 ? '重新播放' : '下一步'}
              </button>
              <button onClick={() => setDemoStep(-1)} disabled={demoStep < 0}>重置</button>
            </div>
          </div>
          {demoStep >= 0 && <article className="template-message"><small>{template.messages[demoStep].from} → {template.messages[demoStep].to}</small>
            <p>{template.messages[demoStep].text}</p></article>}
          <p className="muted">此演示展示模板中的示例交接，不调用模型或执行任务。</p>
        </div>}
      </section>}
      <div className="flow-canvas" ref={host}>
        <ReactFlow<FlowNode>
          onInit={setFlow}
          nodes={graph.nodes.map((node) => ({
            ...node,
            style: {
              borderColor: { before: '#3f6b60', each: '#3c5c8f', after: '#6b5891' }[node.data.phase],
              width: 136, padding: '9px 11px', borderRadius: 10, fontSize: 12,
              background: node.selected ? '#2d3540' : '#242830', color: '#e9e9ec',
            },
          }))}
          edges={graph.edges}
          defaultEdgeOptions={{ type: 'smoothstep' }}
          onNodesChange={(changes) => update((current) => ({ ...current, nodes: changes.applyTo(current.nodes) }))}
          onEdgesChange={(changes) => update((current) => ({ ...current, edges: changes.applyTo(current.edges) }))}
          onConnect={connect}
          nodesDraggable={!locked}
          nodesConnectable={!locked}
          deleteKeyCode={locked ? null : ['Backspace', 'Delete']}
          fitView
          fitViewOptions={{ padding: 0.18, maxZoom: 1.1 }}
          minZoom={0.15}
          className="dark"
        >
          <Background gap={22} size={1} color="#2b2b32" />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
      {selected && (
        <fieldset className="node-edit" disabled={locked}>
          <label>节点名<input value={selected.data.label} onChange={(e) => patch({ label: e.target.value })} /></label>
          <label>类型<select value={selected.data.kind} onChange={(e) => {
            const kind = e.target.value as Kind
            patch({ kind, ...(kind === 'plan' ? { phase: 'before' } : kind === 'final' ? { phase: 'after' } : {}) })
          }}>{Object.entries(kindLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label>阶段<select value={selected.data.phase} onChange={(e) => patch({ phase: e.target.value as Phase })}>
            {Object.entries(phaseLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label>负责角色<select value={selected.data.role} onChange={(e) => patch({ role: e.target.value })}>
            {roles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
          </select></label>
          <label className="wide">节点指令<textarea rows={2} value={selected.data.instruction} onChange={(e) => patch({ instruction: e.target.value })} /></label>
          {['work', 'review', 'accept', 'final'].includes(selected.data.kind) && (
            <label className="check wide"><input type="checkbox" checked={selected.data.tools} onChange={(e) => patch({ tools: e.target.checked })} />
              {selected.data.kind === 'work' ? '启用 OpenCode 执行工具' : '启用 OpenCode 只读检查'}
            </label>
          )}
        </fieldset>
      )}
    </section>
  )
}


