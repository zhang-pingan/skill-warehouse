/** Exercise the single-request association protocol and both routing entry points on isolated ledgers. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { allocateAssociationInput } from '../../lib/association-budget.js'
import { associationCandidateView } from '../../lib/execution-info.js'
import { minimumAssociationOutput } from '../../lib/task-association.js'
import { createFixture } from './fixture.js'
import { stressFixture } from './association-samples.js'

const size = input => JSON.stringify(input).length
const entry = { reason: 'text-match' }
const text = '退款 "￥"\n\\🚲'.repeat(120)
const base = { candidateId: '甲', sessionTaskId: '甲', sourceSystem: 'dsh', sessionId: '共享', state: 'open',
  historicalState: 'open', title: '退款检查', objective: '核对退款', summary: text, isFallback: false, entry,
  objectiveSimilarity: .6, matchedTerms: ['退款','发票'], missingTerms: ['税率'], match: { fields: { messages: ['退款','发票'] } },
  relevance: { rank: 1, expression: 'terms', queryWeight: 4 }, matchedEvidence: [text, text, '发票' + text].map((snippet, index) =>
    ({ evidenceId: '证据' + index, snippet, snippetTruncated: index === 0 })) }

test('association preserves distinct ledger/history identities, semantic fields and previews without ranking scores', () => {
  const original = structuredClone(base)
  const view = associationCandidateView(base)
  assert.equal(view.sessionTaskId, undefined)
  assert.equal(view.candidateId, base.sessionTaskId)
  assert.equal(view.isFallback, false)
  assert.equal(view.objectiveSimilarity, undefined)
  assert.deepEqual(view.relevance, { expression: 'terms' })
  for (const key of ['state','historicalState','entry','match','matchedTerms','missingTerms','summary','sessionId','sourceSystem','title','objective']) assert.deepEqual(view[key], base[key])
  assert.deepEqual(view.matchedEvidence.map(e => e.snippet), base.matchedEvidence.map(e => e.snippet))
  const linked = associationCandidateView({ ...base, candidateId: '账本', taskId: '账本' })
  assert.equal(linked.sessionTaskId, '甲')
  assert.equal(linked.taskId, undefined)
  const ambiguous = associationCandidateView({ ...base, entry: undefined, taskId: '其他' })
  assert.equal(ambiguous.sessionTaskId, '甲')
  assert.equal(ambiguous.taskId, '其他')
  assert.deepEqual(associationCandidateView({ candidateId: 'id', entry: {}, title: '', matchedEvidence: [], match: null,
    matchedTerms: [], missingTerms: [], summary: null, isFallback: false, state: 0 }), { candidateId: 'id', isFallback: false, state: 0 })
  assert.deepEqual(base, original)
})

test('actual UTF-16 budget includes escape costs, summaries, first previews, references and omission markers', () => {
  const row = associationCandidateView(base)
  const input = { objective: '继续甲，暂缓乙。' + text, projectId: '项目', namedAlternatives: [{ name: '甲', candidateIds: ['甲'] }, { name: '乙', candidateIds: ['乙'] }],
    candidates: [row, { ...row, candidateId: '乙', summary: '短' }, { candidateId: '无', isFallback: true },
      { candidateId: '概述', summary: text }, { candidateId: '原文', matchedEvidence: row.matchedEvidence }, { ...row, candidateId: '末' }] }
  const before = structuredClone(input)
  for (const n of [size(input), size(input) + 1]) assert.equal(allocateAssociationInput(input, n), input)
  const minimum = size(allocateAssociationInput(input, 1))
  assert(minimum > 1)
  for (const n of [minimum, minimum + 1, minimum + 75, minimum + 1500, size(input) - 1]) {
    const data = allocateAssociationInput(input, n)
    assert(size(data) <= n)
    assert.equal(data.objective, input.objective)
    assert.deepEqual(data.namedAlternatives, input.namedAlternatives)
    for (const [i, item] of data.candidates.entries()) {
      const old = input.candidates[i]
      assert.equal(old.candidateId, item.candidateId)
      assert.equal(!!item.budget?.summary, old.summary !== item.summary)
      if (item.summary) assert(item.summary.isWellFormed() && old.summary.startsWith(item.summary))
      const hits = item.matchedEvidence ?? []
      assert.equal(hits.length, old.matchedEvidence?.length ?? 0)
      assert.equal(hits.filter(hit => !hit.snippet).length, item.budget?.omitted ?? 0)
      for (const [j, hit] of hits.entries()) {
        const source = old.matchedEvidence[j]
        assert.equal(hit.evidenceId, source.evidenceId)
        assert.equal(hit.truncated, source.truncated)
        if (hit.snippet) {
          assert(hit.snippet.isWellFormed() && source.snippet.startsWith(hit.snippet))
          assert.equal(!!item.budget?.shortened?.includes(j), hit.snippet !== source.snippet)
        }
      }
      if (n >= minimum + 1500) {
        if (old.summary) assert(item.summary)
        if (old.matchedEvidence) assert(hits[0].snippet)
      }
    }
    assert.deepEqual(data.candidates[2], input.candidates[2])
  }
  const partial = allocateAssociationInput(input, minimum + 1500)
  assert.equal(partial.candidates[1].summary, '短')
  assert(partial.candidates[0].matchedEvidence[2].snippet.startsWith('发票'))
  assert.deepEqual(input, before)
})

test('hidden terms in the first excerpt do not displace complementary evidence', () => {
  const input = { candidates: [{ candidateId: 'test', matchedTerms: ['甲乙','丙丁'], matchedEvidence:
    ['甲乙' + '水'.repeat(500) + '丙丁', '甲乙' + '水'.repeat(500), '丙丁' + '水'.repeat(500)].map((snippet, i) => ({ snippet, evidenceId: String(i), truncated: true })) }] }
  const [a,b,c] = allocateAssociationInput(input, 440).candidates[0].matchedEvidence
  assert(!a.snippet.includes('丙丁'))
  assert(c.snippet.startsWith('丙丁'))
  assert(!b.snippet || b.snippet.length < c.snippet.length)
})

test('both configured limits keep first and last candidates with independent high-hit and ledger lanes', async t => {
  for (const ledger of [0, 50]) {
    const f = await stressFixture(600, ledger)
    t.after(() => f.close())
    const rows = (await f.service.readQuery('discover', f.request)).candidates
    const source = { ...f.request, candidates: rows.map(associationCandidateView) }
    for (const limit of [48000, 100000]) {
      const data = allocateAssociationInput(source, limit)
      assert(size(data) <= limit)
      assert.equal(data.candidates.length, 50 + ledger)
      assert.deepEqual(data.candidates.map(row => row.candidateId), rows.map(row => row.candidateId))
      const hits = data.candidates.filter(row => !row.isFallback)
      assert.equal(hits.length, 50)
      assert(hits.every(row => row.summary && row.matchedEvidence[0].snippet && row.matchedEvidence.length === 3))
      assert(minimumAssociationOutput(data) <= 12000)
    }
  }
})

async function setup(t, count = 0) {
  const sessions = [], sessionTasks = []
  for (let i = 0; i < count; i++) {
    const id = 's' + i
    const title = i === 4 ? '仓储审计' : '汇率核对' + i
    const messages = [i === 4 ? '储位' : '汇率', i === 4 ? '入仓' : '退款'].map((term, j) =>
      ({ id: id + j, text: term + '甲'.repeat(330), role: 'user', createdAt: '2026-10-01T00:00:00Z' }))
    sessions.push({ id, title, messages })
    sessionTasks.push({ id: 'h' + i, sessionId: id, title, objective: title, summary: '乙'.repeat(2000), status: 'open', sourceMessageIds: messages.map(m => m.id) })
  }
  const f = await createFixture({ datasetId: 'budget', families: [{ id: 'p', sessions, sessionTasks, memories: [] }] })
  t.after(() => f.close())
  const s = f.service
  const calls = []
  const answers = { render: () => '{}' }
  s.context = { sessionController: {}, subagents: { startActivation() { throw new Error('Worker dispatch forbidden') } } }
  s.analysisRuns.context = {
    agents: { create: async () => ({ agent: {}, dispose() {} }) }, agentPresets: { mount() {} },
    subagents: { startActivation: async spec => {
      const input = JSON.parse(spec.prompt[0].text.split('\n').at(-1))
      calls.push(input)
      const value = answers.render(input)
      return { result: value instanceof Error ? Promise.reject(value) : Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: value }] }), dispose() {} }
    } }, sessionPersistence: { flush() {} },
  }
  const args = { objective: '继续核对退款汇率', query: '退款 汇率', intent: 'continue', worker: 'internal',
    ...(count ? { projectId: f.maps.projects.get('p'), sourceSystem: 'dsh' } : {}) }
  const check = () => {
    for (const table of ['executions','outbox','execution_sessions','task_sources']) assert.equal(s.database.db.prepare('SELECT count(*) n FROM ' + table).get().n, 0)
  }
  return { f, s, args, calls, answers, check }
}

test('preflight uses exact input and shortest legal output, recording failures without calling or dispatching', async t => {
  const { s, args, calls, answers, check } = await setup(t)
  const task = s.ledger.createTask({ objective: '其他事项', acceptance: ['收据'] })
  const value = { candidates: [{ candidateId: task.taskId, compatible: false, confidence: 0 }] }
  answers.render = () => JSON.stringify(value)
  await s.semanticCandidates(args)
  const n = size(calls[0])
  assert.equal(minimumAssociationOutput(calls[0]), size(value))
  for (const key of ['taskAssociationInputChars','taskAssociationOutputChars']) for (const delta of [1, 0, -1]) {
    const input = key === 'taskAssociationInputChars'
    const limit = (input ? n : size(value)) + delta
    s.config = { ...s.config, taskAssociationInputChars: 48000, taskAssociationOutputChars: 12000, [key]: limit }
    for (const action of ['route','execute']) {
      const count = calls.length
      const result = await s.operate({ ...args, action })
      const { failure, status } = result.discovery.association
      assert.equal(calls.length - count, delta < 0 ? 0 : 1)
      if (delta < 0) {
        assert.equal(failure.reason, input ? 'input-limit' : 'output-limit')
        assert.equal(failure.modelCalled, false)
        assert.equal(failure.stage, 'preflight')
        assert.equal(failure.actualChars ?? failure.minimumChars, limit + 1)
        assert.equal(failure.limit, limit)
        assert.equal(failure.candidateCount, 1)
        assert.equal(result.code, input ? 'EXECUTION_ASSOCIATION_FAILED' : 'EXECUTION_ASSOCIATION_INVALID')
        assert.equal(result.decision.next.at(-1).action, 'refine-query-or-verify-id')
        assert.equal(s.analysisRuns.list('task-association', 50).some(r => !r.sessionId && r.failure?.reason === failure.reason), true)
        assert(!result.reason.includes('连接'))
        assert.equal((await s.operate(result.decision.next[0].request)).taskId, task.taskId)
      } else {
        assert.equal(status, 'complete')
        assert.equal(result.discovery.candidates[0].reason, null)
      }
    }
  }
  check()
})

test('actual output includes whitespace and escaping, while timeouts, setup, malformed and provider failures stay distinct', async t => {
  const { s, args, calls, answers, check } = await setup(t)
  const task = s.ledger.createTask({ objective: '其他事项', acceptance: ['收据'] })
  const out = '  ' + JSON.stringify({ candidates: [{ candidateId: task.taskId, compatible: false, confidence: 0, reason: text }] }) + '\n'
  answers.render = () => out
  for (const delta of [-1, 0, 1]) for (const action of ['route', 'execute']) {
    s.config = { ...s.config, taskAssociationOutputChars: out.length + delta }
    const result = await s.operate({ ...args, action })
    if (delta < 0) {
      const failure = result.discovery.association.failure
      assert.equal(failure.modelCalled, true)
      assert.equal(failure.stage, 'response')
      assert.equal(failure.actualChars, out.length)
      assert.equal(failure.limit, out.length - 1)
      assert.equal(failure.reason, 'output-limit')
    } else assert.equal(result.discovery.candidates[0].reason, text.slice(0, 500))
  }
  for (const [outcome, cause, actionName] of [['{}', 'invalid-response','inspect-association-response'], ['{', 'invalid-response','inspect-association-response'],
    ['', 'invalid-response','inspect-association-response'], [new DOMException('timed out', 'TimeoutError'),'timeout','check-association-timeout'],
    [new Error('disconnected'),'model-failure','check-model-and-connection']]) {
    answers.render = () => outcome
    for (const action of ['route','execute']) {
      const count = calls.length
      const result = await s.operate({ ...args, action })
      assert.equal(result.discovery.association.failure.reason, cause)
      assert.equal(result.discovery.association.failure.modelCalled, true)
      assert.equal(result.decision.next.at(-1).action, actionName)
      assert.equal(calls.length, count + 1)
    }
  }
  s.context.agentDefaultModel = { currentSelection() { throw new Error('no selection') } }
  const setupError = await s.semanticCandidates(args)
  assert.equal(setupError.association.failure.modelCalled, false)
  assert.equal(setupError.association.failure.reason, 'model-failure')
  delete s.context.agentDefaultModel
  s.analysisRuns.context = {}
  const failed = await s.semanticCandidates(args)
  assert.equal(failed.association.failure.modelCalled, false)
  assert.equal(failed.association.failure.stage, 'setup')
  check()
})

function judgments(input) {
  return input.candidates.map(({ candidateId, budget }) => ({ candidateId, compatible: candidateId === 'h0',
    confidence: candidateId === 'h0' ? .98 : .01, ...(candidateId === 'h0' ? { reason: '退款凭据一致' } : {}),
    ...(budget ? { evidenceSufficient: true } : {}) }))
}

test('one uncertain exclusion beyond the displayed top three blocks both entry points and supplies executable scoped reads', async t => {
  const { s, args, answers, calls, check } = await setup(t, 5)
  s.config = { ...s.config, taskAssociationInputChars: 4600 }
  for (const id of ['h0','h3','h4']) {
    answers.render = input => JSON.stringify({ candidates: judgments(input).map(item => item.candidateId !== id ? item
      : { ...item, evidenceSufficient: false, reason: '核对未展示的支付日' }) })
    for (const action of ['route','execute']) {
      const start = calls.length
      const result = await s.operate({ ...args, action })
      assert.equal(calls.length, start + 1)
      const supplied = calls.at(-1)
      assert(supplied.candidates.every(row => row.budget))
      assert(supplied.candidates.find(row => row.candidateId === 'h4').isFallback)
      assert.equal(result.code, 'EXECUTION_ASSOCIATION_INSUFFICIENT')
      assert.equal(result.decision.action, 'blocked')
      assert.deepEqual(result.discovery.association.candidateIds, [id])
      const reads = result.decision.next.filter(step => step.request)
      assert.equal(reads.length, id === 'h4' ? 1 : 3)
      for (const { request } of reads) {
        assert.equal(request.sessionTaskId, id)
        assert.equal(request.projectId, args.projectId)
        assert.equal(request.sourceSystem, args.sourceSystem)
        const source = await s.operate(request)
        assert(source.content)
      }
      assert.equal(result.decision.next.at(-1).action, 'verify-id-or-clarify')
    }
  }
  answers.render = input => JSON.stringify({ candidates: judgments(input) })
  const result = await s.operate({ ...args, action: 'route' })
  assert.equal(result.target.sessionTaskId, 'h0')
  assert.equal(result.discovery.candidates[1].reason, null)
  const before = calls.length
  const explicit = await s.operate({ ...args, action: 'route', sessionTaskId: 'h3' })
  assert.equal(explicit.target.sessionTaskId, 'h3')
  assert.equal(calls.length, before)
  check()
})

test('response rejects partial identity, score, reason and sufficiency failures even outside the leading candidate', async t => {
  const { s, args, answers, check } = await setup(t, 5)
  s.config = { ...s.config, taskAssociationInputChars: 4600 }
  for (const [code, change] of [
    ['incomplete', list => list.pop()], ['unknown-id', list => list[1].candidateId = 'unknown'],
    ['duplicate-id', list => list[1].candidateId = list[0].candidateId], ['missing-id', list => delete list[1].candidateId],
    ['invalid-evidenceSufficient', list => delete list[4].evidenceSufficient], ['invalid-evidenceSufficient', list => list[1].evidenceSufficient = 'true'],
    ['invalid-assessment', list => list[1].compatible = 1], ['invalid-assessment', list => list[2].confidence = 1.1],
    ['invalid-assessment', list => list[2].confidence = -1], ['invalid-assessment', list => list[2].confidence = null],
    ['invalid-reason', list => delete list.find(item => item.compatible).reason], ['invalid-reason', list => list[4].reason = null],
    ['invalid-reason', list => list[3].reason = '   '], ['invalid-reason', list => list[4].evidenceSufficient = false],
  ]) {
    answers.render = input => {
      const candidates = judgments(input)
      change(candidates)
      return JSON.stringify({ candidates })
    }
    for (const action of ['route','execute']) {
      const result = await s.operate({ ...args, action })
      assert.equal(result.code, 'EXECUTION_ASSOCIATION_INVALID')
      assert.equal(result.discovery.association.failure.code, code)
      assert.equal(result.discovery.candidates[0].associationConfidence, null)
    }
  }
  check()
})

test('an explicitly deferred alternative requires a reason even when incompatible, and the choice remains mandatory', async t => {
  const { s, args, answers, calls, check } = await setup(t, 2)
  const objective = '继续“汇率核对0”，“汇率核对1”先放着。'
  const taskSelection = { kind: 'use_scoring', candidateIds: [] }
  for (const mode of ['missing-reason','missing-selection','valid']) {
    answers.render = input => JSON.stringify({ ...(mode === 'missing-selection' ? {} : { taskSelection }),
      candidates: judgments(input).map(item => item.compatible || mode === 'missing-reason' ? item : { ...item, reason: '用户明确暂缓' }) })
    const result = await s.operate({ ...args, objective, action: 'route' })
    assert.equal(calls.at(-1).objective, objective)
    assert.deepEqual(calls.at(-1).namedAlternatives.map(row => row.candidateIds), [['h0'],['h1']])
    if (mode === 'valid') assert.equal(result.target.sessionTaskId, 'h0')
    else assert.equal(result.discovery.association.failure.code, mode === 'missing-reason' ? 'invalid-reason' : 'invalid-taskSelection')
  }
  check()
})

test('discovery with missing, inconsistent or duplicated identities never reaches either model or dispatch', async t => {
  const { s, args, calls, check } = await setup(t, 2)
  const read = s.readQuery.bind(s)
  for (const mutate of [
    rows => delete rows[0].candidateId, rows => delete rows[0].sessionTaskId, rows => delete rows[0].sessionId,
    rows => delete rows[0].sourceSystem, rows => delete rows[0].matchedEvidence[0].evidenceId,
    rows => rows[1] = rows[0], rows => rows[0].candidateId = 'different',
  ]) {
    s.readQuery = async (kind, ...params) => {
      const data = await read(kind, ...params)
      if (kind === 'discover') mutate(data.candidates)
      return data
    }
    for (const action of ['route','execute']) {
      const result = await s.operate({ ...args, action })
      assert.equal(result.discovery.association.failure.reason, 'invalid-identity')
      assert.equal(result.discovery.association.failure.modelCalled, false)
      assert.equal(result.decision.next.at(-1).action, 'verify-original-identity')
    }
  }
  assert.equal(calls.length, 0)
  check()
})

test('an original preview cut does not require a sufficiency flag and equally strong readings still need clarification', async t => {
  const { s, args, answers, calls, check } = await setup(t, 2)
  answers.render = input => JSON.stringify({ candidates: input.candidates.map(({ candidateId }) =>
    ({ candidateId, compatible: true, confidence: .97, reason: '两个核对目标都相符' })) })
  for (const action of ['route','execute']) {
    const result = await s.operate({ ...args, action })
    assert(calls.at(-1).candidates.every(row => !row.budget && row.matchedEvidence.some(hit => hit.truncated)))
    assert.equal(result.decision.action, 'clarify')
    assert.equal(result.discovery.association.status, 'complete')
    assert.equal(result.decision.next[0].candidateIds.length, 2)
  }
  check()
})

test('minimum output includes escaped identities, both named reasons, sufficiency and the shortest valid selection', async t => {
  const { s, args, answers, calls, check } = await setup(t, 2)
  const objective = '继续“汇率核对0”，“汇率核对1”先放着。'
  s.config = { ...s.config, taskAssociationInputChars: 2400 }
  const shortest = input => ({ candidates: input.candidates.map(({ candidateId }) =>
    ({ candidateId, compatible: true, confidence: 0, reason: 'x', evidenceSufficient: true })),
    taskSelection: { kind: 'use_scoring', candidateIds: [] } })
  answers.render = input => JSON.stringify(shortest(input))
  const initial = await s.semanticCandidates({ ...args, objective })
  assert.equal(initial.association.status, 'complete')
  const input = calls[0]
  assert(input.candidates.every(row => row.budget))
  const minimum = size(shortest(input))
  assert.equal(minimumAssociationOutput(input), minimum)
  const escaped = structuredClone(input)
  escaped.candidates[0].candidateId = escaped.namedAlternatives[0].candidateIds[0] = '"\\\n🚲'
  assert.equal(minimumAssociationOutput(escaped), size(shortest(escaped)))
  s.config = { ...s.config, taskAssociationOutputChars: minimum - 1 }
  const blocked = await s.semanticCandidates({ ...args, objective })
  assert.equal(blocked.association.failure.minimumChars, minimum)
  assert.equal(calls.length, 1)
  check()
})

test('a scoped ledger lead retains its project and reopens through the filtered tool', async t => {
  const { s, args, check } = await setup(t, 1)
  const projectId = s.ledger.upsertProject({ name: 'ledger only', canonicalPath: s.config.dataDir + '/accounts' }).projectId
  const { taskId } = s.ledger.createTask({ objective: '检查汇率', projectId, acceptance: ['收据'] })
  s.config = { ...s.config, taskAssociationInputChars: 1 }
  const result = await s.operate({ action: 'route', query: 'xxx', objective: args.objective, projectId,
    offset: 0, limit: 1 })
  const ledger = result.discovery.candidates.find(row => row.taskId === taskId)
  assert(ledger)
  const read = result.decision.next.find(step => step.request?.action === 'memory_get')
  assert.equal(read.request.projectId, projectId)
  assert.equal((await s.operate(read.request)).taskId, taskId)
  check()
})
