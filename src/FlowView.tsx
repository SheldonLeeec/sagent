import { flowEdges, flowNodes } from './data'

const W = 190
const H = 58

export function FlowView() {
  return (
    <div className="flow-wrap">
      <div className="flow-canvas">
        {flowEdges.map((edge) => {
          const from = flowNodes.find((node) => node.id === edge.from)!
          const to = flowNodes.find((node) => node.id === edge.to)!
          const vertical = Math.abs(to.x - from.x) < 60

          if (vertical) {
            const x1 = from.x + W / 2
            const y1 = from.y + H
            const y2 = to.y
            return (
              <span key={`${edge.from}-${edge.to}`} className="flow-edge vertical"
                style={{ left: x1, top: y1, height: Math.max(y2 - y1, 8) }} />
            )
          }

          const x1 = from.x + W
          const y1 = from.y + H / 2
          const x2 = to.x
          const y2 = to.y + H / 2
          const width = Math.hypot(x2 - x1, y2 - y1)
          const angle = Math.atan2(y2 - y1, x2 - x1) * (180 / Math.PI)
          return (
            <span key={`${edge.from}-${edge.to}`} className="flow-edge"
              style={{ left: x1, top: y1, width, transform: `rotate(${angle}deg)` }} />
          )
        })}
        {flowNodes.map((node) => (
          <div key={node.id} className={`flow-node ${node.kind}`} style={{ left: node.x, top: node.y }}>
            <span className="kind">{node.kind === 'start' ? '起点' : node.kind === 'end' ? '终点' : 'Agent'}</span>
            <strong>{node.title}</strong>
            <span>{node.detail}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
