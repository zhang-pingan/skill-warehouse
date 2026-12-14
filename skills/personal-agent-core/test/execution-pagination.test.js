/** Isolated execution discovery regressions with published synthetic history and simulated workers. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveConfig } from '../lib/config.js'
import { PersonalAgentService } from '../lib/service.js'

const targetName = '确认蓝杉发布窗口'
const nextRequest = result => result.decision.next.find(item => item.kind === 'search-candidates')?.request
const candidateIds = discovery => discovery.candidates.map(candidate => candidate.candidateId)
const counts = service => Object.fromEntries(['tasks', 'executions', 'outbox', 'execution_sessions', 'task_sources']
  .map(table => [table, service.database.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]))
const operate = (service, args) => service.operate(args, { codexMutationAuthority: true })

async function fixture(t, semanticRoutingEnabled) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pac-pagination-')))
  let service
  t.after(async () => {
    try { await service?.dispose() }
    finally { rmSync(root, { recursive: true, force: true }) }
  })
  service = new PersonalAgentService(resolveConfig({
    dataDir: path.join(root, 'data'), codexHome: path.join(root, 'codex'), wechatLockDir: path.join(root, 'locks'),
    allowedWorkspaceRoots: [root], historySyncOnStart: false, memoryExtractionEnabled: false, inboxRetryEnabled: false,
    historyRead: true, codexWorkerEnabled: true, defaultWorkerPriority: 'codex', routeCandidateLimit: 100,
    semanticRoutingEnabled,
  }, {}))
  await service.initialize()
  const calls = [], associations = []
  service.context = { sessionController: {}, subagents: { startActivation() { throw new Error('Unexpected subagent dispatch') } } }
  service.analysisRuns.run = async ({ input }) => {
    associations.push(input)
    return { sessionId: 'fixture-association', value: { candidates: input.candidates.map(candidate => ({
      candidateId: candidate.candidateId, compatible: candidate.title === targetName,
      confidence: candidate.title === targetName ? 0.99 : 0.02, reason: 'Synthetic association',
    })) } }
  }
  const adapter = { initialized: true, connectionEpoch: 1, adapterInstanceId: 'pagination-fixture', close: async () => {},
    request: async (method, params) => {
      calls.push({ method, params })
      if (method === 'thread/read') return { thread: { id: params.threadId, cwd: root, turns: [] } }
      if (method === 'thread/resume') return { cwd: root, runtimeWorkspaceRoots: [root], thread: { id: params.threadId, cwd: root, status: { type: 'idle' } } }
      if (method === 'thread/start') return { cwd: root, runtimeWorkspaceRoots: [root], thread: { id: 'new-worker', cwd: root } }
      if (method === 'turn/start') return { thread: { id: params.threadId }, turn: { id: 'fixture-turn', status: 'inProgress' } }
      throw new Error(`Unexpected native request: ${method}`)
    } }
  service.adapter = adapter
  service.dispatcher.adapter = adapter
  service.approvals.adapter = adapter
  for (const flag of ['codex.daemon.connect', 'codex.new_thread.execute', 'routing.resume']) service.flags.set(flag, true)
  const projects = new Map()
  const publish = rows => service.database.transaction(() => {
    for (const [index, row] of rows.entries()) {
      const { id, title, goal = title, text = '蓝杉发布窗口', system = 'codex', project = 'current', sessionId = `session-${id}`, sourceOrder = 1 } = row
      const cwd = path.join(root, project)
      if (!projects.has(project)) {
        mkdirSync(cwd, { recursive: true })
        projects.set(project, service.ledger.upsertProject({ name: project, canonicalPath: cwd }).projectId)
      }
      const date = new Date(Date.UTC(2026, 10, 1) - index * 86400000).toISOString()
      const ref = service.ledger.upsertSession({ system, externalId: sessionId, cwd, sourceKind: system === 'codex' ? 'app_server_thread' : 'session', durability: 'durable' })
      const source = { sessionRefId: ref.sessionRefId, sourceSystem: system, sourceKind: 'message',
        sourceUri: `synthetic://${id}`, sourceLocator: `message:${sourceOrder}`, sourceIdentity: id,
        authorRole: 'user', occurredAt: date, text, queueExtraction: false }
      const evidence = service.ledger.ingestSource(source)
      const db = service.database.db
      db.prepare('INSERT INTO history_sessions(session_ref_id,title,revision,published_revision,scan_complete,updated_at) VALUES(?,?,1,1,1,?) ON CONFLICT(session_ref_id) DO NOTHING')
        .run(ref.sessionRefId, title, date)
      db.prepare("INSERT INTO history_messages(message_id,session_ref_id,source_json,content_hash,occurred_at,source_order,ownership,evidence_id) VALUES(?,?,?,?,?,?,'assigned',?)")
        .run(`message-${id}`, ref.sessionRefId, JSON.stringify(source), evidence.contentHash, date, sourceOrder, evidence.evidenceId)
      db.prepare("INSERT INTO session_tasks(session_task_id,session_ref_id,title,goal,summary,state,first_activity_at,last_activity_at,context_version,extracted_version) VALUES(?,?,?,?,'','open',?,?,?,?)")
        .run(id, ref.sessionRefId, title, goal, date, date, `version-${id}`, `version-${id}`)
      db.prepare('INSERT INTO session_task_messages(session_task_id,message_id) VALUES(?,?)').run(id, `message-${id}`)
    }
  })
  return { service, root, calls, associations, publish, projects }
}

function assertBlocked(result, code) {
  assert.equal(result.code, code, JSON.stringify({ decision: result.decision, targetId: result.target?.candidateId, threadId: result.threadId }))
  assert.equal(result.blocked, true)
  assert.equal(result.continuing, undefined)
  assert.equal(result.target, null)
  assert.match(result.reason, /taskId.*sessionTaskId/u)
}

const sharedSessionTasks = [
  { id: 'november-invoices', title: '汇总十一月发票', sessionId: 'shared-session', sourceOrder: 1 },
  { id: 'september-bills', title: '核对九月账单', sessionId: 'shared-session', sourceOrder: 2 },
]
const sharedSessionRequest = { sourceSystem: 'codex', sessionId: 'shared-session', objective: '继续处理账单', intent: 'continue', mutatesWorkspace: false }

for (const action of ['route', 'execute']) {
  test(`a complete shared-session page requires a historical task choice (${action})`, async t => {
    const { service, calls, associations, publish } = await fixture(t, true)
    publish(sharedSessionTasks)
    const before = counts(service)
    const result = await operate(service, { ...sharedSessionRequest, action, limit: 2, offset: 0 })
    assert.equal(result.code, 'EXECUTION_TARGET_AMBIGUOUS')
    assert.equal(result.clarificationRequired, true)
    assert.deepEqual(result.candidates.map(candidate => candidate.sessionTaskId), ['november-invoices', 'september-bills'])
    assert.ok(result.candidates.every(candidate => candidate.sessionId === 'shared-session'))
    assert.equal(result.coverage.candidateRangeComplete, true)
    assert.equal(result.coverage.nextOffset, null)
    assert.equal(result.decision.explicitTarget, true)
    assert.deepEqual(counts(service), before)
    assert.deepEqual(calls, [])
    assert.deepEqual(associations, [])
  })

  for (const [offset, taskId] of [[0, 'november-invoices'], [1, 'september-bills'], [2, null]]) {
    test(`an incomplete shared-session page cannot dispatch, including native fallback (offset=${offset}, ${action})`, async t => {
      const { service, calls, associations, publish } = await fixture(t, true)
      publish(sharedSessionTasks)
      const before = counts(service)
      const result = await operate(service, { ...sharedSessionRequest, action, limit: 1, offset })
      assertBlocked(result, 'EXECUTION_DISCOVERY_INCOMPLETE')
      assert.equal(result.coverage.offset, offset)
      assert.equal(result.coverage.candidateRangeComplete, false)
      assert.equal(result.coverage.truncated, offset === 0)
      assert.equal(result.coverage.nextOffset, offset === 0 ? 1 : null)
      assert.deepEqual(result.discovery.candidates.map(candidate => candidate.sessionTaskId), [taskId])
      assert.equal(result.discovery.candidates[0].sessionId, 'shared-session')
      assert.equal(nextRequest(result)?.action, offset === 0 ? 'route' : undefined)
      assert.equal(result.decision.explicitTarget, true)
      assert.deepEqual(counts(service), before)
      assert.deepEqual(calls, [])
      assert.deepEqual(associations, [])
    })
  }

  test(`an explicit historical task selects the requested work in a shared-session (${action})`, async t => {
    const { service, calls, associations, publish } = await fixture(t, true)
    publish(sharedSessionTasks)
    const result = await operate(service, { ...sharedSessionRequest, action, sessionTaskId: 'september-bills', limit: 1, offset: 0 })
    assert.equal(result.blocked, undefined)
    assert.equal(action === 'route' ? result.target.sessionId : result.threadId, 'shared-session')
    if (action === 'route') {
      assert.equal(result.continuing, true)
      assert.equal(result.target.sessionTaskId, 'september-bills')
      assert.equal(result.coverage.candidateRangeComplete, true)
    } else {
      assert.deepEqual(service.database.db.prepare('SELECT source_key FROM task_sources').all().map(row => row.source_key), ['history:september-bills'])
    }
    assert.equal(counts(service).tasks, action === 'execute' ? 1 : 0)
    assert.equal(calls.filter(call => call.method === 'turn/start').length, action === 'execute' ? 1 : 0)
    assert.equal(calls.some(call => call.method === 'thread/start'), false)
    assert.deepEqual(associations, [])
  })

  test(`an unimported native session still continues from a complete first page (${action})`, async t => {
    const { service, calls, associations } = await fixture(t, true)
    const result = await operate(service, { ...sharedSessionRequest, action, limit: 1, offset: 0 })
    assert.equal(result.blocked, undefined)
    assert.equal(action === 'route' ? result.target.sessionId : result.threadId, 'shared-session')
    if (action === 'route') {
      assert.equal(result.continuing, true)
      assert.equal(result.target.sessionTaskId ?? null, null)
      assert.equal(result.coverage.candidateRangeComplete, true)
    }
    assert.equal(service.database.db.prepare('SELECT COUNT(*) AS n FROM session_tasks').get().n, 0)
    assert.equal(counts(service).tasks, action === 'execute' ? 1 : 0)
    assert.equal(calls.filter(call => call.method === 'turn/start').length, action === 'execute' ? 1 : 0)
    assert.equal(calls.some(call => call.method === 'thread/start'), false)
    assert.deepEqual(associations, [])
  })

  test(`a session with a single historical task still continues from its complete page (${action})`, async t => {
    const { service, calls, associations, publish } = await fixture(t, true)
    publish([sharedSessionTasks[1]])
    const result = await operate(service, { ...sharedSessionRequest, action, limit: 1, offset: 0 })
    assert.equal(result.blocked, undefined)
    assert.equal(action === 'route' ? result.target.sessionId : result.threadId, 'shared-session')
    if (action === 'route') {
      assert.equal(result.continuing, true)
      assert.equal(result.target.sessionTaskId, 'september-bills')
      assert.equal(result.coverage.candidateRangeComplete, true)
      assert.equal(result.coverage.truncated, false)
    } else {
      assert.deepEqual(service.database.db.prepare('SELECT source_key FROM task_sources').all().map(row => row.source_key), ['history:september-bills'])
    }
    assert.equal(counts(service).tasks, action === 'execute' ? 1 : 0)
    assert.equal(calls.filter(call => call.method === 'turn/start').length, action === 'execute' ? 1 : 0)
    assert.equal(calls.some(call => call.method === 'thread/start'), false)
    assert.deepEqual(associations, [])
  })
}

for (const semantic of [false, true]) for (const action of ['route', 'execute']) {
  const label = `${action}, semantic=${semantic}`

  test(`same-name tasks on the first and last pages require an explicit target (${label})`, async t => {
    const { service, calls, associations, publish } = await fixture(t, semantic)
    publish(Array.from({ length: 51 }, (_, index) => ({ id: `history-${index + 1}`,
      title: index === 0 || index === 50 ? targetName : `第${index}次检查蓝杉发布窗口归档` })))
    const request = { action, query: '蓝杉发布窗口', objective: targetName, intent: 'continue', limit: 50 }
    const before = counts(service)
    const first = await operate(service, request)
    assertBlocked(first, 'EXECUTION_DISCOVERY_INCOMPLETE')
    assert.equal(first.coverage.truncated, true)
    const next = nextRequest(first)
    assert.equal(next.action, 'route')
    assert.equal(next.offset, 50)
    const last = await operate(service, { ...next, action })
    assertBlocked(last, 'EXECUTION_DISCOVERY_INCOMPLETE')
    assert.equal(last.discovery.candidates[0].sessionTaskId, 'history-51')
    assert.equal(first.coverage.candidateRangeComplete, false)
    assert.equal(last.coverage.candidateRangeComplete, false)
    assert.equal(last.coverage.truncated, false)
    assert.equal(last.coverage.nextOffset, null)
    assert.equal(nextRequest(last), undefined)
    const all = await operate(service, { ...request, limit: 100 })
    assert.equal(all.code, 'EXECUTION_TARGET_AMBIGUOUS')
    assert.equal(all.clarificationRequired, true)
    assert.deepEqual(all.candidates.map(candidate => candidate.sessionTaskId), ['history-1', 'history-51'])
    assert.equal(all.coverage.candidateRangeComplete, true)
    assert.deepEqual(counts(service), before)
    assert.deepEqual(calls, [])
    assert.equal(associations.length, semantic ? 3 : 0)
  })

  test(`a direct nonzero offset cannot use page-local confidence (${label})`, async t => {
    const { service, calls, publish } = await fixture(t, semantic)
    publish([{ id: 'recent', title: '第1次检查蓝杉发布窗口归档' }, { id: 'selected', title: targetName }])
    const before = counts(service)
    for (const intent of ['continue', 'new']) {
      const result = await operate(service, { action, query: '蓝杉发布窗口', objective: targetName, intent, offset: 1, limit: 50 })
      assertBlocked(result, 'EXECUTION_DISCOVERY_INCOMPLETE')
      assert.equal(result.discovery.candidates[0].sessionTaskId, 'selected')
      assert.equal(result.coverage.candidateRangeComplete, false)
      assert.equal(result.decision.exactNameVerified, false)
      assert.equal(result.coverage.nextOffset, null)
      assert.deepEqual(counts(service), before)
      assert.deepEqual(calls, [])
    }
  })

  test(`unmatched or empty later pages never allocate a replacement worker (${label})`, async t => {
    const { service, calls, publish } = await fixture(t, semantic)
    publish(Array.from({ length: 51 }, (_, index) => ({ id: `unrelated-${index}`, title: `蓝杉归档${index}` })))
    const before = counts(service)
    for (const offset of [50, 100]) for (const intentArgs of [{}, { intent: 'continue' }, { sessionAction: 'continue' }, { newTask: true, worker: 'internal', mutatesWorkspace: false }]) {
      const result = await operate(service, { action, query: '蓝杉发布窗口', objective: '核对紫藤园秋游计划', offset, limit: 50, ...intentArgs })
      assertBlocked(result, intentArgs.intent === 'continue' || intentArgs.sessionAction === 'continue' ? 'EXECUTION_TARGET_NOT_FOUND' : 'EXECUTION_DISCOVERY_INCOMPLETE')
      assert.equal(result.coverage.candidateRangeComplete, false)
      assert.equal(result.coverage.truncated, false)
      assert.equal(result.coverage.nextOffset, null)
      assert.equal(nextRequest(result), undefined)
      assert.equal(result.discovery.candidateCount, offset === 50 ? 1 : 0)
      assert.deepEqual(counts(service), before)
      assert.deepEqual(calls, [])
    }
  })

  test(`a complete first page still continues its sole matching target (${label})`, async t => {
    const { service, calls, publish } = await fixture(t, semantic)
    publish([{ id: 'selected', title: targetName }, { id: 'other', title: '整理资料' }])
    const result = await operate(service, { action, query: '蓝杉发布窗口', objective: targetName, limit: 50, mutatesWorkspace: false })
    if (action === 'route') {
      assert.equal(result.decision.action, 'continue')
      assert.equal(result.target.sessionTaskId, 'selected')
      assert.equal(result.coverage.candidateRangeComplete, true)
      assert.equal(result.coverage.truncated, false)
      assert.equal(result.coverage.nextOffset, null)
      assert.equal(counts(service).executions, 0)
    } else {
      assert.equal(result.threadId, 'session-selected')
      assert.equal(counts(service).executions, 2)
    }
    assert.equal(calls.filter(call => call.method === 'turn/start').length, action === 'execute' ? 1 : 0)
  })

  for (const identity of ['taskId', 'sessionTaskId']) test(`explicit ${identity} still locates its task (${label})`, async t => {
    const { service, calls, associations, publish } = await fixture(t, semantic)
    publish([{ id: 'selected', title: targetName }])
    const historical = service.database.db.prepare('SELECT * FROM session_tasks WHERE session_task_id=?').get('selected')
    const task = service.ledger.createTask({ objective: targetName, acceptance: ['Verify'] })
    service.ledger.attachTaskSession(task.taskId, historical.session_ref_id, { relation: 'executor' })
    service.database.db.prepare('INSERT INTO task_sources VALUES(?,?,?,?,?,?,?)')
      .run('history:selected', task.taskId, historical.session_ref_id, 'selected', historical.context_version, '[]', '2026-11-01T00:00:00.000Z')
    const result = await operate(service, { action, objective: '继续核查', [identity]: identity === 'taskId' ? task.taskId : 'selected', mutatesWorkspace: false })
    if (action === 'route') assert.equal(result.decision.action, 'continue')
    assert.equal(action === 'route' ? result.target.taskId : result.taskId, task.taskId)
    assert.equal(action === 'route' ? result.target.sessionId : result.threadId, 'session-selected')
    assert.deepEqual(associations, [])
    assert.equal(counts(service).tasks, 1)
    assert.equal(calls.filter(call => call.method === 'turn/start').length, action === 'execute' ? 1 : 0)
  })

  test(`explicitly new work remains possible after a text discovery page (${label})`, async t => {
    const { service, root, calls, publish } = await fixture(t, semantic)
    publish([{ id: 'other', title: '整理资料' }])
    const result = await operate(service, { action, query: '紫藤园', objective: '安排紫藤园秋游计划', intent: 'new', offset: 1,
      workspacePath: root, mutatesWorkspace: false })
    if (action === 'route') assert.equal(result.decision.action, 'new-session')
    assert.equal(result.blocked, undefined)
    assert.equal(counts(service).tasks, action === 'execute' ? 1 : 0)
    assert.equal(calls.filter(call => call.method === 'thread/start').length, action === 'execute' ? 1 : 0)
  })
}

for (const action of ['route', 'execute']) test(`the first batch retains full-scope single-name verification (${action})`, async t => {
  const { service, calls, publish } = await fixture(t, true)
  publish(Array.from({ length: 51 }, (_, index) => ({ id: `unique-${index}`,
    title: index === 0 ? targetName : `第${index}次蓝杉发布窗口归档` })))
  const result = await operate(service, { action, query: '蓝杉发布窗口', objective: `继续“${targetName}”`, intent: 'continue', limit: 50, mutatesWorkspace: false })
  if (action === 'route') {
    assert.equal(result.decision.action, 'continue')
    assert.equal(result.decision.exactNameVerified, true)
    assert.equal(result.target.sessionTaskId, 'unique-0')
    assert.equal(result.coverage.candidateRangeComplete, false)
    assert.equal(result.coverage.truncated, true)
    assert.equal(result.coverage.nextOffset, 50)
  } else assert.equal(result.threadId, 'session-unique-0')
  assert.equal(calls.filter(call => call.method === 'turn/start').length, action === 'execute' ? 1 : 0)
})

for (const weighted of [true, false]) for (const action of ['route', 'execute']) test(`suggested pages retain raw candidate order and filters (${action}, weighted=${weighted})`, async t => {
  const { service, root, calls, publish, projects } = await fixture(t, false)
  const id = index => `history-${String(index).padStart(3, '0')}`
  publish(Array.from({ length: 51 }, (_, index) => ({ id: id(index + 1), title: `交付检查 ${index + 1}`,
    goal: `跟进第 ${index + 1} 项交付工作`, text: index === 50 ? '白桦 item reference' : '时间 item reference' })))
  publish([{ id: 'outside-project', title: '其他项目', text: '白桦 时间', project: 'other' },
    { id: 'outside-source', title: '其他来源', text: '白桦 时间', system: 'dsh' }])
  const common = { objective: '接着准备白桦的交付', query: '白桦 时间',
    ...(weighted ? { queryWeights: [{ term: '白桦', weight: 5 }] } : {}),
    projectId: projects.get('current'), sourceSystem: 'codex', intent: 'continue', sessionAction: 'continue' }
  const all = await service.readQuery('discover', { ...common, limit: 100 })
  assert.equal(all.candidates.length, 51)
  assert.equal(all.candidates[0].candidateId, weighted ? id(51) : id(1))
  const before = counts(service)
  for (const limit of [50, 17]) {
    const joined = [], requests = [], pages = Math.ceil(51 / limit)
    let request = { ...common, action, limit, worker: 'dsh_subagent', agentPreset: 'cordis', requestId: `initial-page-${limit}`,
      workspacePath: root, mutatesWorkspace: false, newTask: true, acceptance: ['Verify'], model: 'execution-only',
      constraints: ['No changes'], requestedCapabilities: ['filesystem'], sessionChangeQuote: 'execution only' }
    for (let page = 0; ; page++) {
      assert.ok(page < pages, 'Candidate paging must terminate at the last page')
      const raw = await service.readQuery('discover', request)
      joined.push(...candidateIds(raw))
      const result = await operate(service, request)
      assert.equal(result.blocked, true)
      assert.deepEqual(counts(service), before)
      assert.deepEqual(calls, [])
      const next = nextRequest(result)
      if (!next) {
        assert.equal(raw.coverage.nextOffset, null)
        assert.equal(result.coverage.nextOffset, null)
        break
      }
      assert.equal(next.action, 'route')
      assert.equal(next.offset, raw.coverage.nextOffset)
      requests.push(next)
      request = next
    }
    assert.deepEqual(joined, candidateIds(all), JSON.stringify({ joined, expected: candidateIds(all) }))
    assert.equal(new Set(joined).size, 51)
    assert.equal(requests.length, pages - 1)
    for (const [index, next] of requests.entries()) assert.deepEqual(next, { ...common, action: 'route', limit, offset: (index + 1) * limit })
    if (!weighted) assert.ok(requests.every(next => !Object.hasOwn(next, 'queryWeights')))
  }
})
