import { mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, relative, isAbsolute } from 'node:path'
import { dataRoot } from '../config.ts'
import type { MeetingLine, MeetingKind } from '../../shared/protocol.ts'

/**
 * 会议纪要与落盘。
 *
 * 以前「导出纪要」是浏览器 Blob 下载，文件进 Downloads，工作区和对话都看不见 ——
 * 用户得手动把内容贴回来。这里改成服务端直接写文件：
 * - 完全访问：写到 `<工作区>/docs/会议纪要-<日期>-<时分>.md`，对话里的 read_file 能直接读；
 * - 只读：写到内部目录 `.data/meetings/minutes/<id>.md`，至少不丢，界面仍能显示路径。
 *
 * 落盘失败不阻断会议收尾：纪要写不出去是小事，把已经跑完的讨论丢了才是大事。
 */

const KIND_LABEL: Record<MeetingKind, string> = {
  review: '评审',
  debate: '辩论',
  decision: '抉择',
  brainstorm: '发散',
  planning: '规划',
}

export type MinutesInput = {
  meetingId: string
  topic: string
  kind: MeetingKind | null
  round: number
  seats: { id: string; name: string }[]
  lines: MeetingLine[]
  result: string
  workspaceDir: string
  fullAccess?: boolean
  endedAt?: number
}

/** 纪要正文：和界面里「导出纪要」的格式保持一致，肉眼和机器都好读 */
export function renderMinutes(input: MinutesInput): string {
  const at = new Date(input.endedAt ?? Date.now())
  const pad = (value: number) => String(value).padStart(2, '0')
  const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`

  const lines = input.lines
    .filter((line) => line.kind !== 'ask' && line.kind !== 'result' && line.roleId !== 'host')
    .map((line) => `- ${line.name}（第 ${line.round} 轮）：${line.text}`)

  return [
    '# 会议纪要',
    '',
    `- 议题：${input.topic || '（未记录）'}`,
    `- 类型：${input.kind ? KIND_LABEL[input.kind] : '未判定'}`,
    `- 与席：${input.seats.length} 位（含主持人）`,
    `- 轮次：${input.round}`,
    `- 时间：${date} ${time}`,
    '',
    '## 记录',
    '',
    ...(lines.length ? lines : ['（没有发言记录）']),
    '',
    '## 结论',
    '',
    input.result,
    '',
  ].join('\n')
}

/**
 * 议题只用来做文件名后缀：取第一个冒号之前的部分（「要不要拆包：因为…」只要前半），
 * 去掉路径非法字符，截短到 16 字。
 */
function safeTopic(topic: string): string {
  return (topic.split(/[：:]/)[0] ?? topic)
    .replace(/[\\/:*?"<>|\r\n]/g, ' ')
    .replace(/\s+/g, '')
    .slice(0, 16)
}

function stampOf(at: number): { date: string; time: string } {
  const date = new Date(at)
  const pad = (value: number) => String(value).padStart(2, '0')
  return {
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}${pad(date.getMinutes())}`,
  }
}

/**
 * 写纪要，返回**对话侧能用的路径**。
 *
 * 工作区内的文件返回相对路径（`docs/会议纪要-….md`），因为对话的 read_file
 * 走的是工作区路径监狱；内部目录返回绝对路径，至少能显示给人看。
 */
export async function writeMinutes(input: MinutesInput): Promise<string | undefined> {
  const body = renderMinutes(input)
  const at = input.endedAt ?? Date.now()
  const { date, time } = stampOf(at)
  const suffix = safeTopic(input.topic)

  if (input.fullAccess && input.workspaceDir) {
    const dir = join(input.workspaceDir, 'docs')
    const base = `会议纪要-${date}-${time}${suffix ? `-${suffix}` : ''}`
    let name = `${base}.md`
    /* 同一分钟开两场会：加序号，不覆盖上一份 */
    let index = 2
    while (existsSync(join(dir, name))) {
      name = `${base}-${index}.md`
      index += 1
    }
    await mkdir(dir, { recursive: true })
    const full = join(dir, name)
    await writeFile(full, body, 'utf8')
    return relative(input.workspaceDir, full).split('\\').join('/')
  }

  const dir = join(dataRoot, 'meetings', 'minutes')
  await mkdir(dir, { recursive: true })
  const full = join(dir, `${input.meetingId.replace(/[^\w.-]/g, '_')}.md`)
  await writeFile(full, body, 'utf8')
  return isAbsolute(full) ? full : undefined
}
