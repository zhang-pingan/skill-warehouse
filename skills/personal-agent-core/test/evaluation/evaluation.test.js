import assert from 'node:assert/strict'
import test from 'node:test'
import { createFixture, loadJson } from './fixture.js'
import { validateDataset, observedIds } from './run.js'
import { recall, familyInterval, scoreAnswer } from './score.js'

test('evaluation corpus keeps exact evidence and source families in one split', () => {
  const corpus = loadJson('corpus.json'), cases = loadJson('cases.json')
  assert.equal(validateDataset(corpus, cases).cases, 300)
  const invalid = structuredClone(cases)
  invalid.cases[0].split = 'holdout'
  assert.throws(() => validateDataset(corpus, invalid), /split mismatch/)
  const forged = structuredClone(corpus)
  forged.families[0].memories[0].evidence[0].quote = 'This quotation is deliberately absent from the synthetic source.'
  assert.throws(() => validateDataset(forged, cases), /Invalid exact quote/)
})

test('scoring distinguishes no gold evidence, missing retrieval and invalid model output', () => {
  assert.equal(recall(['a', 'a'], ['a', 'b']), 0.5)
  assert.equal(recall([], ['a']), 0)
  assert.equal(recall(['a'], []), null)
  const records = [{ familyId: 'a', value: 1 }, { familyId: 'a', value: 1 }, { familyId: 'b', value: 0 }]
  assert.equal(familyInterval(records, 'value').value, 0.5)
  assert.deepEqual(familyInterval(records, 'value'), familyInterval(records, 'value'))
  const item = { expected: { answerTerms: ['UTF-8'], abstain: false, evidenceMessageIds: ['e'], route: { decision: 'continue-existing', targetSessionTaskId: 't' } } }
  assert.equal(scoreAnswer(item, {}).parsed, false)
  assert.equal(scoreAnswer(item, { answer: 'UTF-8', abstain: false, evidenceMessageIds: [], route: { decision: 'new-task' } }).lexicalAnswerPass, false)
})

test('fixture preserves production candidate, expiry and archived-source retrieval semantics', async () => {
  const corpus = { datasetId: 'fixture-calibration', synthetic: true, families: [{ id: 'calibration', sessions: [{ id: 'native', sourceSystem: 'codex', title: 'Synthetic test',
    messages: [{ id: 'message', role: 'user', createdAt: '2026-01-01T00:00:00Z', text: 'Calibration uses SQLite. Pending requires review. Expired ended in February.' }] }],
  sessionTasks: [{ id: 'task', sessionId: 'native', title: 'Calibration', objective: 'Calibration storage', summary: 'Storage decisions', status: 'open', sourceMessageIds: ['message'] }],
  memories: [
    { id: 'current', text: 'Calibration uses SQLite.', status: 'user-stated', sessionTaskId: 'task', evidence: [{ messageId: 'message', quote: 'Calibration uses SQLite.' }] },
    { id: 'pending', text: 'Pending requires review.', status: 'candidate', sessionTaskId: 'task', evidence: [{ messageId: 'message', quote: 'Pending requires review.' }] },
    { id: 'expired', text: 'Expired ended in February.', status: 'user-stated', validUntil: '2026-02-01T00:00:00Z', sessionTaskId: 'task', evidence: [{ messageId: 'message', quote: 'Expired ended in February.' }] },
  ] }] }
  for (const coldBodies of [false, true]) {
    const fixture = await createFixture(corpus, { coldBodies })
    try {
      const value = await fixture.service.operate({ action: 'memory_search', query: 'SQLite' })
      const observed = observedIds('memory', value, fixture)
      assert.deepEqual(observed, { taskIds: ['task'], evidenceIds: ['message'], memoryIds: ['current'] })
      assert.equal(value.sessionTasks[0].sourceSystem, 'codex')
      assert.equal((await fixture.service.operate({ action: 'memory_search', query: 'Pending', includeHistory: false })).memories.length, 0)
      const db = fixture.service.database.db
      const candidate = db.prepare("SELECT memory_id AS id FROM memory_records WHERE memory_state='candidate'").get()
      const entity = fixture.service.memory.ensureEntity({ name: 'Pending', type: 'project',
        evidenceId: fixture.maps.messages.get('message'), quote: 'Pending' })
      const search = () => fixture.service.operate({ action: 'memory_search', query: 'Pending', includeHistory: false })
      assert.deepEqual((await search()).entities, [])
      const shortlist = await fixture.service.manageMemory({ action: 'list', type: 'candidates' })
      assert.deepEqual(shortlist.records.map(row => row.id).sort(), [candidate.id, entity.id].sort())
      fixture.service.updateRuntimeSettings({ memorySearchIncludeCandidates: true, memoryExtractionEnabled: false })
      const withCandidates = await search()
      assert.equal(withCandidates.memories[0].state, 'candidate')
      assert.equal(withCandidates.entities[0].state, 'candidate')
      assert.match(withCandidates.retrieval.guidance, /prefer applicable user-stated or confirmed/)
      await fixture.service.manageMemory({ action: 'confirm', memoryId: candidate.id })
      const inactive = await fixture.service.manageMemory({ action: 'retract', memoryId: candidate.id })
      assert.equal(inactive.state, 'retracted')
      assert.deepEqual((await search()).memories, [])
      assert.deepEqual((await fixture.service.manageMemory({ action: 'list', type: 'candidates' })).records.map(row => row.id), [entity.id])
      const restored = await fixture.service.manageMemory({ action: 'restore', memoryId: candidate.id })
      assert.equal(restored.state, 'candidate')
      assert.deepEqual(restored.sources, inactive.sources)
      assert.equal((await search()).memories[0].id, candidate.id)
      fixture.service.updateRuntimeSettings({ memorySearchIncludeCandidates: false })
      assert.deepEqual((await search()).memories, [])
      assert.deepEqual((await search()).entities, [])
      assert.equal((await fixture.service.operate({ action: 'memory_search', query: 'Expired', includeHistory: false })).memories.length, 0)
      assert.match((await fixture.service.operate({ action: 'memory_get', evidenceId: fixture.maps.messages.get('message') })).content, /SQLite/)
    } finally { await fixture.close() }
  }
})
