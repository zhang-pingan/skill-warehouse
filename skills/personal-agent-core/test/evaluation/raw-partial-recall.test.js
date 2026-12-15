import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createFixture } from './fixture.js'
import { rawPartialRecallCorpus } from './raw-partial-recall.js'
import { rawPartialMatchMinimum } from '../../lib/history-raw-search.js'
import { compileHistorySearch, normalizeSearchText } from '../../lib/fts.js'

async function fixture(t, split = 'explore', index = 0, coldBodies = false) {
  const data = rawPartialRecallCorpus(split), familyId = `r027-${split}-${index}`
  const family = data.corpus.families.find(row => row.id === familyId)
  const item = data.cases.find(row => row.id === familyId)
  const f = await createFixture({ synthetic: true, datasetId: familyId, families: [family] }, { coldBodies })
  t.after(() => f.close())
  return { ...f, item, family, args: extra => ({ query: item.query, projectId: f.maps.projects.get(item.projectId), ...extra }) }
}

for (const index of [0, 3, 5, 6, 8, 11]) test(`a single missing term is recovered for bilingual family ${index}`, async t => {
  const f = await fixture(t, 'confirm', index, index % 2 === 0)
  for (const action of ['search_history', 'memory_search']) {
    const response = await f.service.operate({ action, ...f.args({ limit: 5 }) })
    const rows = action === 'search_history' ? response.supplementary : response.experiences
    const targetAt = rows.findIndex(row => row.id === f.item.target)
    assert.notEqual(targetAt, -1)
    assert.equal(rows[targetAt].match.extent, 'partial-terms')
    assert.equal(rows[targetAt].match.minimumFullTerms, 3)
    assert.equal(rows[targetAt].matchedTerms.length, 3)
    assert.deepEqual(rows[targetAt].missingTerms, [f.item.terms[3]])
    assert.equal(rows[targetAt].next.historyMessageId, f.item.target)
    const read = await f.service.operate(rows[targetAt].next)
    assert(read.content.includes(f.item.targetToken))
  }
  const route = await f.service.operate({ action: 'route', ...f.args({ limit: 5, objective: 'Continue the documented decision', intent: 'continue' }) })
  const execute = await f.service.operate({ action: 'execute', ...f.args({ limit: 5, objective: 'Continue the documented decision', intent: 'continue' }) })
  for (const value of [route, execute]) {
    assert(value.blocked)
    assert.equal(value.code, 'EXECUTION_TARGET_NOT_FOUND')
    assert.equal(value.target, null)
    assert(value.coverage.supplementary.some(row => row.id === f.item.target && row.match.extent === 'partial-terms'))
  }
  assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM executions').get().n, 0)
})

test('strict rows and supplemental names stay ahead of partial rows across every page', async t => {
  const f = await fixture(t, 'confirm', 0), args = f.args({ action: 'search_history', limit: 1 })
  const first = await f.service.operate(args)
  assert.deepEqual(first.supplementary.map(row => row.id), ['source-0-strict-decoy'])
  assert.equal(first.supplementaryPage.total, 3)
  assert(first.supplementaryPage.hasMore)
  const second = await f.service.operate({ ...args, offset: 1 })
  assert.deepEqual(second.supplementary.map(row => row.id), [f.item.target])
  assert.equal(second.supplementary[0].relevance.rank, 2)
  assert.equal(second.supplementary[0].match.extent, 'partial-terms')
  const third = await f.service.operate({ ...args, offset: 2 })
  assert.deepEqual(third.supplementary.map(row => row.id), ['source-0-hard-negative'])
  assert.equal(third.supplementary[0].relevance.rank, 3)
  const fourth = await f.service.operate({ ...args, offset: 3 })
  assert.deepEqual(fourth.supplementary, [])
  const ids = [...first.supplementary, ...second.supplementary, ...third.supplementary].map(row => row.id)
  assert.equal(new Set(ids).size, 3)
  const recent = await f.service.operate({ ...args, sort: 'recent', limit: 5 })
  assert.deepEqual(recent.supplementary.map(row => row.id), ['source-0-strict-decoy', 'source-0-hard-negative', f.item.target])
})

test('identifier and two-term queries do not receive partial rows', async t => {
  const data = rawPartialRecallCorpus('confirm')
  const idItem = data.cases.find(row => row.category === 'identifier-guard')
  const idFamily = data.corpus.families.find(row => row.id === idItem.familyId)
  const f = await createFixture({ synthetic: true, datasetId: idItem.familyId, families: [idFamily] }); t.after(() => f.close())
  const projectId = f.maps.projects.get(idItem.projectId)
  const idResult = await f.service.operate({ action: 'search_history', query: idItem.query, projectId, limit: 20 })
  assert.deepEqual(idResult.supplementary.map(row => row.id), [idItem.strictTarget])
  assert(idResult.supplementary.every(row => row.match.extent !== 'partial-terms'))

  const twoItem = data.cases.find(row => row.category === 'two-term-guard')
  const twoFamily = data.corpus.families.find(row => row.id === twoItem.familyId)
  const two = await createFixture({ synthetic: true, datasetId: twoItem.familyId, families: [twoFamily] }); t.after(() => two.close())
  const twoResult = await two.service.operate({ action: 'search_history', query: twoItem.query, projectId: two.maps.projects.get(twoItem.projectId), limit: 20 })
  assert.deepEqual(twoResult.supplementary.map(row => row.id), [twoItem.target])
  assert(twoResult.supplementary.every(row => row.match.extent !== 'partial-terms'))
})

test('the partial threshold is exactly one missing full term and rejects identifiers', () => {
  assert.equal(rawPartialMatchMinimum(['invoice', 'rounding']), null)
  assert.equal(rawPartialMatchMinimum(['invoice', 'rounding', 'settlement']), 2)
  assert.equal(rawPartialMatchMinimum(['invoice', 'rounding', 'refund', 'settlement']), 3)
  assert.equal(rawPartialMatchMinimum(['a', 'b', 'c', 'd', 'e', 'f']), 5)
  assert.equal(rawPartialMatchMinimum(['invoice', 'rounding', 'settlement', 'case_2048']), null)
})

test('partial admission counts complete terms without derived fragments', () => {
  const search = compileHistorySearch('发票规则 支付日期 退款条件 settlement')
  const text = normalizeSearchText('发票规则 支付日期 已退回 settlement')
  assert.deepEqual(search.matchFullNormalized(text), ['发票规则', '支付日期', 'settlement'])
  assert.deepEqual(search.matchNormalized(text), ['发票规则', '支付日期', 'settlement', '发票', '票规', '规则', '支付', '付日', '日期'])
})

test('optimized raw strict eligibility is equivalent to the original full matcher', () => {
  const queries = ['invoice rounding CASE_2048', '发票规则 支付日期 退款条件 settlement', '费用 币种 支付日 退款', 'ABC_42 billing precision', '发票规则支付日期退款条件', 'cache expiry token retry']
  const bodies = [
    'invoice rounding is confirmed', 'invoice appears with unrelated text then rounding', '发票规则和支付日期已核对',
    '只提到发票和支付，没有规则', 'CASE_2048 billing precision', '发票规则 支付日期 退款条件 settlement',
    '费用 币种 支付日 退款', '发票规则支付日期退款条件', 'cache expires after a token retry',
  ].map(normalizeSearchText)
  for (const query of queries) {
    const search = compileHistorySearch(query, ['invoice rounding', '费用币种'])
    for (const body of bodies) {
      const fullMatches = search.matchFullNormalized(body) ?? []
      const optimized = search.matchesRawStrict(body, fullMatches) || search.matchesSupplementalName(body, true)
      assert.equal(optimized, search.matchesSupplementary(body, true), `${query} / ${body}`)
    }
  }
})

test('derived Chinese fragments alone cannot meet the complete-term threshold', async t => {
  const messages = [{ id: 'weak-only', text: '费用 币种 支付日 退款', role: 'user', ownership: 'no-task', createdAt: '2026-08-01T00:00:00Z' }]
  const f = await createFixture({ synthetic: true, datasetId: 'r027-weak-fragments', families: [{ id: 'weak', memories: [], sessionTasks: [], sessions: [{ id: 'weak-session', title: 'Notes', sourceSystem: 'dsh', messages }] }]
  }); t.after(() => f.close())
  const result = await f.service.operate({ action: 'search_history', query: '费用规则 币种规则 支付日期 退款规则', projectId: f.maps.projects.get('weak'), limit: 20 })
  assert.equal(result.supplementaryTotal, 0)
})

test('project, source, time, ownership and redaction filters constrain partial hits', async t => {
  const f = await fixture(t, 'confirm', 0), args = { action: 'search_history', ...f.args({ limit: 20 }) }
  const base = await f.service.operate(args)
  assert(base.supplementary.some(row => row.id === f.item.target))
  assert.equal((await f.service.operate({ ...args, sourceSystem: 'codex' })).supplementaryTotal, 0)
  await assert.rejects(f.service.operate({ ...args, projectId: 'project_missing' }), { code: 'MEMORY_PROJECT_NOT_FOUND', statusCode: 404 })
  assert.equal((await f.service.operate({ ...args, to: '2026-08-02T00:00:00Z' })).supplementary.some(row => row.id === f.item.target), true)
  f.service.database.db.prepare("UPDATE history_messages SET ownership='assigned' WHERE message_id=?").run(f.item.target)
  assert.equal((await f.service.operate(args)).supplementary.some(row => row.id === f.item.target), false)
  f.service.database.db.prepare("UPDATE history_messages SET ownership='unresolved' WHERE message_id=?").run(f.item.target)
  f.service.database.db.prepare("UPDATE evidence SET redaction_state='hidden' WHERE evidence_id=?").run(f.maps.messages.get(f.item.target))
  assert.equal((await f.service.operate(args)).supplementary.some(row => row.id === f.item.target), false)
})

test('registered empty and nonmatching projects exclude partial hits from a different project', async t => {
  const { corpus, cases } = rawPartialRecallCorpus('confirm')
  const item = cases[0]
  const other = 'r027-confirm-2'
  const families = corpus.families.filter(row => [item.projectId, other].includes(row.id))
  const f = await createFixture({ ...corpus, families })
  t.after(() => f.close())
  const empty = f.service.ledger.upsertProject({ name: 'empty', canonicalPath: f.root + '/empty' })
  const search = projectId => f.service.operate({ action: 'search_history', query: item.query, projectId, limit: 20 })
  assert.ok((await search(f.maps.projects.get(item.projectId))).supplementary.some(row => row.id === item.target))
  for (const [projectId, sessions] of [[empty.projectId, 0], [f.maps.projects.get(other), 1]]) {
    const page = await search(projectId)
    assert.equal(page.coverage.sessions, sessions)
    assert.equal(page.total, 0)
    assert.equal(page.supplementaryTotal, 0)
    assert.deepEqual(page.supplementary, [])
    assert.equal(page.supplementaryHasMore, false)
  }
})

test('supplemental labels remain strict and do not become partial rows', async t => {
  const f = await fixture(t, 'explore', 0), history = f.service.ledger.history
  const result = history.list({ query: 'unknown clue policy', rawSearch: true, _executionNames: [f.item.terms.slice(0, 2).join(' ')], limit: 20 })
  const named = result.supplementary.find(row => row.match.extent === 'supplemental-name')
  assert(named)
  assert.equal(named.match.minimumFullTerms, undefined)
})

test('raw result output uses the R-026 ordering inside each tier and each page remains bounded', async t => {
  const f = await fixture(t, 'confirm', 4), args = f.args({ action: 'search_history', limit: 1 })
  const first = await f.service.operate(args)
  assert.deepEqual(first.supplementary.map(row => row.id), [f.item.target])
  assert.equal(first.supplementary[0].relevance.rank, 1)
  assert.equal(first.supplementaryTotal, 2)
  const second = await f.service.operate({ ...args, offset: 1 })
  assert.deepEqual(second.supplementary.map(row => row.id), ['source-4-hard-negative'])
  assert.equal(second.supplementary[0].relevance.rank, 2)
})

test('search, memory, route and execute raw leads match the partial-recall snapshot', async t => {
  const f = await fixture(t, 'confirm', 4), actual = { query: f.item.query, results: {} }
  for (const action of ['search_history', 'memory_search']) {
    const value = await f.service.operate({ action, ...f.args({ limit: 5 }) })
    const rows = action === 'search_history' ? value.supplementary : value.experiences
    actual.results[action] = { total: action === 'search_history' ? value.supplementaryTotal : value.historyPage.supplementaryTotal,
      rows: rows.map(row => ({ id: row.id, matchedTerms: row.matchedTerms, missingTerms: row.missingTerms, match: row.match,
        relevance: row.relevance, preview: row.preview, next: { action: row.next.action, historyMessageId: row.next.historyMessageId } })) }
  }
  for (const action of ['route', 'execute']) {
    const value = await f.service.operate({ action, ...f.args({ limit: 5, objective: 'Continue the documented source decision', intent: 'continue' }) })
    actual.results[action] = { blocked: value.blocked, code: value.code, target: value.target,
      lead: value.coverage.supplementary.map(row => ({ id: row.id, match: row.match, missingTerms: row.missingTerms })),
      supplementaryTotal: value.coverage.supplementaryTotal, taskCount: value.candidates?.length ?? 0 }
  }
  assert.deepEqual(actual, JSON.parse(readFileSync(new URL('./expected/raw-partial-recall.json', import.meta.url), 'utf8')))
})
