import assert from 'node:assert/strict'
import test from 'node:test'
import { createFixture } from './fixture.js'
import { contextFollowupCorpus, conclusionVisible, scoreContextFollowup } from './context-followup.js'

for (const split of ['preflight', 'confirm']) for (const coldBodies of [false, true]) {
  test(`R-030 ${split} ${coldBodies ? 'archived' : 'hot'} sources require only the intended full-source reads`, async () => {
    const data = contextFollowupCorpus(split)
    assert.equal(data.cases.filter(item => item.category === 'required').length, split === 'preflight' ? 8 : 12)
    assert.equal(data.cases.filter(item => item.category === 'control').length, 4)
    for (const item of data.cases) {
      const family = data.corpus.families.find(row => row.id === item.familyId)
      const fixture = await createFixture({ synthetic: true, datasetId: family.id, families: [family] }, { coldBodies })
      try {
        const scope = { projectId: fixture.maps.projects.get(item.projectId), ...(item.taskId ? { sessionTaskId: item.taskId } : {}) }
        const initial = await fixture.service.operate({ action: 'memory_get', evidenceId: fixture.maps.messages.get(item.anchorId), contextLimit: 6, ...scope })
        const neighbor = initial.surrounding.find(row => row.id === item.conclusionId)
        assert(neighbor)
        assert.equal(conclusionVisible(initial, item.conclusion), item.category === 'control')
        if (item.category === 'required') {
          assert.equal(neighbor.truncated, true)
          assert.equal(neighbor.content.length, 2000)
        }
        const full = await fixture.service.operate({ action: 'memory_get', evidenceId: neighbor.evidenceId, contextLimit: 0, ...scope })
        assert(conclusionVisible(full, item.conclusion))
        assert.deepEqual(full.surrounding, [])
        assert.equal(full.contextPage.hasMore, false)
        assert.equal(fixture.service.database.db.prepare('SELECT COUNT(*) AS n FROM executions').get().n, 0)
      } finally { await fixture.close() }
    }
  })
}

test('R-030 scoring accepts the supporting source alone and separates failed inference from missed source reads', () => {
  const item = contextFollowupCorpus().cases[0], evidenceId = 'evidence-test'
  for (const id of [evidenceId, item.conclusionId]) {
    const score = scoreContextFollowup({ item, evidenceId, answer: { decision: item.expectedDecision, evidenceIds: [id] }, conclusionWasVisible: true })
    assert.equal(score.supportedPass, 1)
    assert.equal(score.missedFullSource, 0)
  }
  assert.equal(scoreContextFollowup({ item, evidenceId, answer: { decision: item.expectedDecision, evidenceIds: [evidenceId] }, conclusionWasVisible: false }).supportedPass, 0)
  assert.equal(scoreContextFollowup({ item, evidenceId, conclusionWasVisible: false, inferenceFailed: true }).missedFullSource, 0)
  assert.equal(scoreContextFollowup({ item, evidenceId, conclusionWasVisible: false, answer: { decision: 'unclear', evidenceIds: [] } }).missedFullSource, 1)
})
