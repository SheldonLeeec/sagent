import { useEffect, useState } from 'react'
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
import { normalizeImageSyntax, parseBlocks, sizeOf, trimOpenImage } from './markdown'
import type { Block } from './markdown'
import { parseCallout, parseCompare, parseGallery, parseMetrics, parseProduct, parseSteps, parseTimeline } from './blocks'
import { fullSrc, thumbSrc } from './img'
import { Sandbox } from './Sandbox'
import { ArtifactCard, ArtifactPending } from './ArtifactCard'
import { parseArtifact } from './artifactSpec'
import { imageKind } from './imageSrc'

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

/**
 * 图组的翻页灯箱。
 *
 * 散图点开放大就够了；图组是要「比」的 —— 看完第 1 张要能直接切到第 2 张，
 * 关掉再点一次很打断比较的动作。左右键与 Esc 也一起接上。
 */
function GalleryLightbox({ items, index, onIndex, onClose }: {
  items: { src: string; caption: string; label?: string }[]
  index: number
  onIndex: (next: number) => void
  onClose: () => void
}) {
  const step = (delta: number) => onIndex((index + delta + items.length) % items.length)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
      else if (event.key === 'ArrowLeft') step(-1)
      else if (event.key === 'ArrowRight') step(1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const item = items[index]
  if (!item) return null

  return (
    <div className="md-lightbox" role="dialog" aria-modal="true" onClick={onClose}>
      {items.length > 1 && (
        <button className="md-lightbox-nav prev" type="button" aria-label="上一张"
          onClick={(event) => { event.stopPropagation(); step(-1) }}>‹</button>
      )}
      <img src={item.src} alt={item.caption} onClick={(event) => event.stopPropagation()} />
      {items.length > 1 && (
        <button className="md-lightbox-nav next" type="button" aria-label="下一张"
          onClick={(event) => { event.stopPropagation(); step(1) }}>›</button>
      )}
      <span className="md-lightbox-hint">
        {item.label ? `${item.label} · ` : ''}{item.caption}
        {items.length > 1 ? ` · ${index + 1}/${items.length} · ← → 切换` : ''}
      </span>
    </div>
  )
}

function Image({ src, alt, label, onOpen }: { src: string; alt: string; label?: string; onOpen?: () => void }) {
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  const kind = imageKind(src)
  const size = sizeOf(alt)

  /* 外链默认不加载：浏览器直连会把 IP 与阅读行为交出去。
     要显示外图，让 agent 用 fetch_image 下载后给 /api/file/<id> */
  if (kind === 'blocked') {
    return <span className="md-file-chip" title="外链图片未加载：避免向第三方暴露 IP；可让 agent 下载到本地后再显示">图片：{alt || src}</span>
  }

  /* 地址在、文件不在（服务端已尽量清洗，这里是最后一道）：说清是取不到，不摆一个破图图标 */
  if (failed) {
    return <span className="md-file-chip" title="图片地址无效或文件已被清理">图片未能加载：{alt || src}</span>
  }

  return (
    <figure className="md-figure">
      <button className="md-figure-btn" onClick={() => (onOpen ? onOpen() : setOpen(true))} type="button" aria-label={alt || '放大图片'}>
        <img
          className="md-img"
          src={thumbSrc(src, 800)}
          alt={alt}
          /* 有尺寸就写死比例：加载前先占位，别把正文推来推去 */
          width={size?.width}
          height={size?.height}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      </button>
      {(alt || label) && (
        <figcaption className="md-figure-cap">
          {label && <span className="md-figure-lead">{label}</span>}
          {alt && <span>{alt}</span>}
        </figcaption>
      )}
      {open && (
        <div className="md-lightbox" role="dialog" aria-modal="true" onClick={() => setOpen(false)}>
          <img src={fullSrc(src)} alt={alt} />
          <span className="md-lightbox-hint">点击任意处关闭</span>
        </div>
      )}
    </figure>
  )
}

function inline(text: string) {
  const safe = trimOpenImage(normalizeImageSyntax(text))
  const parts = safe.split(/(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`]+`|!\[[^\]]*\]\([^)]+\)|\[[^\]]+\]\([^)]+\)|\$[^$\n]+\$)/g)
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


/** 围栏组件的渲染。每个组件只认一种结构，读不出来就退回原文，不硬套。 */
/**
 * 图组。单独一个组件是因为要持有「当前放大到第几张」的 state ——
 * Component 在 hooks 之前就有 early return（未闭合骨架），state 放不进去。
 */
function GalleryBlock({ data }: { data: ReturnType<typeof parseGallery> }) {
  const [lightbox, setLightbox] = useState<number | null>(null)
  return (
    <div className="cb cb-gallery">
      {data.title && <div className="cb-gallery-title">{inline(data.title)}</div>}
      <div className={`cb-gallery-grid${data.items.length === 3 ? ' three' : ''}`}>
        {data.items.map((item, i) => (
          <Image key={i} src={item.src} alt={item.caption} label={item.label} onOpen={() => setLightbox(i)} />
        ))}
      </div>
      {lightbox !== null && (
        <GalleryLightbox
          items={data.items}
          index={Math.min(lightbox, data.items.length - 1)}
          onIndex={setLightbox}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  )
}

/**
 * 组件认不出来时的降级：把 body 当普通正文渲染。
 *
 * 原来的做法是 `return null` —— 整块消失。可 body 里往往就有用户要的东西
 * （比如产品卡里的那张图），一并吞掉的结果是：模型明明贴了图，
 * 用户却只看到「就是这张」四个字，然后反复要求「贴出来」。
 *
 * 宁可样子难看，也不要让内容凭空消失。
 */
function ComponentFallback({ body }: { body: string }) {
  const lines = body.split('\n')
    .map((line) => line.trimEnd())
    /* 只剩键名的行（`图:`）不算内容：模型没取到图时会留这么个空壳，
       渲染出来就是一个孤零零的「图:」，比不显示更让人困惑 */
    .filter((line) => line.trim() && !/^[^:：]{1,6}[:：]\s*$/.test(line.trim()))
  if (!lines.length) return null
  return (
    <div className="cb cb-fallback">
      {lines.map((line, index) => <div key={index}>{inline(line)}</div>)}
    </div>
  )
}

function Component({ name, body, closed, streaming }: { name: string; body: string; closed: boolean; streaming: boolean }) {
  /* 流式未闭合：先画骨架，等收尾再填内容 —— 避免整块突然蹦出来。
     但**收尾后还没闭合**就不能再画骨架了：模型忘了写结尾的 `:::` 时，
     用户看到的是两条灰条，内容全丢。这时候按已闭合处理，能渲染多少算多少。 */
  /* 产物流式生成时用专门的骨架：能把已经吐出来的标题先显示出来 */
  if (name === 'artifact' && !closed && streaming) return <ArtifactPending body={body} />

  if (!closed && streaming) {
    return (
      <div className="cb cb-skeleton" aria-busy>
        <div className="cb-skeleton-title">{name}</div>
        <div className="cb-skeleton-line" />
        <div className="cb-skeleton-line short" />
      </div>
    )
  }

  if (name === 'compare') {
    const data = parseCompare(body)
    if (!data) return <pre className="md-code"><code>{body}</code></pre>
    return (
      <div className="cb cb-compare">
        <table>
          <thead>
            <tr>{data.header.map((cell, i) => <th key={i}>{inline(cell)}</th>)}</tr>
          </thead>
          <tbody>
            {data.rows.map((row, i) => (
              <tr key={i}>
                {row.map((cell, j) => (
                  <td key={j} className={j === 0 ? 'cb-key' : ''}>{inline(cell)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }

  if (name === 'steps') {
    const items = parseSteps(body)
    if (!items.length) return <pre className="md-code"><code>{body}</code></pre>
    return (
      <ol className="cb cb-steps">
        {items.map((item, i) => (
          <li key={i}>
            <span className="cb-step-no">{i + 1}</span>
            <div>
              <span className="cb-step-title">{inline(item.title)}</span>
              {item.detail && (/!\[[^\]]*\]\([^)]+\)/.test(item.detail)
                ? <div className="cb-step-detail">{inline(item.detail)}</div>
                : <p className="cb-step-detail">{inline(item.detail)}</p>)}
            </div>
          </li>
        ))}
      </ol>
    )
  }

  if (name === 'metric') {
    const items = parseMetrics(body)
    if (!items.length) return <pre className="md-code"><code>{body}</code></pre>
    return (
      <div className="cb cb-metrics">
        {items.map((item, i) => (
          <div className="cb-metric" key={i}>
            <span className="cb-metric-label">{item.label}</span>
            <span className="cb-metric-value">{item.value}</span>
            {item.note && <span className="cb-metric-note">{item.note}</span>}
          </div>
        ))}
      </div>
    )
  }

  if (name === 'callout') {
    const { tone, text } = parseCallout(body)
    if (!text) return null
    return (
      <div className={`cb cb-callout ${tone}`}>
        <span className="cb-callout-tag">{tone === 'warn' ? '注意' : tone === 'tip' ? '建议' : '说明'}</span>
        <div className="cb-callout-body"><Markdown text={text} /></div>
      </div>
    )
  }

  if (name === 'gallery') {
    const data = parseGallery(body)
    /* 解析不出图组就当普通正文渲染：body 里只要有图片语法，用户就还能看到图。
       （只有整段是「这节没图可配」这种说明时才什么都不画） */
    if (!data.items.length) return /!\[[^\]]*\]\(/.test(body) ? <ComponentFallback body={body} /> : null
    return <GalleryBlock data={data} />
  }

  if (name === 'product') {
    const card = parseProduct(body)
    /* 卡片字段不全（比如模型把名称写在围栏行上、body 里只剩图）时，
       降级成普通正文 —— 至少让那张图显示出来 */
    if (!card) return <ComponentFallback body={body} />
    return (
      <div className="cb cb-product">
        {card.image && (
          <div className="cb-product-media">
            <Image src={card.image} alt="" />
          </div>
        )}
        <div className="cb-product-main">
          <div className="cb-product-name">{inline(card.name)}</div>
          {card.subtitle && <div className="cb-product-sub">{inline(card.subtitle)}</div>}
          {card.specs.length > 0 && (
            <div className="cb-product-specs">
              {card.specs.map((spec, i) => <span key={i}>{inline(spec)}</span>)}
            </div>
          )}
          {card.price && <div className="cb-product-price">{inline(card.price)}</div>}
          {card.verdict && <div className="cb-product-verdict">{inline(card.verdict)}</div>}
        </div>
      </div>
    )
  }

  if (name === 'timeline') {
    const items = parseTimeline(body)
    if (!items.length) return <pre className="md-code"><code>{body}</code></pre>
    return (
      <ol className="cb cb-timeline">
        {items.map((item, i) => (
          <li key={i}>
            <span className="cb-timeline-dot" aria-hidden />
            {item.when && <span className="cb-timeline-when">{item.when}</span>}
            <span className="cb-timeline-text">{inline(item.text)}</span>
          </li>
        ))}
      </ol>
    )
  }

  if (name === 'html') return <Sandbox html={body} />

  /* 产物：配置坏到救不回来才退回代码块，其余都交给卡片 */
  if (name === 'artifact') {
    const parsed = parseArtifact(body)
    if (!parsed.ok) return <pre className="md-code"><code>{body}</code></pre>
    return <ArtifactCard spec={parsed.spec} />
  }

  return <pre className="md-code"><code>{body}</code></pre>
}

function renderBlock(block: Block, key: number, streaming = false) {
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
    case 'component':
      return <Component key={key} name={block.name} body={block.body} closed={block.closed || !streaming} streaming={streaming} />
    case 'hr':
      return <hr className="md-hr" key={key} />
    default:
      /* 段落里有图片时不能用 <p>：图片会渲染成 <figure>，而 <figcaption> 不能挂在 <p> 下 */
      return /!\[[^\]]*\]\([^)]+\)/.test(block.text)
        ? <div className="md-para" key={key}>{inline(block.text)}</div>
        : <p key={key}>{inline(block.text)}</p>
  }
}

/**
 * streaming 决定「没闭合的围栏」怎么画：
 * 流式时画骨架（内容还会长出来），结束后按已闭合解析（模型可能忘了写 `:::`）。
 */
export function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return <>{parseBlocks(text).map((block, index) => renderBlock(block, index, streaming))}</>
}
