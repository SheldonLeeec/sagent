import { createHash } from 'node:crypto'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { WorkflowArtifact } from '../shared/protocol.ts'
import { scrub } from './config.ts'

const MAX_FILE = 256 * 1024
const MAX_EXCERPT = 6000

export const versionOf = (content: string | Buffer) => createHash('sha256').update(content).digest('hex')

export function artifactOf(workflowId: string, taskId: string, kind: WorkflowArtifact['kind'], content: string, name: string = kind): WorkflowArtifact {
  const hash = versionOf(content)
  const id = `${taskId}:${kind}:${versionOf(name).slice(0, 12)}:${hash}`
  return { id, taskId, kind, uri: `workflow://${workflowId}/${encodeURIComponent(id)}`, hash, content }
}

export async function observeFile(root: string, path: string, atLine?: number): Promise<{ hash: string; excerpt: string } | null> {
  if (!root || !path) return null
  try {
    const base = await realpath(root)
    const actual = await realpath(resolve(base, path))
    const rel = relative(base, actual)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
    const file = await open(actual, 'r')
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size > MAX_FILE) return null
      const data = Buffer.alloc(info.size)
      const read = await file.read(data, 0, info.size, 0)
      if (read.bytesRead !== info.size || (await file.stat()).mtimeMs !== info.mtimeMs) return null
      const body = data.toString('utf8')
      const start = atLine ? Math.max(0, atLine - 4) : 0
      const excerpt = atLine ? body.split(/\r?\n/).slice(start, start + 8).map((line, offset) => `${start + offset + 1}: ${line}`).join('\n') : body
      return { hash: versionOf(data), excerpt: scrub(excerpt.slice(0, MAX_EXCERPT)) }
    } finally {
      await file.close()
    }
  } catch {
    return null
  }
}

export async function locateWorkflowEvidence(root: string, text: string, paths: string[]) {
  if (!root) return []
  const cited = [...text.matchAll(/(?:^|[\s`(])((?:[\w.-]+[\\/])*[\w.-]+\.[\w-]+)(?::(\d{1,7}))?(?=[\s`),，。]|$)/g)]
    .map((match) => ({ path: match[1], line: match[2] ? Number(match[2]) : undefined, code: match[0].startsWith('`') }))
    .filter((item) => item.code || item.line !== undefined || item.path.includes('/') || item.path.includes('\\'))
  const unique = new Map<string, { path: string; line?: number }>()
  for (const location of [...paths.map((path) => ({ path })), ...cited]) {
    const normalized = location.path.replaceAll('\\', '/')
    if (!unique.has(normalized) || ('line' in location && location.line && !unique.get(normalized)?.line)) unique.set(normalized, location)
  }
  return Promise.all([...unique.values()].slice(0, 5).map(async ({ path, line }) => {
    const snapshot = await observeFile(root, path, line)
    return { path: scrub(path), line, hash: snapshot?.hash, excerpt: snapshot?.excerpt.slice(0, 700) }
  }))
}
