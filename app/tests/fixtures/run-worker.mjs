import { defaultProvider, defaultRoles } from '../../src/model.ts'
import { createRunService } from '../../server/runs.ts'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

const [mode, directory, id] = process.argv.slice(2)
const [host, participant] = defaultRoles
const service = createRunService(directory, async ({ messages }, tools) => {
  const system = messages[0].content
  if (tools) {
    appendFileSync(join(directory, 'release-note.md'), '# Release note\n')
    if (mode === 'crash-tool') process.exit(73)
  }
  if (mode === 'crash-model' && system.includes('回应本轮议程')) process.exit(73)
  if (system.includes('细化用户问题')) appendFileSync(join(directory, 'agendas'), 'x')
  if (system.includes('字段 summary')) return { text: '{"summary":"小结","resolved":true,"nextAgenda":""}' }
  return { text: '已记录' }
})
if (mode.startsWith('crash')) {
  const flow = mode === 'crash-tool'
  service.start(id, {
    mode: flow ? 'flow' : 'meeting', topic: '测试', host, participants: [participant],
    roles: defaultRoles, providers: [defaultProvider], rounds: 1, directory, skills: [], fullAccess: true,
    graph: { nodes: flow ? [{ id: 'work', position: { x: 0, y: 0 },
      data: { label: '执行', role: host.id, kind: 'work', phase: 'each', instruction: '', tools: true } }] : [], edges: [] },
  })
} else {
  service.recover()
}
for (let index = 0; index < 200; index++) {
  const snapshot = service.snapshot(id)
  if (snapshot.status !== 'running') {
    console.log(JSON.stringify(snapshot))
    process.exit(0)
  }
  await new Promise((done) => setTimeout(done, 25))
}
throw new Error('Run timeout')


