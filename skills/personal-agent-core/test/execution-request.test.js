/** Execution request admission and replay against private ledgers and simulated native adapters. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PersonalAgentService } from '../lib/service.js'
import { resolveConfig } from '../lib/config.js'
import { ExecutionResults } from '../lib/execution-results.js'
import { sha256 } from '../lib/ids.js'

const request = { action: 'execute', query: '账单 发票', objective: '查看新日程', worker: 'internal', intent: 'new', mutatesWorkspace: false, requestId: 'review-retry' }
const conflict = /Request id is already bound to a different payload or authority scope/u
const weights = [{ term: '账单', weight: 2 }, { term: '发票', weight: 3 }]
const tables = ['tasks', 'executions', 'outbox', 'triggers', 'route_decisions', 'execution_sessions', 'task_sessions', 'task_sources', 'execution_results', 'leases', 'events']
const snapshot = service => Object.fromEntries(tables.map(table => [table, service.database.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]))

const executionOf = result => result.executionId ?? result.executions?.at(-1)?.executionId
const businessRows = service => Object.fromEntries(['projects', 'project_locations', 'project_aliases', 'workspace_baselines', 'leases', 'tasks', 'task_sources', 'task_sessions', 'execution_sessions', 'route_decisions', 'executions', 'outbox']
  .map(table => [table, service.database.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
async function peerFixture(f) {
  const peer = new PersonalAgentService(f.service.config)
  await peer.initialize()
  peer.context = f.service.context
  peer.adapter = f.service.adapter
  peer.dispatcher.adapter = f.service.adapter
  peer.approvals.adapter = f.service.adapter
  peer.results = new ExecutionResults(peer)
  return peer
}

function workerRequest(f, worker) {
  return { ...request, intent: 'continue', limit: 3, workspacePath: f.root,
    worker: worker === 'codex' ? undefined : worker, ...(worker === 'dsh_subagent' ? { agentPreset: 'cordis' } : {}) }
}

/** Pause the backend's real asynchronous directory preflight, independently of whether a Task has been written. */
function backendBarrier(service, worker) {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const method = worker === 'internal' ? '_beginInternalObjective' : worker === 'dsh_subagent' ? '_executeDshObjective' : 'dispatchCodex'
  const invoke = service[method].bind(service), canonical = service.canonicalWorkspacePath.bind(service)
  let backend = false, paused = false
  service[method] = (...args) => { backend = true; return invoke(...args) }
  service.canonicalWorkspacePath = async (...args) => {
    if (backend && !paused) { paused = true; entered.resolve(); await release.promise }
    return canonical(...args)
  }
  return { entered, release }
}

async function fixture(t, options = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pac-request-')))
  let service
  t.after(async () => {
    try { await service?.dispose() }
    finally { rmSync(root, { recursive: true, force: true }) }
  })
  const calls = []
  const reads = []
  let currentOptions = { ...options }
  const agent = { session: { id: 'request-owner', seq: 0, header: { cwd: root } } }
  const scope = { agent, callerWorkspaceRoot: root }
  const open = async (overrides = {}) => {
    currentOptions = { ...currentOptions, ...overrides }
    service = new PersonalAgentService(resolveConfig({
      dataDir: path.join(root, 'data'), codexHome: path.join(root, 'codex'), wechatLockDir: path.join(root, 'locks'),
      allowedWorkspaceRoots: [root], historySyncOnStart: false, memoryExtractionEnabled: false, inboxRetryEnabled: false,
      semanticRoutingEnabled: false, routeCandidateLimit: 50, codexWorkerEnabled: true, ...currentOptions,
    }, {}))
    await service.initialize()
    const create = service.queryReader.createWorker
    service.queryReader.createWorker = () => {
      const worker = create()
      const post = worker.postMessage.bind(worker)
      worker.postMessage = message => { reads.push(structuredClone(message.request)); return post(message) }
      return worker
    }
    service.results = new ExecutionResults(service)
    service.context = { subagents: { startActivation: async spec => {
      calls.push({ method: 'subagent/start', params: spec })
      return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Synthetic DSH result' }] }), dispose: async () => {} }
    } } }
    const adapter = { initialized: true, connectionEpoch: 1, adapterInstanceId: 'request-fixture', close: async () => {}, request: async (method, params) => {
      calls.push({ method, params })
      if (method === 'thread/start') return { cwd: root, runtimeWorkspaceRoots: [root], thread: { id: `thread-${calls.length}`, cwd: root } }
      if (method === 'turn/start') return { thread: { id: params.threadId }, turn: { id: `turn-${calls.length}`, status: 'inProgress' } }
      throw new Error(`Unexpected adapter request: ${method}`)
    } }
    service.adapter = adapter
    service.dispatcher.adapter = adapter
    service.approvals.adapter = adapter
    for (const flag of ['codex.daemon.connect', 'codex.new_thread.execute']) service.flags.set(flag, true)
    return service
  }
  await open()
  return { get service() { return service }, root, calls, reads, agent, scope,
    async restart(overrides) { await service.dispose(); return open(overrides) } }
}

function complete(service, run) {
  service.ledger.transitionExecution(run.executionId, 'succeeded', { expectedState: 'running', resultClass: 'completed' })
  service.activeInternalExecutions.delete(run.executionId)
  const lease = service.database.db.prepare("SELECT lease_id FROM leases WHERE execution_id=? AND lease_state='active'").get(run.executionId)
  if (lease) service.ledger.releaseLease(lease.lease_id, 'terminal')
  const result = { executionId: run.executionId, taskId: run.taskId, output: 'Synthetic original result' }
  service.results.record(run.executionId, result, { delivered: true })
  return result
}

// These fields and serialization reproduce the two released formats independently of the current implementation.
function legacyFingerprint(args, { codexMutationAuthority = false, callerWorkspaceRoot = null, agent = null }, generation) {
  const fields = ['intent','sessionAction','sessionChangeQuote','sessionTaskId','sessionId','sourceSystem','newTask','requestId','objective','taskId','stepId','projectId','workspacePath','worker','provider','agentPreset','model','modelProvider','effort','personality','developerInstructions','constraints','acceptance','requiredArtifacts','requestedCapabilities','mutatesWorkspace','forceNew','forceFork','kind','relevantPaths']
  const payload = Object.fromEntries(fields.map(key => [key, args[key] ?? null]))
  if (generation === 2 && !args.taskId && !args.sessionTaskId && !args.sessionId) payload.query = args.query.trim()
  return sha256(JSON.stringify({ request: payload, authority: codexMutationAuthority ? 'operator' : 'restricted', callerWorkspaceRoot, sessionId: agent?.session?.id ?? null }))
}

function makeLegacy(service, run, args, scope, generation) {
  const db = service.database.db
  db.prepare('UPDATE triggers SET content_hash=? WHERE trigger_id=?').run(sha256(legacyFingerprint(args, scope, generation)), run.triggerId)
  db.prepare("DELETE FROM events WHERE aggregate_type='execution_request' AND aggregate_id=?").run(run.triggerId)
}

test('identical running, completed and restarted requests reuse the original execution and result', async t => {
  const f = await fixture(t)
  const run = await f.service.operate(request, f.scope)
  let before = snapshot(f.service)
  assert.equal((await f.service.operate(request, f.scope)).executionId, run.executionId)
  assert.deepEqual(snapshot(f.service), before)
  const result = complete(f.service, run)
  before = snapshot(f.service)
  const replay = await f.service.operate(request, f.scope)
  assert.equal(replay.executionId, run.executionId)
  assert.deepEqual(replay.result, result)
  assert.deepEqual(snapshot(f.service), before)
  await f.restart()
  before = snapshot(f.service)
  assert.deepEqual((await f.service.operate(request, f.scope)).result, result)
  assert.deepEqual(snapshot(f.service), before)
  assert.deepEqual(f.calls, [])
})

const changes = {
  query: { query: '账单' }, queryWeights: { queryWeights: [{ term: '账单', weight: 2 }] },
  limit: { limit: 1 }, offset: { offset: 1 }, objective: { objective: '查看另一个日程' },
  projectId: { projectId: 'different-project' }, sourceSystem: { sourceSystem: 'codex' },
  taskId: { taskId: 'different-task' }, sessionTaskId: { sessionTaskId: 'different-history' }, sessionId: { sessionId: 'different-session' },
}
for (const [field, change] of Object.entries(changes)) {
  test(`completed requests reject a changed ${field} without modifying ledger state`, async t => {
    const f = await fixture(t)
    const run = await f.service.operate(request, f.scope)
    complete(f.service, run)
    const before = snapshot(f.service)
    await assert.rejects(f.service.operate({ ...request, ...change }, f.scope), conflict)
    assert.deepEqual(snapshot(f.service), before)
    assert.deepEqual(f.calls, [])
  })
}

for (const [label, original, retry] of [
  ['query trim', {}, { query: ' 账单 发票 \n' }],
  ['weight order', { queryWeights: weights }, { queryWeights: [...weights].reverse() }],
  ['normalized weight terms', { query: 'BILL 发票', queryWeights: [{ term: 'bill', weight: 2 }] }, { query: 'BILL 发票', queryWeights: [{ term: ' ＢＩＬＬ ', weight: 2 }] }],
  ['empty weights', {}, { queryWeights: [] }],
  ['omitted offset', {}, { offset: 0 }],
  ['explicit default limit', {}, { limit: 50 }],
  ['capped limit', { limit: 80 }, { limit: 100 }],
]) {
  test(`equivalent ${label} replays the original result`, async t => {
    const f = await fixture(t)
    const run = await f.service.operate({ ...request, ...original }, f.scope)
    complete(f.service, run)
    const before = snapshot(f.service)
    assert.equal((await f.service.operate({ ...request, ...retry }, f.scope)).executionId, run.executionId)
    assert.deepEqual(snapshot(f.service), before)
  })
}

for (const original of [{}, { limit: 50 }, { limit: 100 }]) {
  test(`limit normalization survives configuration changes and restart (${JSON.stringify(original)})`, async t => {
    const f = await fixture(t)
    const args = { ...request, ...original }
    const run = await f.service.operate(args, f.scope)
    complete(f.service, run)
    f.service.config = { ...f.service.config, routeCandidateLimit: 1 }
    assert.equal((await f.service.operate(args, f.scope)).executionId, run.executionId)
    assert.equal((await f.service.operate({ ...args, limit: 50 }, f.scope)).executionId, run.executionId)
    await assert.rejects(f.service.operate({ ...args, limit: 1 }, f.scope), conflict)
    await f.restart()
    f.service.config = { ...f.service.config, routeCandidateLimit: 100 }
    assert.equal((await f.service.operate(args, f.scope)).executionId, run.executionId)
    await assert.rejects(f.service.operate({ ...args, limit: 1 }, f.scope), conflict)
  })
}

const invalidInputs = [
  ...[undefined, '', '  ', '？！', 12, [], {}].map(query => [`query ${JSON.stringify(query)}`, { query }, 'EXECUTION_QUERY_REQUIRED']),
  ['zero weight', { queryWeights: [{ term: '账单', weight: 0 }] }, 'INVALID_QUERY_WEIGHTS'],
  ['infinite weight', { queryWeights: [{ term: '账单', weight: Infinity }] }, 'INVALID_QUERY_WEIGHTS'],
  ['unknown term', { queryWeights: [{ term: '日程', weight: 2 }] }, 'INVALID_QUERY_WEIGHTS'],
  ['duplicate term', { queryWeights: [{ term: '账单', weight: 2 }, { term: '账单', weight: 3 }] }, 'INVALID_QUERY_WEIGHTS'],
  ...[0, -1, 1.5, '2', null, Infinity, NaN].map(limit => [`limit ${String(limit)}`, { limit }, 'INVALID_EXECUTION_PAGINATION']),
  ...[-1, 0.5, '1', null, Infinity, NaN].map(offset => [`offset ${String(offset)}`, { offset }, 'INVALID_EXECUTION_PAGINATION']),
]
for (const [label, invalid, code] of invalidInputs) {
  test(`invalid ${label} does not reserve the request ID`, async t => {
    const f = await fixture(t)
    const before = snapshot(f.service)
    await assert.rejects(f.service.operate({ ...request, ...invalid }, f.scope), { code })
    assert.deepEqual(snapshot(f.service), before)
    const run = await f.service.operate(request, f.scope)
    assert.ok(run.executionId)
    assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM triggers').get().n, 1)
    assert.deepEqual(f.calls, [])
  })
}

for (const worker of ['internal', 'dsh_subagent', 'codex']) {
  test(`concurrent ${worker} requests share admission and reject changed discovery parameters`, { timeout: 10_000 }, async t => {
    const f = await fixture(t, { defaultWorkerPriority: worker === 'codex' ? 'codex' : 'dsh_standard' })
    const args = { ...request, worker: worker === 'codex' ? undefined : worker, ...(worker === 'dsh_subagent' ? { agentPreset: 'cordis' } : {}), workspacePath: f.root }
    const scope = { ...f.scope, codexMutationAuthority: worker === 'codex' }
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const read = f.service.readQuery.bind(f.service)
    let discoveries = 0
    f.service.readQuery = async (...params) => {
      if (params[0] === 'discover') { discoveries++; entered.resolve(); await release.promise }
      return read(...params)
    }
    const first = f.service.operate(args, scope)
    await entered.promise
    const beforeDispatch = snapshot(f.service)
    f.service.config = { ...f.service.config, routeCandidateLimit: 100 }
    const second = f.service.operate({ ...args, query: ' 账单 发票 ', queryWeights: [], limit: 50, offset: 0 }, scope)
    const rejected = Promise.allSettled(Object.values(changes).map(change => f.service.operate({ ...args, ...change }, scope)))
    try {
      assert.deepEqual(snapshot(f.service), beforeDispatch)
      assert.equal(discoveries, 1)
      assert.deepEqual(f.calls, [])
    } finally { release.resolve() }
    const [run, replay] = await Promise.all([first, second])
    for (const outcome of await rejected) {
      assert.equal(outcome.status, 'rejected')
      assert.match(outcome.reason.message, conflict)
    }
    assert.equal(replay.routeDecisionId, run.routeDecisionId)
    const executionId = run.executionId ?? run.executions.at(-1).executionId
    assert.equal(f.service.executingRequests.size, 0)
    const db = f.service.database.db
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM executions').get().n, worker === 'codex' ? 2 : 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, worker === 'codex' ? 2 : 0)
    assert.equal(f.calls.filter(call => call.method === (worker === 'codex' ? 'turn/start' : 'subagent/start')).length, worker === 'internal' ? 0 : 1)
    const result = worker !== 'dsh_subagent' ? complete(f.service, { ...run, executionId }) : JSON.parse(db.prepare('SELECT result_json FROM execution_results WHERE execution_id=?').get(executionId).result_json)
    const before = snapshot(f.service), calls = f.calls.length
    const completed = await f.service.operate(args, scope)
    assert.equal(completed.executionId, executionId)
    assert.deepEqual(completed.result, result)
    for (const change of Object.values(changes)) await assert.rejects(f.service.operate({ ...args, ...change }, scope), conflict)
    assert.deepEqual(snapshot(f.service), before)
    assert.equal(f.calls.length, calls)
    await f.restart()
    const afterRestart = snapshot(f.service)
    assert.deepEqual((await f.service.operate(args, scope)).result, result)
    assert.deepEqual(snapshot(f.service), afterRestart)
    assert.equal(f.calls.length, calls)
  })
}

test('nonempty weights bind their resolved values rather than just their presence', async t => {
  const f = await fixture(t)
  const args = { ...request, queryWeights: weights }
  const run = await f.service.operate(args, f.scope)
  complete(f.service, run)
  const before = snapshot(f.service)
  for (const queryWeights of [undefined, [], [{ term: '账单', weight: 3 }, { term: '发票', weight: 3 }]]) {
    await assert.rejects(f.service.operate({ ...args, queryWeights }, f.scope), conflict)
  }
  assert.deepEqual(snapshot(f.service), before)
})

test('disabled text search ignores unused query and weights', async t => {
  const f = await fixture(t, { historyRead: false })
  const args = { ...request, query: undefined }
  const run = await f.service.operate(args, f.scope)
  complete(f.service, run)
  f.service.flags.set('history.read', true)
  const before = snapshot(f.service)
  assert.equal((await f.service.operate({ ...args, query: 'unused', queryWeights: [{ term: 'missing', weight: -1 }] }, f.scope)).executionId, run.executionId)
  assert.deepEqual(snapshot(f.service), before)
})

test('binding failure rolls back admission and leaves the ID available for a corrected request', async t => {
  const f = await fixture(t)
  const append = f.service.ledger.appendEvent.bind(f.service.ledger)
  f.service.ledger.appendEvent = (...args) => {
    if (args[0] === 'execution_request') throw new Error('Synthetic binding failure')
    return append(...args)
  }
  const before = snapshot(f.service)
  await assert.rejects(f.service.operate(request, f.scope), /Synthetic binding failure/u)
  assert.deepEqual(snapshot(f.service), before)
  f.service.ledger.appendEvent = append
  assert.ok((await f.service.operate({ ...request, queryWeights: weights, limit: 20 }, f.scope)).executionId)
  assert.deepEqual(f.calls, [])
})

test('a bound request without an execution retains its full fingerprint across preflight failure and restart', async t => {
  const f = await fixture(t)
  f.service.flags.set('task.native', false)
  await assert.rejects(f.service.operate(request, f.scope), /task.native/u)
  assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM executions').get().n, 0)
  await f.restart()
  f.service.flags.set('task.native', true)
  const before = snapshot(f.service)
  await assert.rejects(f.service.operate({ ...request, limit: 1 }, f.scope), conflict)
  assert.deepEqual(snapshot(f.service), before)
  assert.ok((await f.service.operate(request, f.scope)).executionId)
})

test('missing or invalid full registration never falls back to a legacy hash', async t => {
  const f = await fixture(t)
  const run = await f.service.operate(request, f.scope)
  complete(f.service, run)
  const db = f.service.database.db
  const row = db.prepare("SELECT * FROM events WHERE aggregate_type='execution_request' AND aggregate_id=?").get(run.triggerId)
  for (const payload of ['{', JSON.stringify({ version: 2 }), JSON.stringify({ ...JSON.parse(row.payload_json), basis: { usesQuery: true, candidateLimit: 0 } })]) {
    db.prepare('UPDATE events SET payload_json=? WHERE event_id=?').run(payload, row.event_id)
    const before = snapshot(f.service)
    await assert.rejects(f.service.operate(request, f.scope), { code: 'EXECUTION_REQUEST_BINDING_INVALID' })
    assert.deepEqual(snapshot(f.service), before)
  }
  db.prepare('DELETE FROM events WHERE event_id=?').run(row.event_id)
  const before = snapshot(f.service)
  await assert.rejects(f.service.operate(request, f.scope), { code: 'EXECUTION_REQUEST_BINDING_INVALID' })
  assert.deepEqual(snapshot(f.service), before)
})

test('different IDs retain task admission and different callers and scopes do not share results', async t => {
  const f = await fixture(t)
  const first = await f.service.operate(request, f.scope)
  const busy = await f.service.operate({ ...request, taskId: first.taskId, requestId: 'another' }, f.scope)
  assert.equal(busy.code, 'EXECUTION_SESSION_BUSY')
  complete(f.service, first)
  const next = await f.service.operate({ ...request, taskId: first.taskId, requestId: 'another' }, f.scope)
  assert.notEqual(next.executionId, first.executionId)
  complete(f.service, next)
  for (const scope of [
    { ...f.scope, agent: { session: { ...f.agent.session, id: 'other-caller' } } },
    { ...f.scope, codexMutationAuthority: true },
  ]) {
    const run = await f.service.operate({ ...request, objective: 'Independent scope' }, scope)
    assert.notEqual(run.executionId, first.executionId)
    complete(f.service, run)
  }
  const before = snapshot(f.service)
  await assert.rejects(f.service.operate(request, { ...f.scope, callerWorkspaceRoot: path.join(f.root, 'other') }), conflict)
  assert.deepEqual(snapshot(f.service), before)
})

test('explicit task identity ignores unused text and weights but retains effective pagination', async t => {
  const f = await fixture(t)
  const task = f.service.ledger.createTask({ objective: request.objective, acceptance: ['Verify'] })
  const args = { ...request, query: undefined, taskId: task.taskId }
  const run = await f.service.operate(args, f.scope)
  complete(f.service, run)
  const before = snapshot(f.service)
  assert.equal((await f.service.operate({ ...args, query: 'irrelevant', queryWeights: [{ term: 'unknown', weight: -1 }] }, f.scope)).executionId, run.executionId)
  for (const change of [{ limit: 1 }, { offset: 1 }]) await assert.rejects(f.service.operate({ ...args, ...change }, f.scope), conflict)
  assert.deepEqual(snapshot(f.service), before)
})

for (const generation of [1, 2]) {
  for (const state of ['running', 'failed', 'reconciling']) {
    test(`generation ${generation} ${state} execution without a result is never dispatched again`, async t => {
      const f = await fixture(t)
      const run = await f.service.operate(request, f.scope)
      if (state !== 'running') f.service.ledger.transitionExecution(run.executionId, state, { expectedState: 'running' })
      makeLegacy(f.service, run, request, f.scope, generation)
      const args = { ...request, ...(generation === 1 ? { query: undefined } : {}) }
      const before = snapshot(f.service)
      const replay = await f.service.operate(args, f.scope)
      assert.equal(replay.executionId, run.executionId)
      assert.equal(replay.executionState, state)
      assert.equal(replay.result, null)
      await assert.rejects(f.service.operate({ ...args, limit: 1 }, f.scope), conflict)
      assert.deepEqual(snapshot(f.service), before)
      assert.deepEqual(f.calls, [])
    })
  }
  test(`generation ${generation} results are read without dispatch or rewriting the historical trigger`, async t => {
    const f = await fixture(t)
    const run = await f.service.operate(request, f.scope)
    const result = complete(f.service, run)
    makeLegacy(f.service, run, request, f.scope, generation)
    const args = { ...request, ...(generation === 1 ? { query: undefined } : {}) }
    for (const restart of [false, true]) {
      if (restart) await f.restart()
      const before = snapshot(f.service)
      assert.deepEqual((await f.service.operate(args, f.scope)).result, result)
      for (const change of [{ queryWeights: weights }, { limit: 1 }, { offset: 1 }, { objective: 'changed', query: request.query }]) {
        await assert.rejects(f.service.operate({ ...args, ...change }, f.scope), conflict)
      }
      await assert.rejects(f.service.operate({ ...args, query: 'changed query' }, f.scope), conflict)
      assert.deepEqual(snapshot(f.service), before)
      assert.deepEqual(f.calls, [])
    }
    f.service.database.db.prepare('DELETE FROM execution_results WHERE execution_id=?').run(run.executionId)
    const before = snapshot(f.service)
    const missing = await f.service.operate(args, f.scope)
    assert.equal(missing.executionId, run.executionId)
    assert.equal(missing.result, null)
    assert.deepEqual(snapshot(f.service), before)
  })

  test(`generation ${generation} trigger without an execution can bind a validated retry once`, async t => {
    const f = await fixture(t)
    const key = `worker-request:restricted:${f.agent.session.id}:${request.requestId}`
    const triggerId = f.service.ledger.recordTrigger({ kind: 'execute', content: legacyFingerprint(request, f.scope, generation), dedupeKey: key })
    const trigger = f.service.database.db.prepare('SELECT * FROM triggers WHERE trigger_id=?').get(triggerId)
    await assert.rejects(f.service.operate({ ...request, queryWeights: [{ term: 'missing', weight: 2 }] }, f.scope), { code: 'INVALID_QUERY_WEIGHTS' })
    await assert.rejects(f.service.operate({ ...request, objective: 'changed' }, f.scope), conflict)
    const args = { ...request, queryWeights: weights, limit: 20 }
    const run = await f.service.operate(args, f.scope)
    assert.equal(run.triggerId, triggerId)
    complete(f.service, run)
    const upgraded = f.service.database.db.prepare('SELECT * FROM triggers WHERE trigger_id=?').get(triggerId)
    assert.deepEqual({ ...upgraded, content_hash: trigger.content_hash }, { ...trigger })
    assert.match(upgraded.content_hash, /^execution-request:v3:[a-f0-9]{64}$/u)
    assert.equal(JSON.parse(registrations(f.service, triggerId)[0].payload_json).contentHash, trigger.content_hash)
    await f.restart()
    const before = snapshot(f.service)
    assert.equal((await f.service.operate(args, f.scope)).executionId, run.executionId)
    for (const change of [{ query: '账单 发票 其他' }, { queryWeights: [] }, { limit: 1 }, { offset: 1 }]) await assert.rejects(f.service.operate({ ...args, ...change }, f.scope), conflict)
    assert.deepEqual(snapshot(f.service), before)
  })
}

const configChanged = error => error.code === 'EXECUTION_REQUEST_CONFIG_CHANGED' && /requestId/u.test(error.message)
const registrations = (service, triggerId) => service.database.db.prepare("SELECT * FROM events WHERE aggregate_type='execution_request' AND aggregate_id=? AND event_type='execution.request_bound'").all(triggerId)
const triggerFor = (f, args = request, authority = 'restricted') => f.service.database.db.prepare('SELECT * FROM triggers WHERE dedupe_key=?').get(`worker-request:${authority}:${f.agent.session.id}:${args.requestId}`)
const taskStates = service => service.database.db.prepare('SELECT task_id,task_state FROM tasks ORDER BY task_id').all()
function twoCandidates(service) {
  const selected = service.ledger.createTask({ objective: request.objective, acceptance: ['Verify'] })
  service.ledger.createTask({ objective: 'Unrelated fixture task', acceptance: ['Verify'] })
  return selected
}
function assertNoDispatch(f, count) {
  const db = f.service.database.db
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, count)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM executions').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0)
  assert.deepEqual(f.calls, [])
}

for (const restart of [false, true]) {
  for (const original of [{}, { limit: 1 }, { limit: 20 }]) {
    test(`an unexecuted request retains its effective page when the cap grows (${JSON.stringify(original)}, restart=${restart})`, async t => {
      const f = await fixture(t, { routeCandidateLimit: 1 })
      twoCandidates(f.service)
      const args = { ...request, intent: 'continue', queryWeights: [...weights].reverse(), ...original }
      assert.equal((await f.service.operate(args, f.scope)).code, 'EXECUTION_DISCOVERY_INCOMPLETE')
      const trigger = triggerFor(f, args), bound = registrations(f.service, trigger.trigger_id)
      const states = taskStates(f.service)
      if (restart) await f.restart({ routeCandidateLimit: 2 })
      else f.service.config = { ...f.service.config, routeCandidateLimit: 2 }
      for (const limit of [1, 2, 20, undefined]) {
        const result = await f.service.operate({ ...args, limit }, f.scope)
        assert.equal(result.code, 'EXECUTION_DISCOVERY_INCOMPLETE')
        assert.equal(result.coverage.candidateLimit, 1)
        const packet = f.reads.at(-1)
        assert.equal(packet.kind, 'discover')
        assert.equal(packet.args.limit, 1)
        assert.equal(packet.args.offset, 0)
        assert.deepEqual(packet.args.queryWeights, weights)
        assert.equal(packet.historyRead, true)
        assert.equal(Math.min(packet.args.limit, packet.settings.routeCandidateLimit), 1)
        assertNoDispatch(f, 2)
      }
      assert.deepEqual(taskStates(f.service), states)
      assert.deepEqual(triggerFor(f, args), trigger)
      assert.deepEqual(registrations(f.service, trigger.trigger_id), bound)
    })
  }
  for (const original of [{}, { limit: 2 }, { limit: 20 }]) {
    test(`a lower current cap stops an incompatible unexecuted request (${JSON.stringify(original)}, restart=${restart})`, async t => {
      const f = await fixture(t, { routeCandidateLimit: 2 })
      const args = { ...request, ...original }
      f.service.flags.set('task.native', false)
      await assert.rejects(f.service.operate(args, f.scope), /task.native/u)
      if (restart) await f.restart({ routeCandidateLimit: 1 })
      else f.service.config = { ...f.service.config, routeCandidateLimit: 1 }
      f.service.flags.set('task.native', true)
      const before = snapshot(f.service), reads = f.reads.length
      await assert.rejects(f.service.operate(args, f.scope), configChanged)
      assert.deepEqual(snapshot(f.service), before)
      assert.equal(f.reads.length, reads)
      assertNoDispatch(f, 0)
      const independent = await f.service.operate({ ...args, requestId: 'new-cap-request' }, f.scope)
      assert.ok(independent.executionId)
      assert.equal(f.reads.at(-1).args.limit, 1)
    })
  }
  test(`a cap change that still permits the original effective page can retry (${restart})`, async t => {
    const f = await fixture(t, { routeCandidateLimit: 50 })
    const args = { ...request, limit: 1, query: ' 账单 发票 ', queryWeights: [...weights].reverse() }
    f.service.flags.set('task.native', false)
    await assert.rejects(f.service.operate(args, f.scope), /task.native/u)
    if (restart) await f.restart({ routeCandidateLimit: 2 })
    else f.service.config = { ...f.service.config, routeCandidateLimit: 2 }
    f.service.flags.set('task.native', true)
    const run = await f.service.operate(args, f.scope)
    assert.ok(run.executionId)
    const packet = f.reads.at(-1)
    assert.equal(packet.args.limit, 1)
    assert.equal(packet.args.query, request.query)
    assert.deepEqual(packet.args.queryWeights, weights)
    assert.equal(packet.settings.routeCandidateLimit, 2)
  })
  for (const historyRead of [false, true]) {
    for (const failure of ['preflight', 'not-found']) {
      test(`unexecuted ${failure} requests reject changed search participation (${historyRead}, restart=${restart})`, async t => {
        const f = await fixture(t, { historyRead })
        const args = { ...request, intent: 'continue', ...(historyRead ? { queryWeights: weights } : { query: undefined }) }
        if (failure === 'preflight') {
          f.service.flags.set('task.native', false)
          await assert.rejects(f.service.operate(args, f.scope), /task.native/u)
        } else assert.equal((await f.service.operate(args, f.scope)).code, 'EXECUTION_TARGET_NOT_FOUND')
        f.service.flags.set('history.read', !historyRead)
        if (restart) await f.restart()
        f.service.flags.set('task.native', true)
        const before = snapshot(f.service), reads = f.reads.length
        for (const change of [{}, { query: request.query, queryWeights: weights }, { query: '另一项检索', queryWeights: [] }]) {
          await assert.rejects(f.service.operate({ ...args, ...change }, f.scope), historyRead && change.query === '另一项检索' ? conflict : configChanged)
        }
        assert.deepEqual(snapshot(f.service), before)
        assert.equal(f.reads.length, reads)
        assertNoDispatch(f, 0)
        f.service.flags.set('history.read', historyRead)
        assert.equal((await f.service.operate(args, f.scope)).code, 'EXECUTION_TARGET_NOT_FOUND')
        assert.equal(f.reads.at(-1).historyRead, historyRead)
        assertNoDispatch(f, 0)
      })
    }
  }
}

for (const phase of ['before-query', 'after-query']) for (const change of ['limit', 'history']) {
  test(`changing ${change} ${phase} stops dispatch without changing the query's bound inputs`, async t => {
    const f = await fixture(t)
    const read = f.service.readQuery.bind(f.service)
    const mutate = () => {
      if (change === 'limit') f.service.config = { ...f.service.config, routeCandidateLimit: 1 }
      else f.service.flags.set('history.read', false)
    }
    f.service.readQuery = async (...args) => {
      if (phase === 'before-query') mutate()
      const result = await read(...args)
      if (phase === 'after-query') mutate()
      return result
    }
    await assert.rejects(f.service.operate(request, f.scope), configChanged)
    assertNoDispatch(f, 0)
    assert.equal(f.reads.length, phase === 'before-query' ? 0 : 1)
    if (f.reads.length) {
      assert.equal(f.reads[0].args.limit, 50)
      assert.equal(f.reads[0].args.offset, 0)
      assert.equal(f.reads[0].args.query, request.query)
      assert.equal(f.reads[0].historyRead, true)
    }
  })
}

for (const generation of [0, 1, 2]) {
  test(`registration and trigger marker roll back together (generation=${generation})`, async t => {
    const f = await fixture(t)
    const db = f.service.database.db
    if (generation) f.service.ledger.recordTrigger({ kind: 'execute', content: legacyFingerprint(request, f.scope, generation), dedupeKey: `worker-request:restricted:${f.agent.session.id}:${request.requestId}` })
    db.exec("CREATE TEMP TRIGGER reject_request_marker BEFORE UPDATE OF content_hash ON triggers WHEN NEW.content_hash LIKE 'execution-request:v3:%' BEGIN SELECT RAISE(ABORT, 'Synthetic marker failure'); END")
    const before = snapshot(f.service)
    await assert.rejects(f.service.operate(request, f.scope), /Synthetic marker failure/u)
    assert.deepEqual(snapshot(f.service), before)
    assertNoDispatch(f, 0)
    db.exec('DROP TRIGGER reject_request_marker')
    const run = await f.service.operate({ ...request, queryWeights: weights, limit: 20 }, f.scope)
    assert.ok(run.executionId)
    assert.equal(registrations(f.service, run.triggerId).length, 1)
  })
}

for (const generation of [1, 2]) {
  test(`independent connections cannot first-bind different fingerprints to a generation ${generation} trigger`, { timeout: 10_000 }, async t => {
    const f = await fixture(t)
    const triggerId = f.service.ledger.recordTrigger({ kind: 'execute', content: legacyFingerprint(request, f.scope, generation), dedupeKey: `worker-request:restricted:${f.agent.session.id}:${request.requestId}` })
    const peer = new PersonalAgentService(f.service.config)
    await peer.initialize()
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const read = f.service.readQuery.bind(f.service)
    f.service.readQuery = async (...args) => {
      if (args[0] === 'discover') { entered.resolve(); await release.promise }
      return read(...args)
    }
    const first = f.service.operate(request, f.scope)
    try {
      await entered.promise
      const before = snapshot(f.service)
      await assert.rejects(peer.operate({ ...request, limit: 1 }, f.scope), conflict)
      assert.deepEqual(snapshot(f.service), before)
      assert.equal(registrations(f.service, triggerId).length, 1)
    } finally {
      release.resolve()
      await Promise.allSettled([first])
      await peer.dispose()
    }
    assert.ok((await first).executionId)
    assert.equal(registrations(f.service, triggerId).length, 1)
  })
}

test('a query-bearing legacy trigger cannot first-bind with text search disabled', async t => {
  const f = await fixture(t)
  f.service.ledger.recordTrigger({ kind: 'execute', content: legacyFingerprint(request, f.scope, 2), dedupeKey: `worker-request:restricted:${f.agent.session.id}:${request.requestId}` })
  f.service.flags.set('history.read', false)
  const before = snapshot(f.service)
  await assert.rejects(f.service.operate(request, f.scope), configChanged)
  assert.deepEqual(snapshot(f.service), before)
  assertNoDispatch(f, 0)
})

for (const executed of [false, true]) {
  test(`an intact unmarked full registration gains a durable marker (executed=${executed})`, async t => {
    const f = await fixture(t)
    let run, result
    if (executed) {
      run = await f.service.operate(request, f.scope)
      result = complete(f.service, run)
    } else {
      f.service.flags.set('task.native', false)
      await assert.rejects(f.service.operate(request, f.scope), /task.native/u)
    }
    const db = f.service.database.db, trigger = triggerFor(f)
    const event = registrations(f.service, trigger.trigger_id)[0]
    const payload = JSON.parse(event.payload_json)
    db.prepare('UPDATE triggers SET content_hash=? WHERE trigger_id=?').run(payload.contentHash, trigger.trigger_id)
    const before = snapshot(f.service)
    if (executed) assert.deepEqual((await f.service.operate(request, f.scope)).result, result)
    else await assert.rejects(f.service.operate(request, f.scope), /task.native/u)
    const marked = triggerFor(f).content_hash
    assert.equal(marked, 'execution-request:v3:' + sha256(event.payload_json))
    assert.deepEqual(registrations(f.service, trigger.trigger_id), [event])
    const after = snapshot(f.service)
    assert.deepEqual({ ...after, triggers: before.triggers }, before)
    db.prepare('DELETE FROM events WHERE event_id=?').run(event.event_id)
    const missing = snapshot(f.service)
    await assert.rejects(f.service.operate(request, f.scope), { code: 'EXECUTION_REQUEST_BINDING_INVALID' })
    assert.deepEqual(snapshot(f.service), missing)
    assert.deepEqual(f.calls, [])
  })
}

for (const historyRead of [false, true]) {
  test(`completed full requests can read their result after a history flag change (${historyRead})`, async t => {
    const f = await fixture(t, { historyRead })
    const args = { ...request, ...(historyRead ? { queryWeights: weights } : { query: undefined }) }
    const run = await f.service.operate(args, f.scope)
    const result = complete(f.service, run)
    f.service.flags.set('history.read', !historyRead)
    await f.restart({ routeCandidateLimit: 1 })
    const before = snapshot(f.service), reads = f.reads.length
    assert.deepEqual((await f.service.operate(args, f.scope)).result, result)
    assert.deepEqual(snapshot(f.service), before)
    assert.equal(f.reads.length, reads)
  })
}

for (const generation of [1, 2]) {
  for (const historyRead of [false, true]) {
    test(`legacy generation ${generation} result matching ignores the current history flag (${historyRead})`, async t => {
      const f = await fixture(t)
      const run = await f.service.operate(request, f.scope)
      const result = complete(f.service, run)
      makeLegacy(f.service, run, request, f.scope, generation)
      const args = { ...request, ...(generation === 1 ? { query: undefined } : {}) }
      f.service.flags.set('history.read', historyRead)
      for (const restart of [false, true]) {
        if (restart) await f.restart()
        const before = snapshot(f.service), reads = f.reads.length
        assert.deepEqual((await f.service.operate(args, f.scope)).result, result)
        for (const change of [{ queryWeights: weights }, { limit: 50 }, { offset: 1 }, { query: 'different' }]) {
          await assert.rejects(f.service.operate({ ...args, ...change }, f.scope), conflict)
        }
        assert.deepEqual(snapshot(f.service), before)
        assert.equal(f.reads.length, reads)
        assert.deepEqual(f.calls, [])
      }
    })
  }
  for (const executed of [false, true]) {
    test(`a generation ${generation} upgrade cannot lose registration and bind again (executed=${executed})`, async t => {
      const f = await fixture(t)
      const key = `worker-request:restricted:${f.agent.session.id}:${request.requestId}`
      const triggerId = f.service.ledger.recordTrigger({ kind: 'execute', content: legacyFingerprint(request, f.scope, generation), dedupeKey: key })
      f.service.flags.set('task.native', false)
      await assert.rejects(f.service.operate(request, f.scope), /task.native/u)
      f.service.flags.set('task.native', true)
      if (executed) complete(f.service, await f.service.operate(request, f.scope))
      assert.equal(registrations(f.service, triggerId).length, 1)
      f.service.database.db.prepare("DELETE FROM events WHERE aggregate_type='execution_request' AND aggregate_id=? AND event_type='execution.request_bound'").run(triggerId)
      await f.restart()
      const before = snapshot(f.service), reads = f.reads.length
      for (const change of [{}, { limit: 1, queryWeights: weights }]) {
        await assert.rejects(f.service.operate({ ...request, ...change }, f.scope), { code: 'EXECUTION_REQUEST_BINDING_INVALID' })
      }
      assert.deepEqual(snapshot(f.service), before)
      assert.equal(f.reads.length, reads)
      assert.deepEqual(f.calls, [])
    })
  }
  for (const corruption of ['json', 'fingerprint', 'basis', 'marker', 'duplicate']) {
    test(`a generation ${generation} upgrade rejects inconsistent ${corruption}`, async t => {
      const f = await fixture(t)
      const triggerId = f.service.ledger.recordTrigger({ kind: 'execute', content: legacyFingerprint(request, f.scope, generation), dedupeKey: `worker-request:restricted:${f.agent.session.id}:${request.requestId}` })
      f.service.flags.set('task.native', false)
      await assert.rejects(f.service.operate(request, f.scope), /task.native/u)
      f.service.flags.set('task.native', true)
      const db = f.service.database.db, event = registrations(f.service, triggerId)[0]
      const payload = JSON.parse(event.payload_json)
      if (corruption === 'json') db.prepare('UPDATE events SET payload_json=? WHERE event_id=?').run('{', event.event_id)
      if (corruption === 'fingerprint') db.prepare('UPDATE events SET payload_json=? WHERE event_id=?').run(JSON.stringify({ ...payload, fingerprint: '0'.repeat(64) }), event.event_id)
      if (corruption === 'basis') db.prepare('UPDATE events SET payload_json=? WHERE event_id=?').run(JSON.stringify({ ...payload, basis: { ...payload.basis, candidateLimit: 51 } }), event.event_id)
      if (corruption === 'marker') db.prepare('UPDATE triggers SET content_hash=? WHERE trigger_id=?').run('execution-request:v3:' + '0'.repeat(64), triggerId)
      if (corruption === 'duplicate') f.service.ledger.appendEvent('execution_request', triggerId, 'execution.request_bound', payload)
      const before = snapshot(f.service), reads = f.reads.length
      await assert.rejects(f.service.operate(request, f.scope), { code: 'EXECUTION_REQUEST_BINDING_INVALID' })
      assert.deepEqual(snapshot(f.service), before)
      assert.equal(f.reads.length, reads)
      assertNoDispatch(f, 0)
    })
  }
  test(`generation ${generation} concurrent first binding admits only one fingerprint`, { timeout: 10_000 }, async t => {
    const f = await fixture(t)
    const triggerId = f.service.ledger.recordTrigger({ kind: 'execute', content: legacyFingerprint(request, f.scope, generation), dedupeKey: `worker-request:restricted:${f.agent.session.id}:${request.requestId}` })
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const read = f.service.readQuery.bind(f.service)
    f.service.readQuery = async (...args) => {
      if (args[0] === 'discover') { entered.resolve(); await release.promise }
      return read(...args)
    }
    const args = { ...request, queryWeights: weights }
    const first = f.service.operate(args, f.scope)
    await entered.promise
    const same = f.service.operate({ ...args, queryWeights: [...weights].reverse(), limit: 50, offset: 0 }, f.scope)
    try {
      await assert.rejects(f.service.operate({ ...args, limit: 1 }, f.scope), conflict)
      assert.equal(registrations(f.service, triggerId).length, 1)
      assert.match(triggerFor(f).content_hash, /^execution-request:v3:[a-f0-9]{64}$/u)
    } finally { release.resolve(); await Promise.allSettled([first, same]) }
    const [run, replay] = await Promise.all([first, same])
    assert.equal(run.executionId, replay.executionId)
    assert.equal(registrations(f.service, triggerId).length, 1)
    assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 1)
    assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM executions').get().n, 1)
    assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0)
    assert.deepEqual(f.calls, [])
  })
}

for (const worker of ['internal', 'dsh_subagent', 'codex']) {
  for (const change of ['none', 'limit', 'history']) for (const retryId of change === 'none' ? ['same'] : ['same', 'new']) {
    test(`completed task admission is atomic (${worker}, change=${change}, retry=${retryId})`, { timeout: 10_000 }, async t => {
      const f = await fixture(t, { defaultWorkerPriority: worker === 'codex' ? 'codex' : 'dsh_standard' })
      const args = { ...workerRequest(f, worker), mutatesWorkspace: true }, scope = { ...f.scope, codexMutationAuthority: worker === 'codex' }
      const original = f.service.ledger.createTask({ objective: args.objective, state: 'completed', acceptance: ['Verify'] })
      const before = businessRows(f.service)
      const gate = backendBarrier(f.service, worker)
      const pending = f.service.operate(args, scope)
      const settled = Promise.allSettled([pending])
      try {
        await Promise.race([gate.entered.promise, pending.then(() => assert.fail('Backend directory preflight was skipped'))])
        if (change === 'limit') f.service.updateRuntimeSettings({ routeCandidateLimit: 1 })
        if (change === 'history') f.service.flags.set('history.read', false)
      } finally { gate.release.resolve() }
      if (change === 'none') assert.ok(executionOf(await pending))
      else {
        await assert.rejects(pending, configChanged)
        await settled
        assert.deepEqual(businessRows(f.service), before)
        const boundTrigger = triggerFor(f, args, worker === 'codex' ? 'operator' : 'restricted')
        assert.ok(boundTrigger)
        assert.match(boundTrigger.content_hash, /^execution-request:v3:[a-f0-9]{64}$/u)
        assert.equal(registrations(f.service, boundTrigger.trigger_id).length, 1)
        assert.deepEqual(f.calls, [])
        assert.equal(f.service.database.db.prepare("SELECT COUNT(*) AS n FROM leases WHERE lease_state IN ('active','recovery_hold')").get().n, 0)
        if (change === 'limit') f.service.updateRuntimeSettings({ routeCandidateLimit: 50 })
        else f.service.flags.set('history.read', true)
        await f.restart()
        assert.deepEqual(businessRows(f.service), before)
        const discovery = await f.service.readQuery('discover', args)
        assert.deepEqual(discovery.candidates.map(item => item.taskId), [original.taskId])
        assert.ok(executionOf(await f.service.operate({ ...args, requestId: retryId === 'new' ? 'retry-new-request' : args.requestId }, scope)))
      }
      const db = f.service.database.db
      const child = db.prepare('SELECT * FROM tasks WHERE parent_task_id=?').all(original.taskId)
      assert.equal(child.length, 1)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 2)
      assert.equal(db.prepare('SELECT task_state FROM tasks WHERE task_id=?').get(original.taskId).task_state, 'completed')
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM executions').get().n, worker === 'codex' ? 2 : 1)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, worker === 'codex' ? 2 : 0)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM triggers').get().n, retryId === 'new' ? 2 : 1)
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='execution.request_bound'").get().n, retryId === 'new' ? 2 : 1)
      assert.deepEqual(f.calls.map(call => call.method), worker === 'internal' ? [] : worker === 'dsh_subagent' ? ['subagent/start'] : ['thread/start', 'turn/start'])
    })
  }
  for (const generation of [0, 1, 2]) {
    test(`independent identical requests replay acceptance after discovery (${worker}, generation=${generation})`, { timeout: 10_000 }, async t => {
      const f = await fixture(t, { defaultWorkerPriority: worker === 'codex' ? 'codex' : 'dsh_standard' })
      const peer = await peerFixture(f)
      const args = workerRequest(f, worker), scope = { ...f.scope, codexMutationAuthority: worker === 'codex' }
      f.service.ledger.createTask({ objective: args.objective, acceptance: ['Verify'] })
      if (generation) f.service.ledger.recordTrigger({ kind: 'execute', content: legacyFingerprint(args, scope, generation), dedupeKey: `worker-request:${worker === 'codex' ? 'operator' : 'restricted'}:${f.agent.session.id}:${args.requestId}` })
      const entered = Promise.withResolvers(), release = Promise.withResolvers()
      const read = f.service.readQuery.bind(f.service)
      f.service.readQuery = async (...params) => {
        if (params[0] === 'discover') { entered.resolve(); await release.promise }
        return read(...params)
      }
      const first = f.service.operate(args, scope)
      const settled = Promise.allSettled([first])
      try {
        await entered.promise
        const second = await peer.operate(args, scope)
        const before = businessRows(peer)
        release.resolve()
        const replay = await first
        assert.equal(replay.executionId, executionOf(second), JSON.stringify(replay))
        assert.equal(replay.executionState, peer.database.db.prepare('SELECT execution_state FROM executions WHERE execution_id=?').get(replay.executionId).execution_state)
        const stored = peer.database.db.prepare('SELECT result_json FROM execution_results WHERE execution_id=?').get(replay.executionId)
        assert.deepEqual(replay.result, stored ? JSON.parse(stored.result_json) : null)
        assert.deepEqual(businessRows(peer), before)
        assert.equal(before.tasks.length, 1)
        assert.equal(before.executions.length, worker === 'codex' ? 2 : 1)
        assert.equal(before.outbox.length, worker === 'codex' ? 2 : 0)
        assert.equal(peer.database.db.prepare('SELECT COUNT(*) AS n FROM triggers').get().n, 1)
        assert.equal(peer.database.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='execution.request_bound'").get().n, 1)
        assert.deepEqual(f.calls.map(call => call.method), worker === 'internal' ? [] : worker === 'dsh_subagent' ? ['subagent/start'] : ['thread/start', 'turn/start'])
      } finally { release.resolve(); await settled; await peer.dispose() }
    })
  }
  test(`independent identical requests replay at final backend admission (${worker})`, { timeout: 10_000 }, async t => {
    const f = await fixture(t, { defaultWorkerPriority: worker === 'codex' ? 'codex' : 'dsh_standard' })
    const peer = await peerFixture(f)
    const args = workerRequest(f, worker), scope = { ...f.scope, codexMutationAuthority: worker === 'codex' }
    f.service.ledger.createTask({ objective: args.objective, acceptance: ['Verify'] })
    const gate = backendBarrier(f.service, worker)
    const first = f.service.operate(args, scope), settled = Promise.allSettled([first])
    try {
      await gate.entered.promise
      const second = await peer.operate(args, scope)
      const before = businessRows(peer)
      gate.release.resolve()
      assert.equal((await first).executionId, executionOf(second))
      assert.deepEqual(businessRows(peer), before)
      assert.deepEqual(f.calls.map(call => call.method), worker === 'internal' ? [] : worker === 'dsh_subagent' ? ['subagent/start'] : ['thread/start', 'turn/start'])
    } finally { gate.release.resolve(); await settled; await peer.dispose() }
  })
}

test('independent connections reject a changed request while the original is discovering', { timeout: 10_000 }, async t => {
  const f = await fixture(t), peer = await peerFixture(f)
  const args = { ...request, intent: 'continue', limit: 3 }
  f.service.ledger.createTask({ objective: args.objective, acceptance: ['Verify'] })
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), read = f.service.readQuery.bind(f.service)
  f.service.readQuery = async (...params) => { if (params[0] === 'discover') { entered.resolve(); await release.promise } return read(...params) }
  const before = businessRows(f.service)
  const first = f.service.operate(args, f.scope), settled = Promise.allSettled([first])
  try {
    await entered.promise
    const trigger = triggerFor(f, args), binding = registrations(f.service, trigger.trigger_id)
    await assert.rejects(peer.operate({ ...args, limit: 2 }, f.scope), conflict)
    assert.deepEqual(businessRows(f.service), before)
    assert.deepEqual(triggerFor(f, args), trigger)
    assert.deepEqual(registrations(f.service, trigger.trigger_id), binding)
    assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM triggers').get().n, 1)
    assert.equal(f.service.database.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='execution.request_bound'").get().n, 1)
    assert.deepEqual(f.calls, [])
  } finally { release.resolve(); await settled; await peer.dispose() }
  assert.ok((await first).executionId)
  assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM executions').get().n, 1)
  assert.deepEqual(f.calls, [])
})

test('independent different request IDs still protect a task occupied during discovery', { timeout: 10_000 }, async t => {
  const f = await fixture(t), peer = await peerFixture(f)
  const args = { ...request, intent: 'continue', limit: 3 }
  const task = f.service.ledger.createTask({ objective: args.objective, acceptance: ['Verify'] })
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), read = f.service.readQuery.bind(f.service)
  f.service.readQuery = async (...params) => { if (params[0] === 'discover') { entered.resolve(); await release.promise } return read(...params) }
  const first = f.service.operate(args, f.scope), settled = Promise.allSettled([first])
  try {
    await entered.promise
    const accepted = await peer.operate({ ...args, requestId: 'competing-request' }, f.scope)
    assert.ok(accepted.executionId)
    release.resolve()
    assert.equal((await first).code, 'EXECUTION_SESSION_BUSY')
  } finally { release.resolve(); await settled; await peer.dispose() }
  const db = f.service.database.db
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM executions').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0)
  assert.equal(db.prepare('SELECT task_state FROM tasks WHERE task_id=?').get(task.taskId).task_state, 'open')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM triggers').get().n, 2)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='execution.request_bound'").get().n, 2)
  assert.deepEqual(f.calls, [])
})

for (const state of ['running', 'succeeded', 'failed']) test(`another instance's ${state} execution is replayed after discovery`, { timeout: 10_000 }, async t => {
  const f = await fixture(t), peer = await peerFixture(f)
  const args = { ...request, intent: 'continue', limit: 3 }
  f.service.ledger.createTask({ objective: args.objective, acceptance: ['Verify'] })
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), read = f.service.readQuery.bind(f.service)
  f.service.readQuery = async (...params) => { if (params[0] === 'discover') { entered.resolve(); await release.promise } return read(...params) }
  const first = f.service.operate(args, f.scope), settled = Promise.allSettled([first])
  try {
    await entered.promise
    const run = await peer.operate(args, f.scope)
    if (state === 'succeeded') complete(peer, run)
    if (state === 'failed') peer.ledger.transitionExecution(run.executionId, 'failed', { expectedState: 'running' })
    const before = businessRows(peer)
    release.resolve()
    const replay = await first
    assert.equal(replay.executionId, run.executionId)
    assert.equal(replay.executionState, state)
    assert.deepEqual(businessRows(peer), before)
  } finally { release.resolve(); await settled; await peer.dispose() }
})
