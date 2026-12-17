/** Production reader and final association prompts over deterministic, private ledger rows. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, businessRows } from '../execution-fixture.js'
import { runScope } from '../query-scope-fixture.js'
import { stressFixture } from './association-samples.js'
import { allocateAssociationInput } from '../../lib/association-budget.js'
import { associationCandidateView } from '../../lib/execution-info.js'
import { minimumAssociationOutput } from '../../lib/task-association.js'

const query = 'invoice rounding'
const request = { query, objective: '继续处理 invoice rounding 并检查结果', intent: 'continue', mutatesWorkspace: false }
const ids = rows => rows.map(row => row.candidateId)
const taskIds = result => result.tasks.map(row => row.id)
const series = (length, start = 1) => Array.from({ length }, (_, i) => start + i)
const checks = ['exact', ...series(9).reverse().map(n => 'check-' + n), ...series(16, 10).reverse().map(n => 'check-' + n)]
const recents = series(50).reverse().map(n => 'cache-' + n)
const size = value => JSON.stringify(value).length

// Rebuild the candidate from the prompt alone, without relying on the production reader.
function expandMatches({ matchSets = [], candidates, ...request }) {
  const counts = matchSets.map(() => 0)
  const expanded = candidates.map(({ matchRef, ...row }) => {
    if (matchRef === undefined) return row
    assert(Number.isSafeInteger(matchRef) && matchRef >= 0 && matchRef < matchSets.length)
    assert(['ledger-text-match','objective-equality'].includes(row.entry.reason))
    counts[matchRef]++
    for (const field of Object.keys(matchSets[matchRef])) {
      assert(['matchedTerms','missingTerms','match','relevance'].includes(field))
      assert(!Object.hasOwn(row, field))
    }
    return { ...row, ...matchSets[matchRef] }
  })
  assert(counts.every(n => n > 1))
  return { ...request, candidates: expanded }
}

function capturePrompts(s) {
  const inputs = []
  const prompts = []
  const control = { scores: {}, omitReason: false }
  s.context = { ...s.context, sessionController: {} }
  s.analysisRuns.context = {
    agents: { create: async () => ({ agent: {}, dispose() {} }) }, agentPresets: { mount() {} },
    sessionPersistence: { flush() {} },
    subagents: { startActivation: async spec => {
      const prompt = spec.prompt[0].text
      prompts.push(prompt)
      const input = JSON.parse(prompt.split('\n').at(-1))
      inputs.push(input)
      const candidates = input.candidates.map(({ candidateId, budget }) => ({
        candidateId, compatible: !!control.scores[candidateId], confidence: control.scores[candidateId] ?? 0,
        ...(budget ? { evidenceSufficient: true } : {}), ...(control.omitReason ? {} : { reason: '受控判断' }),
      }))
      const text = JSON.stringify(control.reply ? control.reply(candidates, input) : { candidates })
      return { result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text }] }), dispose() {} }
    } },
  }
  return { inputs, prompts, control }
}

async function ledger(t, options = {}) {
  const f = await fixture(t, { semanticRoutingEnabled: true, ...options })
  const { service: s } = f
  const { inputs, prompts, control } = capturePrompts(s)
  const insert = s.database.db.prepare("INSERT INTO tasks(task_id,objective,task_state,created_at,updated_at) VALUES(?,?,'open',?,?)")
  let n = 0
  function add(id, objective, time = ++n) {
    const stamp = new Date(Date.UTC(2026, 0, 1, 0, 0, time)).toISOString()
    insert.run(id, objective, stamp, stamp)
  }
  function invoices(withCache = true) {
    add('exact', query)
    for (const i of series(25)) add('check-' + i, 'invoice checklist ' + i + ' rounding')
    if (withCache) for (const i of series(50)) add('cache-' + i, '清理图片缓存 ' + i)
  }
  const operate = (action, args = {}) => s.operate({ ...request, action, ...args }, f.scope)
  const discover = args => s.readQuery('discover', { ...request, ...args })
  const search = args => s.operate({ action: 'memory_search', query, includeHistory: false, ...args }, f.scope)
  const unchanged = before => {
    assert.deepEqual(f.calls, [])
    const after = businessRows(s)
    assert(after.route_decisions.every(row => !row.task_id && !row.authorized_target_session_ref_id))
    assert.deepEqual({ ...after, route_decisions: [] }, before)
  }
  return { add, invoices, inputs, prompts, control, operate, discover, search, unchanged, s }
}

test('strict ledger search ranks the whole eligible set before the default cap', async t => {
  const { invoices, search } = await ledger(t)
  invoices(false)
  const first = await search()
  const all = taskIds(await search({ limit: 26 }))
  const extra = taskIds(await search({ query: query + ' refund' }))
  t.diagnostic(JSON.stringify({ defaultCount: first.tasks.length, inDefault: taskIds(first).includes('exact'), position: all.indexOf('exact') + 1, all, extra }))
  assert.deepEqual([...all].sort(), [...checks].sort())
  assert.deepEqual(extra, [])
  assert.deepEqual(all, checks)
  assert.deepEqual(taskIds(first), checks.slice(0, 20))
  assert.deepEqual(Object.keys(first.tasks[0]).sort(), ['completedAt','createdAt','id','objective','state','updatedAt'])
  for (const includeHistory of [true, false]) {
    const page = await search({ includeHistory, offset: 5, memoryOffset: 4, queryWeights: [{ term: 'invoice', weight: 5 }] })
    assert.deepEqual(page.tasks, first.tasks)
  }
})

for (const action of ['route','execute']) test(action + ' passes the two ranked ledger pages to managed association', async t => {
  const { invoices, inputs, operate, unchanged, s } = await ledger(t)
  invoices()
  const before = businessRows(s)
  const pages = []
  for (const offset of [0, 50]) {
    const result = await operate(action, { offset, requestId: action + offset })
    assert.equal(result.code, 'EXECUTION_TARGET_NOT_FOUND')
    assert.equal(result.discovery.association.status, 'complete')
    const { candidates } = inputs.at(-1)
    pages.push(candidates)
    const hits = candidates.filter(row => row.entry.reason === 'ledger-text-match').length
    t.diagnostic(JSON.stringify({ action, offset, hits, fallback: candidates.filter(row => row.isFallback).length,
      invoiceObjectives: candidates.filter(row => row.objective.startsWith('invoice')).length,
      ids: ids(candidates), coverage: result.coverage.lanes.ledger, code: result.code }))
    assert.equal(result.coverage.candidateRangeComplete, false)
    assert.equal(result.coverage.nextOffset, offset ? null : 50)
    assert.equal(result.discovery.candidates[0].taskId, candidates[0].candidateId)
    assert.equal(minimumAssociationOutput(inputs.at(-1)) <= 12000, true)
  }
  unchanged(before)
  assert.equal(inputs.length, 2)
  assert.deepEqual(pages.map(rows => rows.filter(row => !row.isFallback).length), [26, 0])
  assert.deepEqual(pages.map(rows => rows.filter(row => row.isFallback).length), [24, 26])
  assert.deepEqual(ids(pages.flat()), [...checks, ...recents])
  for (const [i, row] of pages.flat().entries()) {
    assert.equal(row.entry.reason, i < 26 ? 'ledger-text-match' : 'recent-ledger')
    for (const key of ['taskId','sessionTaskId','sessionId','matchedEvidence','objectiveSimilarity','queryWeight']) assert(!Object.hasOwn(row, key))
    if (i < 26) {
      assert.deepEqual(row.matchedTerms, ['invoice','rounding'])
      assert.deepEqual(row.relevance, { expression: i ? 'terms' : 'equal-query' })
    }
  }
})

test('strict search and execution compare bounded phrases, local coverage, width and binary ID ties', async t => {
  const { add, search, discover } = await ledger(t)
  add('exact', 'INVOICE   rounding')
  add('phrase', '检查invoice rounding记录')
  add('short', 'rounding-invoice')
  add('long', 'invoice some rounding')
  add('wide', 'invoice ' + '甲'.repeat(241) + ' rounding')
  add('invalid', 'invoices rounding')
  add('embedded', 'preinvoice rounding / invoice')
  for (const id of ['a','Z','𐀀','\ue000']) add(id, 'invoice some rounding', 4)
  const expected = ['exact','phrase','short','embedded','Z','a','long','\ue000','𐀀','wide']
  assert.deepEqual(taskIds(await search()), expected)
  const rows = (await discover()).candidates
  assert.deepEqual(ids(rows), [...expected, 'invalid'])
  assert.deepEqual(rows.at(-1).matchedTerms, ['rounding'])
  assert.deepEqual(rows.at(-1).missingTerms, ['invoice'])
  assert.deepEqual(taskIds(await search({ query: 'invoice' })).slice(0, 2), ['embedded','wide'])
})

test('small ledger pages partition matches, objective equality and recency, including beyond the last row', async t => {
  const { add, discover } = await ledger(t)
  add('equal', request.objective)
  add('both', query)
  add('one', 'rounding')
  add('old', 'older')
  add('new', 'newer')
  const order = ['equal','both','one','new','old']
  for (const limit of [1, 2, 5]) {
    const joined = []
    for (let offset = 0; offset < order.length + limit * 2; offset += limit) {
      const { candidates, coverage } = await discover({ offset, limit })
      const expected = order.slice(offset, offset + limit)
      const hasMore = offset + limit < order.length
      const nextOffset = hasMore ? offset + limit : null
      assert.deepEqual(coverage.lanes.ledger, { returned: expected.length, hasMore, nextOffset })
      assert.equal(coverage.truncated, hasMore)
      assert.equal(coverage.candidateRangeComplete, offset === 0 && !hasMore)
      assert.equal(coverage.nextOffset, nextOffset)
      assert.deepEqual(ids(candidates), expected)
      for (const row of candidates) {
        assert.equal(row.isFallback, ['new','old'].includes(row.taskId))
        assert.equal(row.entry.reason, row.taskId === 'equal' ? 'objective-equality' : row.isFallback ? 'recent-ledger' : 'ledger-text-match')
      }
      joined.push(...ids(candidates))
    }
    assert.deepEqual(joined, order)
  }
  assert.deepEqual((await discover({ offset: Number.MAX_SAFE_INTEGER })).candidates, [])
})

test('only complete distinct query terms receive weights, after names and before fragments', async t => {
  const { add, discover, operate, inputs } = await ledger(t)
  const query = '发票 汇率 退款'
  add('rate', '发票 汇率')
  add('refund', '发票 退款')
  const rank = async args => (await discover({ query, ...args })).candidates
  assert.deepEqual(ids(await rank()), ['refund','rate'])
  assert.deepEqual(await rank({ queryWeights: [] }), await rank())
  for (const [term, id] of [['汇率','rate'],['退款','refund']]) {
    const queryWeights = [{ term, weight: 5 }]
    const rows = await rank({ queryWeights })
    assert.equal(rows[0].taskId, id)
    assert.deepEqual(rows[0].matchedTerms, ['发票',term])
    assert.deepEqual(rows[0].missingTerms, [term === '汇率' ? '退款' : '汇率'])
    for (const action of ['route','execute']) {
      const result = await operate(action, { query, queryWeights, requestId: action + id })
      assert.equal(result.code, 'EXECUTION_TARGET_NOT_FOUND')
      assert.equal(inputs.at(-1).candidates[0].candidateId, id)
    }
  }
  for (const queryWeights of [[{term:'税率',weight:5}], [{term:'退款',weight:6}], [{term:'退款',weight:1},{term:'退款',weight:2}]]) {
    await assert.rejects(rank({ queryWeights }), { code:'INVALID_QUERY_WEIGHTS' })
  }
  add('named', '发票 汇率 南岸', 0)
  add('one', '退款 退款 退款 南岸')
  const rows = await rank({ objective: '继续“南岸”', queryWeights: [{term:'退款',weight:5}] })
  assert.deepEqual(ids(rows), ['named','refund','rate','one'])
  assert.deepEqual(rows[0].match.supplementalNames, ['南岸'])
  assert.deepEqual((await rank({ objective: '继续“发票”' }))[0].match.supplementalNames, [])
})

test('mixed scripts, supplemental names and weak thresholds use only the ledger objective', async t => {
  const { add, discover, operate, control, inputs } = await ledger(t)
  add('full', '复核ＩＮＶＯＩＣＥ账单')
  add('name', '复核 North   Pier 项目')
  add('word', 'invoices 跨境')
  add('weak', '跨境、境汇、汇款')
  add('weak2', '跨境、汇款')
  add('miss', 'North piers')
  const args = { query: 'INVOICE invoice 跨境汇款', objective: '继续“North Pier”' }
  const rows = (await discover(args)).candidates
  assert.deepEqual(ids(rows), ['full','name','weak','weak2','miss','word'])
  assert.deepEqual(rows[0].matchedTerms, ['invoice'])
  assert.deepEqual(rows[0].missingTerms, ['跨境汇款'])
  assert.equal(rows[1].match.extent, 'supplemental-name')
  assert.deepEqual(rows[1].match.supplementalNames, ['north pier'])
  assert.equal(rows[2].match.extent, 'weak-terms')
  assert.deepEqual(rows[2].match.weakTerms, ['跨境','境汇','汇款'])
  assert.deepEqual(rows.slice(4).map(row => row.isFallback), [true,true])
  const natural = (await discover({ query: '请帮我查询跨境汇款' })).candidates
  assert.deepEqual(ids(natural.filter(row => !row.isFallback)), ['weak','weak2'])
  control.omitReason = true
  assert.equal((await operate('route', args)).discovery.association.failure.code, 'invalid-reason')
  assert.deepEqual(inputs[0].candidates[1].match.supplementalNames, ['north pier'])
  assert.equal((await operate('route', { objective: 'North piers' })).discovery.association.failure.code, 'invalid-reason')
  assert.equal(inputs[1].candidates[0].entry.reason, 'objective-equality')
})

for (const action of ['route','execute']) test(action + ' blocks high-confidence ledger targets outside a complete range', async t => {
  const { add, operate, control, unchanged, s } = await ledger(t)
  add('first', query)
  add('second', 'invoice')
  const before = businessRows(s)
  const args = { objective: '继续“invoice rounding”', query, queryWeights: [{ term: 'invoice', weight: 3 }], intent: 'continue', limit: 1 }
  control.scores = { first: .99, second: .99 }
  for (const offset of [0, 1]) {
    const result = await operate(action, { ...args, offset, requestId: action + offset })
    assert.equal(result.code, 'EXECUTION_DISCOVERY_INCOMPLETE')
    assert.equal(result.coverage.exactNameVerified, undefined)
    assert.equal(result.discovery.candidates[0].associationConfidence, .99)
    const next = result.decision.next.find(item => item.kind === 'search-candidates')
    assert.deepEqual(next?.request, offset ? undefined : { action: 'route', ...args, offset: 1 })
  }
  unchanged(before)
})

test('without association the two best similarities decide continuation and ambiguity, independently of retrieval order', async t => {
  const { add, operate, inputs, s, unchanged } = await ledger(t, { semanticRoutingEnabled: false })
  const args = { objective: 'alpha beta gamma delta', query: 'extra', worker: 'internal' }
  add('similar', args.objective + '!')
  add('lexical', args.objective + ' extra')
  const preview = await operate('route', args)
  assert.equal(preview.discovery.association.reason, 'disabled')
  assert.deepEqual(ids(preview.discovery.candidates), ['lexical','similar'])
  assert.equal(preview.target.taskId, 'similar')
  assert.equal(preview.target.objectiveSimilarity, 1)
  add('same', args.objective + '!')
  const before = businessRows(s)
  for (const action of ['route','execute']) {
    const result = await operate(action, args)
    assert.equal(result.code, 'EXECUTION_TARGET_AMBIGUOUS')
    assert.deepEqual(new Set(ids(result.candidates.slice(0, 2))), new Set(['same','similar']))
  }
  assert.equal((await operate('route', { ...args, taskId: 'lexical' })).target.taskId, 'lexical')
  unchanged(before)
  assert.deepEqual(inputs, [])
})

test('model confidence can select a fallback and history-disabled discovery keeps the old page', async t => {
  const { add, operate, inputs, control, s, discover } = await ledger(t)
  add('first', query)
  add('last', 'cleanup')
  control.scores = { last: .98 }
  const result = await operate('route', { worker: 'internal' })
  assert.deepEqual(ids(inputs[0].candidates), ['first','last'])
  assert.equal(result.target.taskId, 'last')
  s.flags.set('history.read', false)
  const page = await discover({ limit: 1, query: undefined })
  assert.deepEqual(ids(page.candidates), ['last'])
  assert.equal(page.candidates[0].entry.reason, 'recent-ledger')
})

test('project, executor, history ownership, state, entity and creation time constrain the eligible sets', () =>
  runScope(async ({ l, rows, filters, link, search, discover, sql }) => {
    const { AD, AC, BD } = rows
    const extra = l.createTask({ projectId: AD.projectId, objective: 'invoice', acceptance: ['check'] }).taskId
    const getIds = async args => taskIds(await search('invoice', args))
    assert.deepEqual(await getIds(filters), [AD.taskId])
    assert.deepEqual(await getIds({ ...filters, sourceSystem: 'codex' }), [AC.taskId])
    assert.deepEqual(await getIds({ ...filters, projectId: BD.projectId }), [BD.taskId])
    const project = { projectId: AD.projectId }
    assert.equal((await getIds(project))[0], extra)
    const entityId = AD.entity('Atlas')
    sql("INSERT INTO memory_edges VALUES('edge','entity',?,'supports','task',?,?,?)", entityId, AD.taskId, AD.evidenceId, '2026-11-10')
    sql("UPDATE tasks SET created_at='2026-11-15' WHERE task_id=?", AD.taskId)
    assert.deepEqual(await getIds({ ...project, entityId, from: '2026-11-15', to: '2026-11-15' }), [AD.taskId])
    assert.deepEqual(await getIds({ ...project, entityId, from: '2026-11-16' }), [])
    assert.deepEqual(await getIds({ ...project, entityId, to: '2026-11-14' }), [])
    const scoped = async args => (await discover('invoice', { ...args, objective: '复核' })).candidates
    const pair = await scoped({ ...filters, limit: 1 })
    assert.deepEqual(ids(pair), [AD.id, AD.taskId])
    assert.deepEqual(pair.map(row => row.entry.reason), ['text-match','ledger-text-match'])
    assert.deepEqual(ids(await scoped({ ...filters, sourceSystem: 'codex' })), [AC.id,AC.taskId])
    assert.deepEqual(ids(await scoped({ ...filters, projectId: BD.projectId })), [BD.id,BD.taskId])
    assert.deepEqual(ids(await scoped(project)), [AC.id,AD.id,extra, ...(await getIds(project)).slice(1)])
    link(AD, AD.taskId)
    const bound = await scoped(filters)
    assert.deepEqual(ids(bound), [AD.taskId])
    assert.equal(bound[0].sessionTaskId, AD.id)
    sql("UPDATE task_sources SET session_task_id=NULL WHERE source_key='history:AD'")
    assert.deepEqual(ids(await scoped(filters)), [AD.taskId])
    assert.equal((await scoped(filters))[0].entry.reason, 'ledger-text-match')
    for (const state of ['cancelled','merged']) {
      sql('UPDATE tasks SET task_state=? WHERE task_id=?', state, AD.taskId)
      assert.deepEqual(await scoped(filters), [])
      assert.deepEqual(await getIds(filters), [AD.taskId])
    }
  }))

function fixedFields({ summary, budget, matchedEvidence, ...rest }) {
  return { ...rest, evidence: matchedEvidence?.map(({ snippet, ...reference }) => reference) }
}

test('original ledger pressure preserves every invoice hit in both association requests', async t => {
  const f = await stressFixture(600, 50)
  t.after(() => f.close())
  const { service: s } = f
  const { inputs, prompts, control } = capturePrompts(s)
  const blocked = t.mock.method(s.analysisRuns, 'recordBlockedAssociation')
  control.omitReason = true
  const before = businessRows(s)
  for (const suffix of ['', ' 凭证', ' 归档凭证', ' 归档 凭证', ' 整理归档凭证']) {
    const query = f.request.query + suffix
    const args = { ...f.request, query, intent: 'continue' }
    const { candidates } = await s.readQuery('discover', { ...args, includeNamedAlternatives: true })
    const expected = candidates.map(associationCandidateView)
    assert.equal(expected.length, 100)
    for (const limit of [48000, 100000]) for (const action of ['route', 'execute']) {
      await t.test([query, limit, action].join(' '), async t => {
        s.config = { ...s.config, semanticRoutingEnabled: true, taskAssociationInputChars: limit, taskAssociationOutputChars: 12000 }
        const start = inputs.length
        const result = await s.operate({ ...args, action })
        const calls = inputs.length - start
        const input = inputs[start] ?? blocked.mock.calls.at(-1)?.arguments[0].input
        assert(input, JSON.stringify(result.discovery.association))
        const plain = expandMatches(input)
        const history = plain.candidates.slice(0, 50)
        const evidence = history.flatMap(row => row.matchedEvidence)
        const first = history.map(row => row.matchedEvidence[0].snippet ?? '')
        const valid = first.filter(text => text.includes('发票')).length
        const minimum = minimumAssociationOutput(input)
        t.diagnostic(JSON.stringify({ query, limit, action, calls, code: result.code, status: result.discovery.association.status,
          chars: size(input), minimum, saved: size(plain) - size(input), count: input.candidates.length,
          ledgerChars: size(input.candidates.slice(50)), refs: evidence.length, visible: evidence.filter(hit => hit.snippet).length,
          first: first.filter(Boolean).length, valid, firstChars: first.reduce((n, text) => n + text.length, 0),
          evidenceChars: evidence.reduce((n, hit) => n + (hit.snippet?.length ?? 0), 0),
          summaryChars: history.reduce((n, row) => n + (row.summary?.length ?? 0), 0) }))
        assert.equal(calls, 1, JSON.stringify(result.discovery.association))
        assert.equal(result.discovery.association.status, 'complete')
        assert.equal(result.code, 'EXECUTION_TARGET_NOT_FOUND')
        const run = s.analysisRuns.list('task-association').find(item => item.sessionId === result.discovery.association.analysisSessionId)
        assert(run.logAvailable && run.inputCount === 100 && run.state === 'succeeded')
        assert.equal(prompts[start].split('\n').at(-1), JSON.stringify(input))
        assert(size(input) <= limit && minimum <= 12000)
        assert.equal(minimum, minimumAssociationOutput(plain))
        if (suffix) {
          assert.equal(input.matchSets.length, 1)
          assert(input.candidates.slice(50).every(row => row.entry.reason === 'ledger-text-match' && row.matchRef === 0))
          assert(size(plain) > size(input))
          assert.match(prompts[start], /matchRef.*zero-based.*matchSets/u)
        } else {
          assert(!input.matchSets)
          assert(!prompts[start].includes('matchRef'))
        }
        assert.equal(input.objective, f.request.objective)
        assert.equal(input.projectId, f.request.projectId)
        assert.deepEqual(ids(input.candidates), ids(expected))
        assert.equal(new Set(evidence.map(hit => hit.evidenceId)).size, 150)
        for (const [i, row] of plain.candidates.entries()) {
          assert.deepEqual(fixedFields(row), fixedFields(expected[i]))
          if (i < 50) {
            assert(row.budget)
            for (const [j, hit] of row.matchedEvidence.entries()) {
              if (hit.snippet) assert(expected[i].matchedEvidence[j].snippet.includes(hit.snippet))
            }
          } else assert.deepEqual(row, expected[i])
        }
        assert.equal(valid, 50)
      })
    }
  }
  const after = businessRows(s)
  assert(after.route_decisions.every(row => !row.task_id && !row.authorized_target_session_ref_id))
  assert.deepEqual({ ...after, route_decisions: [] }, before)
})

test('only identical ledger explanations with a net JSON saving share a reference', () => {
  const hit = { matchedTerms: ['发票'], missingTerms: ['退款'], relevance: { expression: 'terms' },
    match: { extent: 'partial-terms', supplementalNames: ['南岸'], fields: { objective: ['发票'] } } }
  const variants = [
    hit, { ...hit, matchedTerms: ['汇率'] }, { ...hit, missingTerms: ['凭证'] }, { ...hit, relevance: { expression: 'query-phrase' } },
    ...[{ extent: 'weak-terms' }, { supplementalNames: ['北岸'] }, { fields: { title: ['发票'] } },
      { weakTerms: ['开票'] }, { topicTerms: ['税率'] }, { supplementalNames: ['a"b\n🚲'] }, { supplementalNames: ['a\\b'] }]
      .map(change => ({ ...hit, match: { ...hit.match, ...change } })),
  ]
  const build = details => ({ objective: '继续', candidates: details.map((item, i) =>
    ({ candidateId: 'id-' + i, entry: { reason: 'ledger-text-match' }, ...item })) })
  const short = { matchedTerms: ['12345678901234'] }
  for (const details of [[hit], [{}, {}], [short, short], variants]) {
    const input = build(details)
    assert.deepEqual(allocateAssociationInput(input, 0), input)
  }
  // Reference 11 needs two digits. One pair breaks even and the other saves four characters in an existing array.
  const even = { matchedTerms: ['1234567890'] }
  const input = build([...variants, {}, even, even, short, short, ...variants.toReversed(), { missingTerms: ['税额'] }])
  const original = structuredClone(input)
  assert.equal(allocateAssociationInput(input, size(input)), input)
  const shared = allocateAssociationInput(input, size(input) - 1)
  assert.deepEqual(shared.matchSets, [...variants, short])
  const withoutShort = { ...shared, matchSets: shared.matchSets.slice(0, -1),
    candidates: shared.candidates.map((row, i) => row.matchRef === 11 ? input.candidates[i] : row) }
  assert.equal(size(withoutShort) - size(shared), 4)
  assert(size(shared) < size(input))
  assert.deepEqual(expandMatches(JSON.parse(JSON.stringify(shared))), original)
  assert.deepEqual(input, original)
})

test('shared supplemental and weak hits retain their own terms, reason requirements and exact input/output limits', async t => {
  const { s, add, control, operate, inputs, unchanged } = await ledger(t)
  const args = { query: 'invoice 跨境汇款', objective: '继续“North Pier”', queryWeights: [{ term: 'invoice', weight: 5 }] }
  for (const i of [1, 2]) {
    add('name' + i, '复核 North Pier ' + i)
    add('weak' + i, '跨境、汇款 ' + i)
  }
  add('literal', 'invoice')
  add('recent', '无关')
  const before = businessRows(s)
  const shortest = candidates => ({ candidates: candidates.map(({ candidateId }) => {
    const required = candidateId.startsWith('name')
    return { candidateId, compatible: required, confidence: 0, ...(required ? { reason: 'x' } : {}) }
  }) })
  control.reply = shortest
  await operate('route', args)
  const full = inputs[0]
  assert(!full.matchSets)
  s.config = { ...s.config, taskAssociationInputChars: size(full) - 1 }
  const result = await operate('route', args)
  const compact = inputs[1]
  assert.equal(result.discovery.association.status, 'complete')
  assert.deepEqual(expandMatches(compact), full)
  assert.deepEqual(compact.matchSets.map(row => row.match.extent), ['supplemental-name','weak-terms'])
  assert.deepEqual(compact.matchSets[0].match.supplementalNames, ['north pier'])
  assert.deepEqual(compact.matchSets[1].match.weakTerms, ['跨境','汇款'])
  assert.deepEqual(compact.candidates.map(row => row.matchRef), [undefined,0,0,1,1,undefined])
  assert.equal(result.discovery.candidates[0].relevance.queryWeight, 5)
  assert.deepEqual(result.discovery.candidates[1].match.supplementalNames, ['north pier'])
  const minimum = size(shortest(full.candidates))
  assert.equal(minimumAssociationOutput(compact), minimum)
  assert.equal(minimumAssociationOutput(full), minimum)
  for (const action of ['route','execute']) {
    control.reply = shortest
    for (const [inDelta,outDelta,failure] of [[0,0,null],[-1,0,'input-limit'],[0,-1,'output-limit']]) {
      s.config = { ...s.config, taskAssociationInputChars: size(compact) + inDelta, taskAssociationOutputChars: minimum + outDelta }
      const start = inputs.length
      const { discovery, code } = await operate(action, args)
      assert.equal(inputs.length - start, failure ? 0 : 1)
      if (failure) {
        const rejection = discovery.association.failure
        assert.equal(rejection.stage, 'preflight')
        assert.equal(rejection.modelCalled, false)
        assert.equal(rejection.reason, failure)
        assert.equal(rejection.actualChars ?? rejection.minimumChars, rejection.limit + 1)
        assert.equal(code, inDelta ? 'EXECUTION_ASSOCIATION_FAILED' : 'EXECUTION_ASSOCIATION_INVALID')
      } else {
        assert.deepEqual(inputs.at(-1), compact)
        assert.equal(discovery.association.status, 'complete')
      }
    }
    s.config = { ...s.config, taskAssociationOutputChars: 12000 }
    for (const id of ['name1','name2']) {
      control.reply = candidates => {
        delete candidates.find(row => row.candidateId === id).reason
        return { candidates }
      }
      const response = await operate(action, args)
      assert.equal(response.discovery.association.failure.code, 'invalid-reason')
      assert.deepEqual(inputs.at(-1), compact)
    }
  }
  unchanged(before)
})

test('sharing leaves objective equality, quoted identities and two-way choices on the individual candidate', async t => {
  const { s, add, inputs, control, operate, unchanged } = await ledger(t)
  const query = '发票 退款'
  const objective = '继续“发票”'
  add('equal', objective)
  add('invoice', '发票')
  add('refund', '退款')
  add('other', '核实退款')
  const before = businessRows(s)
  for (const dual of [false, true]) {
    const args = { query, objective: dual ? '继续“发票”还是“退款”？' : objective }
    const required = dual ? ['invoice','refund'] : ['invoice','equal']
    const selection = dual ? { taskSelection: { kind: 'use_scoring', candidateIds: [] } } : {}
    s.config = { ...s.config, taskAssociationInputChars: 48000 }
    control.reply = candidates => ({ candidates, ...selection })
    await operate('route', args)
    const full = inputs.at(-1)
    s.config = { ...s.config, taskAssociationInputChars: size(full) - 1 }
    for (const action of ['route','execute']) {
      for (const id of required) {
        control.reply = candidates => {
          delete candidates.find(item => item.candidateId === id).reason
          return { candidates, ...selection }
        }
        const result = await operate(action, args)
        assert.equal(result.discovery.association.failure.code, 'invalid-reason')
        const input = inputs.at(-1)
        assert.equal(input.matchSets.length, 2)
        assert.deepEqual(expandMatches(input), full)
        assert.equal(minimumAssociationOutput(input), minimumAssociationOutput(full))
        if (!dual) {
          assert.equal(input.candidates[0].entry.reason, 'objective-equality')
          assert(input.candidates.find(row => row.candidateId === 'invoice').namedByObjective)
        }
      }
      if (dual) for (const candidateIds of [['invoice','other'], required]) {
        control.reply = candidates => ({ candidates: candidates.map(row => ({ ...row, compatible: required.includes(row.candidateId) })),
          taskSelection: { kind: 'needs_clarification', candidateIds } })
        const result = await operate(action, args)
        assert.deepEqual(inputs.at(-1).namedAlternatives.map(option => option.candidateIds), [['invoice'],['refund']])
        if (candidateIds === required) {
          assert.equal(result.code, 'EXECUTION_TARGET_AMBIGUOUS')
          assert.deepEqual(ids(result.candidates), required)
        } else assert.equal(result.discovery.association.failure.code, 'invalid-taskSelection')
      }
    }
  }
  unchanged(before)
})

test('weighted history evidence stays inline and requires sufficiency beside shared ledger hits', async t => {
  const f = await stressFixture(600, 50)
  t.after(() => f.close())
  const { service: s } = f
  const { inputs, control } = capturePrompts(s)
  s.config = { ...s.config, semanticRoutingEnabled: true, taskAssociationInputChars: 48000, taskAssociationOutputChars: 12000 }
  const args = { ...f.request, query: f.request.query + ' 归档凭证', intent: 'continue', queryWeights: [{ term: '退款', weight: 5 }] }
  for (const action of ['route','execute']) for (const mode of ['omit','no-reason','compatible','insufficient']) {
    control.reply = candidates => {
      if (mode === 'omit') delete candidates[49].evidenceSufficient
      else if (mode === 'compatible') {
        candidates[99].compatible = true
        delete candidates[99].reason
      } else {
        candidates[49].evidenceSufficient = false
        if (mode === 'no-reason') delete candidates[49].reason
      }
      return { candidates }
    }
    const result = await s.operate({ ...args, action })
    const input = inputs.at(-1)
    assert.equal(input.matchSets.length, 1)
    assert.equal(size(input), 48000)
    for (const row of input.candidates.slice(0, 50)) {
      assert(!Object.hasOwn(row, 'matchRef'))
      assert(row.budget && row.matchedTerms.includes('退款'))
      assert(row.matchedEvidence[0].snippet.includes('退款'))
    }
    if (mode === 'omit') assert.equal(result.discovery.association.failure.code, 'invalid-evidenceSufficient')
    else if (mode !== 'insufficient') assert.equal(result.discovery.association.failure.code, 'invalid-reason')
    else {
      assert.equal(result.code, 'EXECUTION_ASSOCIATION_INSUFFICIENT')
      assert.deepEqual(result.discovery.association.candidateIds, [input.candidates[49].candidateId])
      assert.deepEqual(result.decision.next.filter(step => step.kind === 'read-source').map(step => step.request.evidenceId),
        input.candidates[49].matchedEvidence.map(hit => hit.evidenceId))
    }
  }
  assert.equal(s.database.db.prepare('SELECT COUNT(*) AS n FROM executions').get().n, 0)
})

test('two full matching lanes retain 100 identities and all history references at both input budgets', async t => {
  const f = await stressFixture(600, 0)
  t.after(() => f.close())
  const { service: s } = f
  const { inputs, control } = capturePrompts(s)
  control.omitReason = true
  for (const i of series(50, 0)) s.ledger.createTask({ objective: '发票 退款 汇率 ' + i,
    projectId: f.request.projectId, sourceKey: 'archive-' + i, acceptance: ['按时归档'] })
  const expected = (await s.readQuery('discover', f.request)).candidates
  for (const limit of [48000, 100000]) {
    s.config = { ...s.config, semanticRoutingEnabled: true, taskAssociationInputChars: limit, taskAssociationOutputChars: 12000 }
    const result = await s.operate({ ...f.request, action: 'route', intent: 'continue' })
    assert.equal(result.code, 'EXECUTION_TARGET_NOT_FOUND', JSON.stringify(result.discovery.association))
    const input = inputs.at(-1)
    const chars = JSON.stringify(input).length
    const minimum = minimumAssociationOutput(input)
    const history = input.candidates.slice(0, 50)
    const ledger = expandMatches(input).candidates.slice(50)
    t.diagnostic(JSON.stringify({ limit, chars, minimum, references: history.flatMap(row => row.matchedEvidence).length,
      firstExcerpts: history.filter(row => row.matchedEvidence[0].snippet).length, ledgerHits: ledger.filter(row => !row.isFallback).length }))
    assert(chars <= limit && minimum <= 12000)
    assert.equal(input.candidates.length, 100)
    assert.deepEqual(ids(input.candidates), ids(expected))
    for (const [i, row] of history.entries()) {
      assert.equal(row.entry.reason, 'text-match')
      assert.deepEqual(row.matchedEvidence.map(hit => hit.evidenceId), expected[i].matchedEvidence.map(hit => hit.evidenceId))
      assert(row.matchedEvidence[0].snippet?.includes('发票'))
    }
    for (const row of ledger) {
      assert.equal(row.entry.reason, 'ledger-text-match')
      assert.deepEqual(row.matchedTerms, ['发票','退款','汇率'])
      assert(!row.isFallback && !row.taskId && !row.sessionTaskId && !row.matchedEvidence)
    }
  }
})

test('quoted raw leads preserve their own hits and paging when history and ledger share a query', () =>
  runScope(async ({ rows, filters, discover }) => {
    rows.AD.publish(3, 'North Pier')
    rows.AD.publish(4, 'invoice rounding')
    const args = { ...filters, objective: '继续“North Pier”', limit: 1 }
    const page = await discover(query, args)
    const next = await discover(query, { ...args, offset: 1 })
    assert.deepEqual(page.coverage.supplementary[0].matchedTerms, ['invoice','rounding'])
    assert.equal(page.coverage.supplementaryHasMore, true)
    assert.equal(page.coverage.nextOffset, 1)
    assert.equal(next.coverage.supplementaryHasMore, false)
    assert.equal(next.coverage.nextOffset, null)
    const [lead] = next.coverage.supplementary
    assert.equal(lead.historyMessageId, 'AD-3')
    assert.deepEqual(lead.matchedTerms, [])
    assert.deepEqual(lead.missingTerms, ['invoice','rounding'])
    assert.deepEqual(lead.match.supplementalNames, ['north pier'])
    assert.equal(lead.match.extent, 'supplemental-name')
  }))

test('a disabled association selects the most similar target once for internal execution and replay', async t => {
  const { operate, inputs, s } = await ledger(t, { semanticRoutingEnabled: false })
  const args = { objective: 'alpha beta gamma delta', query: 'extra', worker: 'internal', requestId: 'no-model' }
  const { taskId } = s.ledger.createTask({ objective: args.objective + '!', acceptance: ['check'] })
  s.ledger.createTask({ objective: args.objective + ' extra', acceptance: ['check'] })
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await operate('execute', args)
    assert.equal(result.taskId, taskId)
  }
  const { executions } = businessRows(s)
  assert.deepEqual(executions.map(row => row.task_id), [taskId])
  assert.deepEqual(inputs, [])
})
