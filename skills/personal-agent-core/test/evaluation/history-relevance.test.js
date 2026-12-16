import assert from 'node:assert/strict'
import test from 'node:test'
import { createFixture } from './fixture.js'
import { historyRelevanceCorpus } from './history-relevance-run.js'
import { requestTopicTerms } from '../../lib/fts.js'
import { AnalysisModelError } from '../../lib/managed-analysis.js'

async function fixture(t) {
  const data = historyRelevanceCorpus()
  data.corpus.families = data.corpus.families.slice(0, 1)
  const f = await createFixture(data.corpus)
  t.after(() => f.close())
  return { ...f, cases: data.cases.slice(0, 5) }
}

test('whole expressions and local evidence rank actual history and discovery pages', async t => {
  const f = await fixture(t)
  for (const item of f.cases.filter(row => row.kind !== 'topic')) {
    const args = { query: item.query, projectId: f.maps.projects.get(item.id), limit: 1 }
    const first = await f.service.operate({ action: 'search_history', ...args })
    assert.equal(first.results[0].id, item.target)
    assert.equal(first.total, 2)
    assert.equal(first.taskPage.nextOffset, 1)
    assert.equal(first.results[0].relevance.rank, 1)
    const next = await f.service.operate({ action: 'search_history', ...args, offset: 1 })
    assert.equal(next.results.length, 1)
    assert.equal(next.taskPage.nextOffset, null)
    const discovered = await f.service.readQuery('discover', { objective: 'Continue work', ...args })
    assert.equal(discovered.candidates[0].sessionTaskId, item.target)
    assert.equal(discovered.candidates[0].relevance.rank, 1)
    assert.equal(discovered.candidates[0].entry.reason, 'text-match')
    assert.equal(discovered.coverage.lanes.matches.nextOffset, 1)
    const memory = await f.service.operate({ action: 'memory_search', ...args })
    assert.equal(memory.sessionTasks[0].id, item.target)
    assert.equal(memory.historyPage.tasks.nextOffset, 1)
    const recent = await f.service.operate({ action: 'search_history', ...args, sort: 'recent' })
    assert.notEqual(recent.results[0].id, item.target)
    assert.equal(recent.retrieval.sort, 'recent')
    assert.equal(recent.results[0].relevance.order, 'recent')
  }
  const browse = f.service.ledger.history.list({ limit: 1 })
  assert.equal(browse.historyRetrieval.mode, 'browse')
  assert.equal(browse.records[0].matchedTerms, undefined)
  const metadata = f.service.ledger.history.list({ query: 'invoice rounding', rawSearch: false })
  assert(metadata.records.every(row => row.relevance.local === null && !row.match.fields.messages))
})

test('conservative history topics retain business names, conditions and code identifiers', async t => {
  const f = await fixture(t)
  const item = f.cases.find(row => row.kind === 'topic')
  const result = await f.service.operate({ action: 'search_history', query: item.query, projectId: f.maps.projects.get(item.id) })
  assert(result.results.some(row => row.id === item.target))
  assert(result.retrieval.topicTerms.includes('任务'))
  assert(requestTopicTerms('请搜索 不要删除 ABC_42 之前的记录').includes('abc_42'))
  assert(requestTopicTerms('请搜索 不要删除 ABC_42 之前的记录').includes('记录'))
  for (const query of ['任务调度规则', '搜索引擎规则', '“帮我查一下”组件', 'history task', 'finding invoice']) assert.deepEqual(requestTopicTerms(query), [])
})

test('task-wide term coverage locates evidence omitted from the five visible snippets', async t => {
  const words = ['alpha', 'bravo', 'charl', 'delta', 'echoo', 'foxtt']
  const corpus = { datasetId: 'r022-preview-coverage', synthetic: true, families: [{ id: 'preview', sessions: [{ id: 'session', title: 'Journal', sourceSystem: 'dsh',
    messages: words.map((text, i) => ({ id: `m${i}`, text: text + ' source.', role: 'user', createdAt: '2026-10-01T00:00:00Z' })) }],
  sessionTasks: [{ id: 'task', sessionId: 'session', title: 'Journal', objective: 'Maintain records', summary: '', status: 'open', sourceMessageIds: words.map((_, i) => `m${i}`) }], memories: [] }] }
  const f = await createFixture(corpus)
  t.after(() => f.close())
  const page = await f.service.operate({ action: 'search_history', query: words.join(' ') })
  const record = page.results[0]
  assert.deepEqual(record.matchedTerms, words)
  assert.deepEqual(record.missingTerms, [])
  assert.equal(record.preview.shown, 5)
  assert.equal(record.preview.matchingMessages, 6)
  assert.equal(record.preview.hasUnshownMessages, true)
  assert.equal(record.preview.coveredTerms.length, 5)
  assert.equal(record.preview.termEvidence.length, 1)
  const unexpanded = f.service.ledger.history.list({ query: words.join(' '), rawSearch: true }).records[0]
  assert.deepEqual(unexpanded.match.fields.messages, words)
  assert(unexpanded.preview.termEvidence.length)
  const ref = record.preview.termEvidence[0]
  const original = await f.service.operate({ action: 'memory_get', sessionTaskId: record.id, evidenceId: ref.evidenceId })
  assert(ref.terms.every(term => original.content.includes(term)))
  f.service.database.db.prepare("UPDATE evidence SET redaction_state='hidden' WHERE evidence_id=?").run(ref.evidenceId)
  const redacted = await f.service.operate({ action: 'search_history', query: words.join(' ') })
  assert.deepEqual(redacted.results[0].missingTerms, ref.terms)
})

test('association keeps lexical rank and similarity, reports model failures and never dispatches', async t => {
  const f = await fixture(t)
  const item = f.cases[0]
  f.service.config = { ...f.service.config, semanticRoutingEnabled: true }
  f.service.context = { sessionController: {} }
  const args = { objective: 'Continue invoice rounding', query: item.query, projectId: f.maps.projects.get(item.id), intent: 'continue', limit: 1 }
  let seen
  f.service.analysisRuns.run = async ({ input }) => {
    seen = input
    return { sessionId: 'analysis', value: { candidates: input.candidates.map(row => ({ candidateId: row.candidateId, compatible: true, confidence: 0.99, reason: 'Matches requested work' })) } }
  }
  const candidates = await f.service.semanticCandidates(args)
  assert.deepEqual(seen.candidates[0].relevance, { expression: candidates.candidates[0].relevance.expression })
  assert.equal(seen.candidates[0].score, undefined)
  assert.equal(typeof candidates.candidates[0].objectiveSimilarity, 'number')
  assert.equal(seen.candidates[0].objectiveSimilarity, undefined)
  assert.equal(candidates.candidates[0].associationConfidence, 0.99)
  assert.equal(candidates.association.status, 'complete')
  const partial = await f.service.operate({ action: 'route', ...args })
  assert.equal(partial.code, 'EXECUTION_DISCOVERY_INCOMPLETE')
  assert.equal(partial.discovery.candidates[0].associationConfidence, 0.99)
  assert.equal(partial.discovery.candidates[0].relevance.rank, 1)
  assert.equal(partial.decision.stage, 'discovery')
  assert.equal(partial.coverage.lanes.matches.nextOffset, 1)
  f.service.analysisRuns.run = async () => { throw new AnalysisModelError('task-association', 'failed', { code: 'UNKNOWN_MODEL' }) }
  for (const action of ['route', 'execute']) {
    const failure = await f.service.operate({ action, ...args })
    assert.equal(failure.blocked, true)
    assert.equal(failure.code, 'EXECUTION_ASSOCIATION_FAILED')
    assert.equal(failure.discovery.association.status, 'failed')
    assert.equal(failure.discovery.association.failure.code, 'UNKNOWN_MODEL')
    assert.equal(failure.discovery.candidates[0].sessionTaskId, item.target)
    assert.equal(failure.discovery.candidates[0].associationConfidence, null)
    assert.equal(failure.discovery.candidates[0].compatible, null)
    assert.equal(failure.decision.stage, 'association')
  }
  f.service.analysisRuns.run = async () => ({ sessionId: 'null-output', value: null })
  const invalid = await f.service.operate({ action: 'route', ...args })
  assert.equal(invalid.code, 'EXECUTION_ASSOCIATION_INVALID')
  assert.equal(invalid.discovery.candidates[0].sessionTaskId, item.target)
  assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM executions').get().n, 0)
  assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 0)
})

test('goal phrase matching normalizes case and fullwidth characters independently of field position', async () => {
  const { compileHistorySearch } = await import('../../lib/fts.js')
  const search = compileHistorySearch('invoice rounding')
  const row = { title: 'Settings', goal: 'Maintain ＩＮＶＯＩＣＥ ROUNDING rules' }
  const matched = new Set(search.match(row.goal))
  assert.equal(search.rank(row, matched, [...matched]).queryPhrase, 1)
})

test('a single locally matched word does not receive a shorter-word distance advantage', async () => {
  const corpus = {datasetId:'r022-single-local-word',synthetic:true,families:[{id:'local',sessions:[
    {id:'exact',title:'阅读清单排序',sourceSystem:'dsh',messages:[{id:'exact-message',text:'阅读清单排序采用非虚构优先。',role:'user',createdAt:'2026-10-01T00:00:00Z'}]},
    {id:'other',title:'文献去重',sourceSystem:'dsh',messages:[{id:'other-message',text:'文献去重以优先类别处理。',role:'user',createdAt:'2026-09-01T00:00:00Z'}]},
  ],sessionTasks:[
    {id:'exact-task',sessionId:'exact',title:'阅读清单排序',objective:'阅读清单排序',summary:'',status:'open',sourceMessageIds:['exact-message']},
    {id:'other-task',sessionId:'other',title:'文献去重',objective:'文献去重',summary:'优先类别',status:'open',sourceMessageIds:['other-message']},
  ],memories:[]}]}
  // Only one complete query word occurs in each task; compare recency after equal coverage.
  corpus.families[0].sessions[0].messages[0].text='阅读清单排序采用非虚构书。'
  const f=await createFixture(corpus)
  try {
    const page=await f.service.operate({action:'search_history',query:'阅读清单 优先'})
    assert.equal(page.results[0].id,'exact-task')
    assert.equal(page.results[0].relevance.local.width,null)
  }finally{await f.close()}
})
