import { useState } from 'react'
import type { CSSProperties } from 'react'
import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import css from 'highlight.js/lib/languages/css'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import python from 'highlight.js/lib/languages/python'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { parseBlocks } from './markdown'
import type { Block } from './markdown'

/**
 * Markdown 渲染。对话、会议室、节点产出共用一份。
 *
 * 三层处理各自解决一类问题：
 * - 块级：标题 / 列表 / 表格（带对齐）/ 代码 / 公式 / 任务列表 / 引用
 * - 行内：加粗、斜体、行内代码、链接、图片、行内公式
 * - 代码：真实语法高亮 + 语言标签 + 复制
 *
 * 安全约定：模型输出视为不可信输入。代码用库生成的高亮串，公式交给 KaTeX
 * （关闭 trust），图片只放行白名单域名，其余降级成文字，绝不拼任意 HTML。
 */

hljs.registerLanguage('bash', bash)
hljs.registerLanguage('sh', bash)
hljs.registerLanguage('shell', bash)
hljs.registerLanguage('css', css)
hljs.registerLanguage('javascript', javascript)
hljs.registerLanguage('js', javascript)
hljs.registerLanguage('json', json)
hljs.registerLanguage('python', python)
hljs.registerLanguage('py', python)
hljs.registerLanguage('typescript', typescript)
hljs.registerLanguage('ts', typescript)
hljs.registerLanguage('tsx', typescript)
hljs.registerLanguage('html', xml)
hljs.registerLanguage('xml', xml)

/** 图片白名单：只放行这几个常被引用的图床，其余一律降级成文字 */
const IMAGE_HOSTS = new Set([
  'raw.githubusercontent.com',
  'user-images.githubusercontent.com',
  'cdn.jsdelivr.net',
])

function tex(expr: string, display = false): string | null {
  try {
    return katex.renderToString(expr, { displayMode: display, throwOnError: false, trust: false })
  } catch {
    return null
  }
}

function Link({ href, text }: { href: string; text: string }) {
  let host = ''
  try {
    const url = new URL(href)
    if (!/^https?:$/.test(url.protocol)) return <span>{text}</span>
    host = url.host.replace(/^www\./, '')
  } catch {
    return <span>{text}</span>
  }
  return (
    <a className="md-link" href={href} target="_blank" rel="noreferrer noopener">
      <span className="md-link-text">{text}</span>
      <span className="md-link-host">{host}</span>
    </a>
  )
}

function Image({ src, alt }: { src: string; alt: string }) {
  try {
    const url = new URL(src)
    if (url.protocol !== 'https:' || !IMAGE_HOSTS.has(url.host)) throw new Error('blocked')
    return <img className="md-img" src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" />
  } catch {
    /* 本地路径与外链图都不直接加载：外链会泄露 IP，本地还没有文件服务 */
    return <span className="md-file-chip" title="图片未加载：仅放行白名单域名">图片：{alt || src}</span>
  }
}

function inline(text: string) {
  const parts = text.split(/(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`]+`|!\[[^\]]*\]\([^)]+\)|\[[^\]]+\]\([^)]+\)|\$[^$\n]+\$)/g)
  return parts.map((part, index) => {
    if (!part) return null
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={index}>{part.slice(2, -2)}</strong>
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) return <em key={index}>{part.slice(1, -1)}</em>
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={index}>{part.slice(1, -1)}</code>

    const image = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(part)
    if (image) return <Image key={index} src={image[2]} alt={image[1]} />

    const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part)
    if (link) return <Link key={index} href={link[2]} text={link[1]} />

    const math = /^\$([^$]+)\$$/.exec(part)
    if (math) {
      const html = tex(math[1])
      if (html) return <span key={index} className="md-math-inline" dangerouslySetInnerHTML={{ __html: html }} />
      return <code key={index}>{math[1]}</code>
    }

    return <span key={index}>{part}</span>
  })
}

/* 代码块里的 code 要清掉「行内代码」的底色与边框，否则正文样式会把它糊成一块白板 */
const CODE_RESET: CSSProperties = { background: 'transparent', border: 0, padding: 0, borderRadius: 0 }

function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const [copied, setCopied] = useState(false)
  const label = lang || 'text'

  let html = ''
  try {
    html = lang && hljs.getLanguage(lang)
      ? hljs.highlight(text, { language: lang }).value
      : hljs.highlightAuto(text).value
  } catch {
    html = ''
  }

  const copy = () => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    }).catch(() => {})
  }

  return (
    <div className="md-codeblock">
      <div className="md-code-head">
        <span className="md-code-lang">{label}</span>
        <button className="md-code-copy" onClick={copy}>{copied ? '已复制' : '复制'}</button>
      </div>
      {html
        ? <pre className="md-code"><code className="hljs" style={CODE_RESET} dangerouslySetInnerHTML={{ __html: html }} /></pre>
        : <pre className="md-code"><code style={CODE_RESET}>{text}</code></pre>}
    </div>
  )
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
    case 'tasks':
      return (
        <ul className="md-tasks" key={key}>
          {block.items.map((item, i) => (
            <li key={i} className={item.checked ? 'done' : ''}>
              <span className="md-check" aria-hidden>{item.checked ? '✓' : ''}</span>
              <span>{inline(item.text)}</span>
            </li>
          ))}
        </ul>
      )
    case 'table':
      return (
        <div className="md-table-wrap" key={key}>
          <table className="md-table">
            <thead>
              <tr>
                {block.header.map((cell, i) => (
                  <th key={i} style={{ textAlign: block.align[i] ?? undefined }}>{inline(cell)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={i}>
                  {row.map((cell, j) => (
                    <td key={j} style={{ textAlign: block.align[j] ?? undefined }}>{inline(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    case 'code':
      return <CodeBlock key={key} lang={block.lang} text={block.text} />
    case 'math': {
      const html = tex(block.text, true)
      if (!html) return <pre className="md-code" key={key}><code>{block.text}</code></pre>
      return <div className="md-math" key={key} dangerouslySetInnerHTML={{ __html: html }} />
    }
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
