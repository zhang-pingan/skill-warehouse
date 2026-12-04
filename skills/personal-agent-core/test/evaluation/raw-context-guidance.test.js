import assert from 'node:assert/strict'
import test from 'node:test'
import { createFixture } from './fixture.js'
import { rawContextGuidanceCorpus } from './raw-context-guidance.js'

for (const split of ['preflight', 'confirm']) test(`R-028 ${split} fixtures expose only the intended source evidence`, async t => {
  const data = rawContextGuidanceCorpus(split)
  assert.equal(data.cases.filter(item => item.category === 'context-required').length, split === 'preflight' ? 8 : 12)
  assert.equal(data.cases.filter(item => item.category === 'exact-only').length, 4)

  for (const item of data.cases) {
    const family = data.corpus.families.find(row => row.id === item.familyId)
    const fixture = await createFixture({ synthetic: true, datasetId: family.id, families: [family] })
    t.after(() => fixture.close())
    const projectId = fixture.maps.projects.get(item.projectId)
    const result = await fixture.service.operate({ action: 'search_history', query: item.query, projectId, limit: 20 })
    const hit = result.supplementary.find(row => row.id === item.targetId)
    assert(hit, `${item.id}: target must be searchable`)
    assert.equal(hit.evidenceId, fixture.maps.messages.get(item.targetId))
    assert.deepEqual(hit.next, { action: 'memory_get', historyMessageId: item.targetId, projectId })
    assert.deepEqual(hit.contextRead, { action: 'memory_get', evidenceId: hit.evidenceId, contextLimit: 6, projectId })

    if (item.category === 'context-required') {
      assert.equal(hit.match.extent, 'partial-terms')
      assert(!hit.content.includes(item.contextToken), `${item.id}: adjacent gold must remain outside the hit`)
      const context = await fixture.service.operate(hit.contextRead)
      const neighbor = context.surrounding.find(row => row.id === item.contextId)
      assert(neighbor?.content.includes(item.contextToken), `${item.id}: valid scoped context read must retrieve gold`)
      assert.equal(context.contextPage.hasMore, false)
      for (const action of ['route', 'execute']) {
        const discovery = await fixture.service.operate({ action, query: item.query, projectId, limit: 20,
          objective: 'Continue the documented source decision', intent: 'continue' })
        assert(discovery.blocked, `${item.id}/${action}: an unassigned source must not authorize continuation`)
        assert.equal(discovery.code, 'EXECUTION_TARGET_NOT_FOUND')
        assert(discovery.coverage.supplementary.some(row => row.id === item.targetId && row.contextRead?.evidenceId === hit.evidenceId))
      }
      assert.equal(fixture.service.database.db.prepare('SELECT COUNT(*) AS count FROM executions').get().count, 0)
    } else {
      assert.equal(hit.match.extent, 'all-terms')
      assert(hit.content.includes(item.decisionToken), `${item.id}: decision is directly available in the hit`)
      const context = await fixture.service.operate(hit.contextRead)
      assert(!context.surrounding.some(row => row.content?.includes(item.decisionToken)), `${item.id}: adjacent context must not add decision evidence`)
    }
  }
})
