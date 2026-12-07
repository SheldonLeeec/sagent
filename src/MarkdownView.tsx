import { parseBlocks } from './markdown'
import type { Block } from './markdown'

/**
 * 极简 Markdown 渲染。对话和会议室共用一份 ——
 * 模型吐的是 Markdown，不渲染的话 `**加粗**` 和表格会原样显示。
 */

function inline(text: string) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return parts.map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={index}>{part.slice(2, -2)}</strong>
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={index}>{part.slice(1, -1)}</code>
    return <span key={index}>{part}</span>
  })
}

function renderBlock(block: Block, key: number) {
  switch (block.kind) {
    case 'heading': {
      const Tag = (`h${Math.min(block.level + 2, 6)}`) as 'h3' | 'h4' | 'h5' | 'h6'
      return <Tag key={key}>{inline(block.text)}</Tag>
    }
    case 'ul':
      return <ul key={key}>{block.items.map((item, i) => <li key={i}>{inline(item)}</li>)}</ul>
    case 'ol':
      return <ol key={key}>{block.items.map((item, i) => <li key={i}>{inline(item)}</li>)}</ol>
    case 'table':
      return (
        <div className="md-table-wrap" key={key}>
          <table className="md-table">
            <thead>
              <tr>{block.header.map((cell, i) => <th key={i}>{inline(cell)}</th>)}</tr>
            </thead>
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={i}>{row.map((cell, j) => <td key={j}>{inline(cell)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    case 'code':
      return <pre className="md-code" key={key}><code>{block.text}</code></pre>
    case 'quote':
      return <blockquote className="md-quote" key={key}>{inline(block.text)}</blockquote>
    case 'hr':
      return <hr className="md-hr" key={key} />
    default:
      return <p key={key}>{inline(block.text)}</p>
  }
}

export function Markdown({ text }: { text: string }) {
  return <>{parseBlocks(text).map(renderBlock)}</>
}
