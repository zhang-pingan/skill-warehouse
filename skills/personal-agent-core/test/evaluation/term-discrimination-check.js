import assert from 'node:assert/strict'
import test from 'node:test'
import { createFixture } from './fixture.js'
import { termDiscriminationCorpus } from './term-discrimination-run.js'
const source = process.env.PERSONAL_AGENT_EVALUATION_SOURCE
assert(source, 'Set PERSONAL_AGENT_EVALUATION_SOURCE to the checkout with the R-023 candidate patch applied')

async function fixture(t) {
  const data = termDiscriminationCorpus()
  data.corpus.families = data.corpus.families.slice(0, 1)
  const f = await createFixture(data.corpus, { source })
  t.after(() => f.close())
  return { ...f, cases: data.cases.filter(row => row.familyId === data.corpus.families[0].id) }
}

test('task frequencies cover the filtered population before actual history and candidate pagination', async t => {
  const f = await fixture(t)
  const item = f.cases.find(row => row.kind === 'rare')
  const args = { query: item.query, projectId: f.maps.projects.get(item.projectId), limit: 1 }
  const page = await f.service.operate({ action: 'search_history', ...args })
  assert.equal(page.results[0].id, item.target)
  assert.equal(page.total, 25)
  const stats = page.retrieval.termRarity
  assert.equal(stats.population, 25)
  assert.deepEqual(stats.terms.map(row => [row.term, row.tasks]), [['蓝杉', 1], ['时间', 24], ['上线', 0]])
  assert(stats.terms[0].weight > stats.terms[1].weight)
  assert.equal(page.results[0].relevance.idf, stats.terms[0].weight)
  const all = await f.service.operate({ action: 'search_history', ...args, limit: 100 })
  assert.deepEqual(all.retrieval.termRarity, stats)
  const second = await f.service.operate({ action: 'search_history', ...args, offset: 1 })
  assert.equal(second.results[0].id, all.results[1].id)
  assert.deepEqual(second.retrieval.termRarity, stats)
  const memory = await f.service.operate({ action: 'memory_search', ...args })
  assert.equal(memory.sessionTasks[0].id, item.target)
  const discovered = await f.service.readQuery('discover', { ...args, objective: 'Continue operations' })
  assert.equal(discovered.candidates[0].sessionTaskId, item.target)
  assert.equal(discovered.candidates[0].relevance.idf, page.results[0].relevance.idf)
  const recent = await f.service.operate({ action: 'search_history', ...args, sort: 'recent' })
  assert.notEqual(recent.results[0].id, item.target)
  assert.equal(recent.retrieval.termRarity, undefined)
  assert.equal(recent.results[0].relevance.idf, undefined)
  const scoped = await f.service.operate({ action: 'search_history', ...args, sessionId: item.target })
  assert.equal(scoped.retrieval.termRarity.population, 1)
  assert.deepEqual(scoped.retrieval.termRarity.terms.map(row => row.tasks), [1, 0, 0])
  const ranged = await f.service.operate({ action: 'search_history', ...args, from: '2026-09-01T00:00:00Z' })
  assert.equal(ranged.retrieval.termRarity.population, 24)
  assert.deepEqual(ranged.retrieval.termRarity.terms.map(row => row.tasks), [0, 24, 0])
})

test('repeated owned messages count once per task and metadata-only requests exclude raw frequencies', async t => {
  const f = await fixture(t)
  const item = f.cases.find(row => row.kind === 'distributed')
  const args = { query: item.query, projectId: f.maps.projects.get(item.projectId), rawSearch: true }
  const page = f.service.ledger.history.list(args)
  assert.equal(page.records[0].id, item.target)
  assert.equal(page.records[0].matchCount, 3)
  assert.deepEqual(page.historyRetrieval.termRarity.terms.map(row => row.tasks), [1, 24, 0])
  const metadata = f.service.ledger.history.list({ ...args, rawSearch: false })
  assert.equal(metadata.records.some(row => row.id === item.target), false)
  assert.deepEqual(metadata.historyRetrieval.termRarity.terms.map(row => row.tasks), [0, 24, 0])
})

test('complete coverage, exact expressions and supplemental names retain priority over rarity', async t => {
  const f = await fixture(t)
  for (const item of f.cases.filter(row => ['coverage','expression','same-terms','rare-noise'].includes(row.kind))) {
    const response = await f.service.operate({ action: 'search_history', query: item.query, projectId: f.maps.projects.get(item.projectId), limit: 1 })
    assert.equal(response.results[0].id, item.target, item.kind)
  }
  const item = f.cases.find(row => row.kind === 'rare')
  const noise = `${item.familyId}-rare-noise-0`
  f.service.database.db.prepare('UPDATE session_tasks SET title=? WHERE session_task_id=?').run('Named procedure', noise)
  const named = f.service.ledger.history.list({ query: item.query, projectId: f.maps.projects.get(item.projectId), rawSearch: true, _executionNames: ['Named procedure'] })
  assert.equal(named.records[0].id, noise)
  assert.equal(named.records[0].relevance.supplemental, 1)
  assert.deepEqual(named.historyRetrieval.termRarity.terms.map(row => row.term), ['蓝杉', '时间', '上线'])
})

test('frequencies respect task ownership, redaction and distinct tasks inside one conversation', async t => {
  const messages = ['quartz', 'status', 'quartz', 'quartz'].map((text, i) => ({ id: 'm'+i, text, role: 'user', createdAt: '2026-10-01T00:00:00Z' }))
  const data = { datasetId: 'idf-ownership', synthetic: true, families: [{ id: 'shared', sessions: [{ id: 's', title: 'Journal', sourceSystem: 'dsh', messages }],
    sessionTasks: [
      { id: 'rare', sessionId: 's', title: 'A', objective: 'A', summary: '', status: 'open', sourceMessageIds: ['m0'] },
      { id: 'common', sessionId: 's', title: 'B', objective: 'B', summary: '', status: 'open', sourceMessageIds: ['m1'] },
      { id: 'hidden', sessionId: 's', title: 'C', objective: 'C', summary: '', status: 'open', sourceMessageIds: ['m2'] },
    ], memories: [] }] }
  const f = await createFixture(data, { source })
  t.after(() => f.close())
  f.service.database.db.prepare("UPDATE evidence SET redaction_state='hidden' WHERE evidence_id=?").run(f.maps.messages.get('m2'))
  const page = await f.service.operate({ action: 'search_history', query: 'quartz status' })
  assert.equal(page.total, 2)
  assert.equal(page.retrieval.termRarity.population, 3)
  assert.deepEqual(page.retrieval.termRarity.terms.map(row => row.tasks), [1, 1])
})

test('route and execute deliver the same lexical page to association without conflating confidence', async t => {
  const f = await fixture(t)
  const item = f.cases.find(row => row.kind === 'rare')
  f.service.config = { ...f.service.config, semanticRoutingEnabled: true }
  f.service.context = { sessionController: {} }
  const inputs = []
  f.service.analysisRuns.run = async ({ input }) => {
    inputs.push(input)
    return { sessionId: 'test-association', value: { candidates: input.candidates.map(row => ({ candidateId: row.candidateId, compatible: true, confidence: 0.99, reason: 'Matches requested work' })) } }
  }
  for (const action of ['route','execute']) {
    const response = await f.service.operate({ action, query: item.query, objective: 'Continue operations', projectId: f.maps.projects.get(item.projectId), intent: 'continue', limit: 1 })
    assert.equal(response.code, 'EXECUTION_DISCOVERY_INCOMPLETE')
    assert.equal(response.discovery.candidates[0].sessionTaskId, item.target)
    assert.equal(response.discovery.candidates[0].associationConfidence, 0.99)
    assert(response.discovery.candidates[0].relevance.idf > 1)
  }
  assert.equal(inputs.length, 2)
  assert(inputs.every(input => input.candidates[0].relevance.rank === 1 && input.candidates[0].relevance.idf > 1))
  assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM executions').get().n, 0)
})
