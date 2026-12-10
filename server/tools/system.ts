/**
 * 系统级工具：把「操作这台电脑」变成模型能调的几件事。
 *
 * 设计原则：
 * 1. 能不用依赖就不用 —— 剪贴板、截图、通知直接走系统自带能力；
 * 2. 每个工具都有明确的失败说明，不吞异常（模型看不到错误就没法换方法）；
 * 3. 网络类工具允许任意 http(s) 地址：这台机器是用户自己的，
 *    真正的边界是「危险命令要确认」和「文件工具限制在工作区」。
 */

import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dataRoot } from '../config.ts'
import { saveImage } from '../images.ts'
import type { Tool, ToolResult } from './index.ts'

const str = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback)
const num = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)

const isWindows = process.platform === 'win32'

/** 跑一段 PowerShell 并拿到 stdout（不进 shell 字符串拼接，参数走环境变量） */
function runPowerShell(script: string, env: Record<string, string> = {}, timeoutMs = 30_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-NonInteractive', '-Command', script],
      { windowsHide: true, env: { ...process.env, ...env } },
    )
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error('系统调用超时')) }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

function runPosix(command: string, args: string[], timeoutMs = 30_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error('系统调用超时')) }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

/** 统一兜底：工具里任何异常都要变成模型看得懂的一句话 */
async function guard(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run()
  } catch (error) {
    return { ok: false, content: error instanceof Error ? error.message : String(error) }
  }
}

const clip = (text: string, limit: number) => text.length <= limit ? text : `${text.slice(0, limit)}\n…（已截断，共 ${text.length} 字符）`

const systemTools: Tool[] = [
  {
    name: 'http_request',
    description: '发一个 HTTP 请求（GET/POST/PUT/PATCH/DELETE），返回状态码、content-type、字节数与响应正文（最多 20KB）。调任意 API、Webhook、内部服务都用它。加 probe=true 只取响应头（状态码/类型/大小），不下载正文 —— 判断一个地址通不通、文件多大时先用它，别整份下回来。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整地址（http/https）' },
        method: { type: 'string', description: 'GET / POST / PUT / PATCH / DELETE，默认 GET；probe=true 时强制 HEAD' },
        headers: { type: 'object', description: '请求头，如 {"Authorization":"Bearer ..."}' },
        body: { type: 'string', description: '请求体；JSON 请自己序列化成字符串' },
        timeoutMs: { type: 'number', description: '超时毫秒，默认 20000' },
        probe: { type: 'boolean', description: '只探测响应头，不下载正文。看源站是否可用、文件多大时用' },
      },
      required: ['url'],
    },
    async run(args, ctx) {
      return guard(async () => {
        const url = str(args.url).trim()
        if (!/^https?:\/\//i.test(url)) return { ok: false, content: '只支持 http/https 地址。' }
        const probe = args.probe === true
        const method = probe ? 'HEAD' : (str(args.method, 'GET') || 'GET').toUpperCase()
        const headers = (args.headers && typeof args.headers === 'object') ? args.headers as Record<string, string> : {}
        const body = typeof args.body === 'string' ? args.body : undefined
        const timeout = num(args.timeoutMs, 20_000)

        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), Math.max(1000, timeout))
        const abort = () => controller.abort()
        ctx.signal.addEventListener('abort', abort, { once: true })
        try {
          const request = (verb: string) => fetch(url, {
            method: verb,
            headers,
            body: verb === 'GET' || verb === 'HEAD' ? undefined : body,
            redirect: 'follow',
            signal: controller.signal,
          })

          let response = await request(method)
          /* 有些服务器不支持 HEAD（405/501）：退成 GET，但只读响应头，把正文流丢掉 */
          if (probe && (response.status === 405 || response.status === 501)) {
            await response.body?.cancel()
            response = await request('GET')
          }

          const contentType = response.headers.get('content-type') ?? '(无)'
          const declared = Number(response.headers.get('content-length') ?? '')
          const headerLines = [
            `HTTP ${response.status} ${response.statusText}`,
            `content-type: ${contentType}`,
          ]

          /* 探测模式：只要头，正文一个字节都不下 */
          if (probe) {
            await response.body?.cancel()
            const size = Number.isFinite(declared) && declared > 0
              ? `content-length: ${declared}`
              : 'content-length: 未知（服务器没返回这个头）'
            return {
              ok: response.ok,
              content: [
                ...headerLines,
                size,
                '',
                '（只探测，未下载正文。要看内容去掉 probe 或用 GET。）',
              ].join('\n'),
              summary: `HEAD ${response.status} · ${Number.isFinite(declared) && declared > 0 ? `${declared}B` : '未知大小'}`,
            }
          }

          /* 二进制不转文本：转出来全是乱码，模型没法判断，还白占上下文 */
          const isText = !contentType || /text\/|json|xml|javascript|svg|csv|x-www-form-urlencoded/i.test(contentType)
          if (!isText) {
            const buf = Buffer.from(await response.arrayBuffer())
            return {
              ok: response.ok,
              content: [...headerLines, `bytes: ${buf.length}`, '', `[二进制内容，${buf.length} 字节，未转文本。要看大小用 probe。]`].join('\n'),
              summary: `${response.status} · ${buf.length}B`,
            }
          }

          const raw = await response.text()
          const bytes = Buffer.byteLength(raw)
          /* 200 却 0 字节：抓取/下载场景里基本等于「源站哑了」，标成失败，让守卫能拦 */
          const empty = response.status === 200 && bytes === 0
          /* 0 字节要明说：这是「源站哑了」的典型信号，不提醒它会在同一域名下反复换路径 */
          const emptyNote = bytes === 0
            ? '（返回 0 字节：通常说明源站已失效、被拦截，或这个路径不对。换源，不要在同一域名下反复换路径重试。）'
            : ''
          return {
            ok: response.ok && !empty,
            content: [...headerLines, `bytes: ${bytes}`, '', emptyNote, clip(raw, 20 * 1024)].filter(Boolean).join('\n'),
            summary: empty ? `${response.status} · 0B（空响应）` : `${response.status} · ${bytes}B`,
          }
        } finally {
          clearTimeout(timer)
          ctx.signal.removeEventListener('abort', abort)
        }
      })
    },
  },

  {
    name: 'clipboard',
    description: '读或写系统剪贴板（纯文本）。用户说「复制到剪贴板」「看看我复制了什么」时用。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'read 或 write' },
        text: { type: 'string', description: 'action=write 时要写入的内容' },
      },
      required: ['action'],
    },
    async run(args) {
      return guard(async () => {
        const action = str(args.action, 'read')
        if (action === 'write') {
          const text = str(args.text)
          if (isWindows) {
            const result = await runPowerShell('Set-Clipboard -Value $env:SAGENT_CLIP', { SAGENT_CLIP: text })
            if (result.code !== 0) return { ok: false, content: `写入剪贴板失败：${result.stderr.slice(0, 300)}` }
          } else {
            const result = await runPosix('sh', ['-c', 'command -v pbcopy >/dev/null && pbcopy || xclip -selection clipboard'])
            void result
          }
          return { ok: true, content: `已写入剪贴板（${text.length} 字符）。`, summary: '剪贴板已写入' }
        }

        /* 控制台默认编码会把中文读成乱码；显式切 UTF-8 */
        const result = isWindows
          ? await runPowerShell('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw')
          : await runPosix('sh', ['-c', 'command -v pbpaste >/dev/null && pbpaste || xclip -selection clipboard -o'])
        if (result.code !== 0) return { ok: false, content: `读取剪贴板失败：${result.stderr.slice(0, 300)}` }
        const text = result.stdout.trim()
        return {
          ok: true,
          content: text ? clip(text, 8000) : '剪贴板是空的（或内容不是文本）。',
          summary: `${text.length} 字符`,
        }
      })
    },
  },

  {
    name: 'screenshot',
    description: '截取整个屏幕，保存成图片并返回可直接显示的 markdown 行。用户说「看看我屏幕」时用。',
    parameters: {
      type: 'object',
      properties: {
        note: { type: 'string', description: '图注，可不填' },
      },
    },
    async run(args) {
      return guard(async () => {
        if (!isWindows) return { ok: false, content: '当前系统还不支持截图（只实现了 Windows）。' }
        const dir = await mkdtemp(join(tmpdir(), 'sagent-shot-'))
        const file = join(dir, 'screen.png')
        try {
          const script = [
            'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
            '$b = [System.Windows.Forms.SystemInformation]::VirtualScreen',
            '$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height',
            '$g = [System.Drawing.Graphics]::FromImage($bmp)',
            '$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)',
            '$bmp.Save($env:SAGENT_SHOT, [System.Drawing.Imaging.ImageFormat]::Png)',
            '$g.Dispose(); $bmp.Dispose()',
          ].join('; ')
          const result = await runPowerShell(script, { SAGENT_SHOT: file }, 20_000)
          if (result.code !== 0) return { ok: false, content: `截图失败：${result.stderr.slice(0, 300)}` }

          const buffer = await readFile(file)
          const saved = await saveImage(buffer)
          const note = str(args.note, '屏幕截图')
          return {
            ok: true,
            content: [
              `已截图并保存：${saved.width}×${saved.height}`,
              '把这行原样放进回复（界面会渲染）：',
              `![${note}](/api/file/${saved.id})`,
            ].join('\n'),
            summary: `${saved.width}×${saved.height}`,
          }
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined)
        }
      })
    },
  },

  {
    name: 'open_target',
    description: '用系统默认方式打开一个文件、文件夹、网址或应用（等同双击）。用户说「打开」「帮我启动」时用。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '文件/文件夹的绝对路径，或网址，或应用名（如 notepad）' },
      },
      required: ['target'],
    },
    async run(args) {
      return guard(async () => {
        const target = str(args.target).trim()
        if (!target) return { ok: false, content: 'target 不能为空' }
        const child = spawn('cmd', ['/c', 'start', '', target], { detached: true, stdio: 'ignore', windowsHide: true })
        child.unref()
        return { ok: true, content: `已交给系统打开：${target}`, summary: '已打开' }
      })
    },
  },

  {
    name: 'notify',
    description: '弹一条系统通知（Windows 右下角气泡）。任务跑完、需要提醒用户时用。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '标题' },
        body: { type: 'string', description: '正文' },
      },
      required: ['title'],
    },
    async run(args) {
      return guard(async () => {
        if (!isWindows) return { ok: false, content: '当前系统还不支持通知（只实现了 Windows）。' }
        const title = str(args.title, 'Sagent').slice(0, 60)
        const body = str(args.body, '').slice(0, 200)
        const script = [
          'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
          '$n = New-Object System.Windows.Forms.NotifyIcon',
          '$n.Icon = [System.Drawing.SystemIcons]::Information',
          '$n.Visible = $true',
          '$n.ShowBalloonTip(6000, $env:SAGENT_TITLE, $env:SAGENT_BODY, [System.Windows.Forms.ToolTipIcon]::Info)',
          'Start-Sleep -Seconds 7',
          '$n.Dispose()',
        ].join('; ')
        const child = spawn('powershell.exe', ['-NoProfile', '-Command', script], {
          windowsHide: true,
          detached: true,
          stdio: 'ignore',
          env: { ...process.env, SAGENT_TITLE: title, SAGENT_BODY: body },
        })
        child.unref()
        return { ok: true, content: `已发送通知：${title}`, summary: '通知已发送' }
      })
    },
  },

  {
    name: 'send_webhook',
    description: '往群机器人或任意 Webhook 发一条消息（企业微信、钉钉、飞书、Slack、Discord、Telegram 或自定义 JSON）。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Webhook 地址' },
        text: { type: 'string', description: '要发的内容（纯文本或 markdown）' },
        format: { type: 'string', description: 'wecom / dingtalk / feishu / slack / telegram / custom，默认 wecom' },
        body: { type: 'string', description: 'format=custom 时的完整 JSON 字符串，优先于 text' },
      },
      required: ['url'],
    },
    async run(args, ctx) {
      return guard(async () => {
        const url = str(args.url).trim()
        if (!/^https?:\/\//i.test(url)) return { ok: false, content: 'Webhook 需要 http/https 地址。' }
        const format = str(args.format, 'wecom')
        const text = str(args.text)
        const custom = str(args.body)

        let payload: unknown
        if (format === 'custom') {
          if (!custom) return { ok: false, content: 'format=custom 时必须给 body（完整 JSON 字符串）。' }
          try { payload = JSON.parse(custom) } catch { return { ok: false, content: 'body 不是合法 JSON。' } }
        } else if (format === 'dingtalk') {
          payload = { msgtype: 'text', text: { content: text } }
        } else if (format === 'feishu') {
          payload = { msg_type: 'text', content: { text } }
        } else if (format === 'slack') {
          payload = { text }
        } else if (format === 'telegram') {
          /* Telegram Bot API 要求 chat_id；放在 body 里由调用方给全 */
          payload = { text, ...(custom ? JSON.parse(custom) : {}) }
        } else {
          payload = { msgtype: 'text', text: { content: text } }
        }

        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: ctx.signal,
        })
        const reply = await response.text()
        if (!response.ok) return { ok: false, content: `发送失败：HTTP ${response.status}\n${reply.slice(0, 500)}` }
        /* 企业微信/钉钉即使在 HTTP 200 时也会用 errcode 报错 */
        if (/"errcode"\s*:\s*[1-9]/.test(reply)) return { ok: false, content: `机器人返回错误：${reply.slice(0, 500)}` }
        return { ok: true, content: `已发送（HTTP ${response.status}）。${reply ? `返回：${reply.slice(0, 200)}` : ''}`, summary: '已发送' }
      })
    },
  },

  {
    name: 'send_email',
    description: '用配置好的 SMTP 账号发邮件。需要先在数据目录的 config.json 里填 smtp（host/port/user/pass/from）。',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '收件人，多个用逗号分隔' },
        subject: { type: 'string', description: '主题' },
        text: { type: 'string', description: '正文（纯文本）' },
        html: { type: 'string', description: '正文（HTML），可选' },
        cc: { type: 'string', description: '抄送，可选' },
      },
      required: ['to', 'subject'],
    },
    async run(args) {
      return guard(async () => {
        const config = await readSmtpConfig()
        if (!config) {
          return {
            ok: false,
            content: '还没有配置 SMTP。在数据目录的 config.json 里加：\n'
              + '{"smtp":{"host":"smtp.example.com","port":465,"secure":true,"user":"me@example.com","pass":"授权码","from":"me@example.com"}}',
          }
        }

        const nodemailer = await import('nodemailer')
        const transporter = nodemailer.createTransport({
          host: config.host,
          port: config.port,
          secure: config.secure,
          auth: config.user ? { user: config.user, pass: config.pass } : undefined,
        })

        const info = await transporter.sendMail({
          from: config.from,
          to: str(args.to),
          cc: str(args.cc) || undefined,
          subject: str(args.subject),
          text: str(args.text) || undefined,
          html: str(args.html) || undefined,
        })
        return { ok: true, content: `已发送：${info.messageId ?? '(无 messageId)'}`, summary: '邮件已发送' }
      })
    },
  },
]

type SmtpConfig = { host: string; port: number; secure: boolean; user?: string; pass?: string; from: string }

async function readSmtpConfig(): Promise<SmtpConfig | null> {
  try {
    const raw = await readFile(join(dataRoot, 'config.json'), 'utf8')
    const parsed = JSON.parse(raw) as { smtp?: Partial<SmtpConfig> }
    const smtp = parsed.smtp
    if (!smtp?.host || !smtp.from) return null
    return {
      host: smtp.host,
      port: Number(smtp.port) || 465,
      secure: smtp.secure !== false,
      user: smtp.user,
      pass: smtp.pass,
      from: smtp.from,
    }
  } catch {
    return null
  }
}

export { systemTools, runPowerShell }
