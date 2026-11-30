import assert from 'node:assert/strict'
import test from 'node:test'
import { modelPolicyEfforts, validateModelPolicyEfforts } from '../lib/model-policy-efforts.js'

test('shared policies offer exact effort IDs both models support, including across Codex pages', async () => {
  const lookups = []
  const dependencies = {
    llm: { async resolveModelInfo(provider, model) {
      lookups.push([provider, model])
      return { reasoning: { efforts: ['off', 'high', 'max'].map(id => ({ id })) } }
    } },
    adapter: { initialized: true, async request(method, params) {
      lookups.push([method, params])
      if (!params.cursor) return { data: [], nextCursor: 'second' }
      return { data: [{ model: 'shared', supportedReasoningEfforts: ['none', 'high'].map(reasoningEffort => ({ reasoningEffort })) }] }
    } },
  }
  const before = {
    modelPolicies: { analysis: { provider: 'fixture', model: 'shared', effort: 'off' } },
    workerModelPolicies: {},
    memoryExtractionModelPolicy: 'analysis',
  }
  const after = { ...before, workerModelPolicies: { codex: 'analysis' } }
  assert.deepEqual(await modelPolicyEfforts(dependencies, { provider: 'fixture', model: 'shared', codex: true }), ['high'])
  assert.deepEqual(lookups, [
    ['fixture', 'shared'],
    ['model/list', { includeHidden: true }],
    ['model/list', { includeHidden: true, cursor: 'second' }],
  ])
  await assert.rejects(validateModelPolicyEfforts(dependencies, before, after), { code: 'POLICY_MODEL_EFFORT_UNAVAILABLE' })
  await validateModelPolicyEfforts(dependencies, before, { ...after, modelPolicies: { analysis: { ...before.modelPolicies.analysis, effort: 'high' } } })
  await validateModelPolicyEfforts({}, after, { ...after, modelPolicies: { analysis: { provider: 'fixture', model: 'shared' } } })
})
