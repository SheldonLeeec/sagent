import { createElement, memo } from 'react'
import Markdown from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

const leadingPipe = /^( {0,3})\\?\|/
const separatorRow = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/
const unescapeLeadingPipe = (line: string) => line.replace(/^( {0,3})\\\|/, '$1|')
// 模型偶尔把标题标记写进句子中间（「架构设计## 技术方案评估」），按分隔符处理。
const inlineHeading = /([^\s#])#{2,6}[ \t]+/g
const inlineHeadingCandidate = /[^\s#]#{2,6}[ \t]+/

export function normalizeMarkdown(text: string) {
  const lines = text.split(/\r?\n/)
  let fence = ''
  for (let index = 0; index < lines.length; index++) {
    let line = lines[index]
    const marker = line.match(/^ {0,3}([\x60]{3,}|~{3,})(.*)$/)
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = ''
      continue
    }
    if (marker) {
      fence = marker[1]
      continue
    }
    if (inlineHeadingCandidate.test(line) && !line.startsWith('    ') && !line.trimStart().startsWith('|')) {
      lines[index] = line.replace(inlineHeading, '$1：')
      line = lines[index]
    }
    if (!leadingPipe.test(line) || !separatorRow.test(unescapeLeadingPipe(lines[index + 1] || ''))) continue
    // Some models escape the opening pipe on each row. Repair only recognized table blocks.
    lines[index] = unescapeLeadingPipe(line)
    lines[++index] = unescapeLeadingPipe(lines[index])
    while (leadingPipe.test(lines[index + 1] || '')) {
      lines[++index] = unescapeLeadingPipe(lines[index])
    }
  }
  return lines.join('\n')
}

const components: Components = {
  table: ({ children }) => createElement('div', { className: 'markdown-table' },
    createElement('table', null, children)),
  img: ({ alt }) => alt || null,
}

export const MarkdownReply = memo(function MarkdownReply({ text }: { text: string }) {
  return createElement('div', { className: 'markdown-reply' },
    createElement(Markdown, { remarkPlugins: [remarkGfm], components, skipHtml: true }, normalizeMarkdown(text)))
})
