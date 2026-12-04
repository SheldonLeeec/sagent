import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultRoles, restoreRoles, validateRoleCatalog } from './model.ts'
import { validateWorkflowTemplate, workflowTemplates } from './workflow.ts'

test('built-in role catalog contains thirty uniquely categorized usable roles', () => {
  assert.equal(defaultRoles.length, 30)
  assert.deepEqual(validateRoleCatalog(defaultRoles), [])
  assert.ok(new Set(defaultRoles.map((role) => role.category)).size >= 7)
})

test('restoring a legacy role list keeps identities and fills the catalog compatibly', () => {
  const legacy = [{ id: 'host', name: '会议主持', personality: '中立', abilities: '组织', provider: 'deepseek', model: '' }]
  const roles = restoreRoles(legacy)
  const host = roles.find((role) => role.id === 'host')
  assert.equal(host?.name, '会议主持')
  assert.equal(host?.category, '项目与规划')
  assert.equal(host?.description, '中立；组织')
  assert.equal(roles.length, 30)
})

test('every workflow preset has a valid graph, role references, and readable flow preview', () => {
  assert.ok(workflowTemplates.length >= 7)
  for (const template of workflowTemplates) {
    assert.deepEqual(validateWorkflowTemplate(template, defaultRoles), [], template.id)
    assert.ok(template.description.length > 20)
    assert.ok(template.messages.length >= 3)
  }
})
