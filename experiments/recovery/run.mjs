import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Annotation, StateGraph, START, END, Command, interrupt } from '@langchain/langgraph'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
const [mode, directory] = process.argv.slice(2)
const expected = 'approved release notes\n'
if (!mode) {
  const run = mkdtempSync(join(tmpdir(),'sagent-recovery-'))
  for (const [step, code] of [['crash',77],['pause',0],['resume',0],['read',0]]) {
    const child = spawnSync(process.execPath,[fileURLToPath(import.meta.url),step,run],{stdio:'inherit'})
    assert.equal(child.status,code,step)
  }
  assert.equal(readFileSync(join(run,'artifact.md'),'utf8'),expected)
  assert.equal(readFileSync(join(run,'write-count'),'utf8'),'1')
  console.log('Passed: real process exit after file write, restart, parallel checks, join, approval after restart, one physical write')
} else {
  const file = join(directory,'artifact.md')
  const state = Annotation.Root({
    checks: Annotation({reducer:(left,right)=>left.concat(right),default:()=>[]}),
    done: Annotation(),
  })
  const graph = new StateGraph(state)
    .addNode('write',()=>{
      if (existsSync(file)) assert.equal(readFileSync(file,'utf8'),expected)
      else {
        writeFileSync(file,expected,{ flag:'wx' })
        appendFileSync(join(directory,'write-count'),'1')
      }
      if (mode==='crash') process.exit(77)
      return {}
    })
    .addNode('content',()=>({checks:[readFileSync(file,'utf8')===expected && 'content']}))
    .addNode('size',()=>({checks:[readFileSync(file).length===expected.length && 'size']}))
    .addNode('approval',({checks})=>{
      assert.deepEqual([...checks].sort(),['content','size'])
      const approved = interrupt({kind:'human-approval',checks})
      return {done:approved===true}
    })
    .addEdge(START,'write').addEdge('write','content').addEdge('write','size')
    .addEdge(['content','size'],'approval').addEdge('approval',END)
    .compile({checkpointer:SqliteSaver.fromConnString(join(directory,'runs.sqlite'))})
  const config = { configurable:{thread_id:'release-notes'},durability:'sync' }
  if (mode==='crash') await graph.invoke({},config)
  if (mode==='pause') {
    const result = await graph.invoke(null,config)
    assert.equal(result.__interrupt__[0].value.kind,'human-approval')
  }
  if (mode==='resume') {
    const snapshot = await graph.getState(config)
    assert.deepEqual(snapshot.next,['approval'])
    const result = await graph.invoke(new Command({resume:true}),config)
    assert.equal(result.done,true)
  }
  if (mode==='read') assert.equal((await graph.getState(config)).values.done,true)
}

