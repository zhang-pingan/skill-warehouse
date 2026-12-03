import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { executeRead } from '../../lib/query-engine.js'
import { createFixture, defaultSource } from './fixture.js'
import { messagePreviewCorpus, previewObservation } from './message-preview-run.js'

async function fixture(t, coldBodies = false) {
  const data = messagePreviewCorpus()
  data.corpus.families = data.corpus.families.slice(0, 1)
  data.cases = data.cases.filter(row => row.familyId === data.corpus.families[0].id)
  const f = await createFixture(data.corpus, { coldBodies })
  Object.assign(f, { data, source: defaultSource })
  t.after(() => f.close())
  return f
}

for (const coldBodies of [false, true]) test(`task previews rank complete words, caller priorities and late phrases from ${coldBodies ? 'archived' : 'hot'} sources`, async t => {
  const f = await fixture(t, coldBodies)
  for (const item of f.data.cases) for (const lane of ['history', 'memory', 'discover']) {
    const value = await previewObservation(f, item, lane)
    assert.equal(value.ids[0], item.target, item.kind + ' ' + lane)
    assert(value.shown <= 5)
    assert.equal(new Set(value.ids).size, value.ids.length)
    assert(value.matches.every(row => row.snippet.length <= 240))
  }
})

test('caller priorities affect even three-message previews and remain optional and bounded by complete coverage', async t => {
  const f = await fixture(t), item = f.data.cases.find(row => row.kind === 'small')
  const args = { action: 'search_history', query: item.query, projectId: f.maps.projects.get(item.projectId) }
  const plain = await f.service.operate(args)
  assert.deepEqual(await f.service.operate({ ...args, queryWeights: [] }), plain)
  const weighted = await f.service.operate({ ...args, queryWeights: item.queryWeights })
  assert.equal(weighted.results[0].matches[0].evidenceId, f.maps.messages.get(item.target))
  assert.equal(weighted.results[0].matchCount, plain.results[0].matchCount)
  const recent = await f.service.operate({ ...args, sort: 'recent' })
  const recentWeighted = await f.service.operate({ ...args, queryWeights: item.queryWeights, sort: 'recent' })
  assert.deepEqual(recentWeighted.results, recent.results)
  assert.equal(recentWeighted.retrieval.weighting.applied, false)
})

test('route and execute send the ranked late phrase to association and retain execution protection', async t => {
  const f = await fixture(t), item = f.data.cases.find(row => row.kind === 'late-phrase'), inputs = []
  f.service.config = { ...f.service.config, semanticRoutingEnabled: true }
  f.service.context = { sessionController: {} }
  f.service.analysisRuns.run = async ({ input }) => {
    inputs.push(input)
    return { sessionId: 'preview-association', value: { candidates: input.candidates.map(row => ({ candidateId: row.candidateId, compatible: true, confidence: .84, reason: 'Read source first' })) } }
  }
  for (const action of ['route', 'execute']) {
    const result = await f.service.operate({ action, query: item.query, queryWeights: item.queryWeights, objective: 'Continue the documented settings', intent: 'continue', projectId: f.maps.projects.get(item.projectId) })
    assert.equal(result.code, 'EXECUTION_TARGET_NOT_FOUND')
  }
  assert.equal(inputs.length, 2)
  for (const input of inputs) {
    assert.equal(input.candidates[0].matchedEvidence[0].evidenceId, f.maps.messages.get(item.target))
    assert(input.candidates[0].matchedEvidence[0].snippet.startsWith(item.query))
  }
  assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM executions').get().n, 0)
})

test('hidden evidence cannot become a high-priority preview or remain claimed in coverage', async t => {
  const f = await fixture(t), item = f.data.cases.find(row => row.kind === 'weight')
  f.service.database.db.prepare("UPDATE evidence SET redaction_state='hidden' WHERE evidence_id=?").run(f.maps.messages.get(item.target))
  for (const lane of ['history', 'memory', 'discover']) {
    const value = await previewObservation(f, item, lane)
    assert(!value.ids.includes(item.target))
    assert.equal(value.matchCount, 7)
  }
})

test('query thread returns the same weighted preview and source coverage as synchronous reads', async t => {
  const f = await fixture(t), item = f.data.cases.find(row => row.kind === 'late-phrase')
  const args = { query: item.query, queryWeights: item.queryWeights, objective: 'Continue settings', projectId: f.maps.projects.get(item.projectId), rawSearch: true }
  for (const kind of ['history', 'search', 'discover']) {
    const request = { kind, args, now: Date.parse('2026-11-18T00:00:00.000Z'), settings: f.service.config, historyRead: true, extractionRunning: false }
    assert.deepEqual(await f.service.readQuery(kind, args), structuredClone(executeRead(f.service.database.db, request)))
  }
})

test('ranked preview and recorded association excerpts match the owner-local keyless snapshot', async t => {
  const f = await fixture(t), actual = []
  for (const item of f.data.cases.filter(row => ['strong', 'small', 'late-phrase'].includes(row.kind))) for (const lane of ['history', 'memory', 'discover']) {
    const value = await previewObservation(f, item, lane)
    actual.push({ kind: item.kind, lane, ids: value.ids, matches: value.matches,
      associationEvidence: value.view?.matchedEvidence ?? null })
  }
  assert.deepEqual(actual, JSON.parse(readFileSync(new URL('./expected/message-previews.json', import.meta.url), 'utf8')))
})

test('same-score message IDs retain SQLite binary order for BMP, astral and prefix cases', async t => {
  const ids = ['😀-entry', '\uE000-entry', '中文-entry', 'z-entry', 'a-entry', 'a-entry-extra', 'é-entry']
  const messages = ids.map(id => ({ id, text: 'alpha: a recorded rule.', role: 'user', createdAt: '2026-10-01T00:00:00Z' }))
  const corpus = { synthetic: true, datasetId: 'preview-binary-ids', families: [{ id: 'binary', memories: [],
    sessions: [{ id: 'binary-session', title: 'Records', sourceSystem: 'dsh', messages }],
    sessionTasks: [{ id: 'binary-task', sessionId: 'binary-session', title: 'Records', objective: 'Maintain records', summary: '', status: 'open', sourceMessageIds: ids }] }] }
  const f = await createFixture(corpus); t.after(() => f.close())
  const expected = f.service.database.db.prepare('SELECT message_id FROM history_messages ORDER BY message_id COLLATE BINARY LIMIT 5').all().map(row => row.message_id)
  const result = await f.service.operate({ action: 'search_history', query: 'alpha optional' })
  assert.deepEqual(result.results[0].matches.map(row => f.maps.evidence.get(row.evidenceId)), expected)
  const discovery = await f.service.readQuery('discover', { query: 'alpha optional', objective: 'Continue records' })
  assert.equal(f.maps.evidence.get(discovery.candidates[0].matchedEvidence[0].evidenceId), expected[0])
})
