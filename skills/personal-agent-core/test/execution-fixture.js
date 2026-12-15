/** Execution request admission and replay against private ledgers and simulated native adapters. */
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PersonalAgentService } from '../lib/service.js'
import { resolveConfig } from '../lib/config.js'
import { ExecutionResults } from '../lib/execution-results.js'

const request = { action: 'execute', query: '账单 发票', objective: '查看新日程', worker: 'internal', intent: 'new', mutatesWorkspace: false, requestId: 'review-retry' }
const executionOf = result => result.executionId ?? result.executions?.at(-1)?.executionId
const businessRows = service => Object.fromEntries(['projects', 'project_locations', 'project_aliases', 'workspace_baselines', 'tasks', 'task_sources', 'task_sessions', 'execution_sessions', 'route_decisions', 'executions', 'outbox']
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
    service.fixtureTransport = service.adapter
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

import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'

function baselineBarrier(t, service, root, leaseState='active') {
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), original = fs.realpath
  let paused = false, failure = null
  fs.realpath = async (...args) => {
    if (!paused && args[0] === root && service.database.db.prepare('SELECT 1 FROM leases WHERE lease_state=?').get(leaseState)) {
      paused = true; entered.resolve(); await release.promise
      if (failure) throw failure
    }
    return original(...args)
  }
  syncBuiltinESMExports()
  const restore = () => { release.resolve(); fs.realpath = original; syncBuiltinESMExports() }
  t.after(restore)
  return { entered, release, restore, fail(error) { failure=error } }
}

function codexBarrier(service, calls, after = 'thread/start') {
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), canonical = service.canonicalWorkspacePath.bind(service)
  let paused = false
  service.canonicalWorkspacePath = async (...args) => {
    if (!paused && calls.some(call => call.method === after) && service.database.db.prepare("SELECT 1 FROM executions e JOIN outbox o USING(execution_id) WHERE o.method=? AND e.result_class='control_acknowledged'").get(after)) {
      paused = true; entered.resolve(); await release.promise
    }
    return canonical(...args)
  }
  return { entered, release }
}

const confirmed = result => result.executionState === 'succeeded' && !result.incomplete && !result.pending && !result.attentionRequired
const counts = service => Object.fromEntries(['tasks','executions','outbox','triggers','workspace_baselines','leases'].map(table => [table, service.database.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]))
const waitEntered = (gate, run) => Promise.race([gate.entered.promise, run.then(result => assert.fail('Preflight was skipped: '+JSON.stringify(result)))])

function nativeAdapter(f) {
  const adapter=f.service.adapter
  adapter.request=async (method,params)=>{
    f.calls.push({method,params})
    if (method==='thread/read') return {thread:{id:params.threadId,cwd:f.root,turns:[{id:'boundary',status:'completed'}]}}
    if (method==='thread/start') return {cwd:f.root,runtimeWorkspaceRoots:[f.root],thread:{id:'created-thread',cwd:f.root}}
    if (method==='thread/resume') return {cwd:f.root,runtimeWorkspaceRoots:[f.root],thread:{id:params.threadId,cwd:f.root}}
    if (method==='thread/fork') return {cwd:f.root,runtimeWorkspaceRoots:[f.root],thread:{id:'forked-thread',forkedFromId:params.threadId,cwd:f.root}}
    if (method==='turn/start') return {thread:{id:params.threadId},turn:{id:'objective-turn',status:'inProgress'}}
    if (method==='turn/steer') return {turnId:params.expectedTurnId}
    throw new Error('Unexpected '+method)
  }
  return adapter
}
function nativeWork(f,kind,{completed=false}={}) {
  const task=f.service.ledger.createTask({objective:request.objective,state:completed?'completed':'open',acceptance:['Verify']})
  const args={...workerRequest(f,'codex'),taskId:task.taskId,mutatesWorkspace:true}
  if (kind!=='new') {
    const session=f.service.ledger.upsertSession({system:'codex',externalId:'original-thread',cwd:f.root,sourceKind:'app_server_thread',durability:'durable'})
    f.service.ledger.attachTaskSession(task.taskId,session.sessionRefId,{relation:'executor'})
  }
  if (kind==='fork') {
    args.sessionAction='fork';args.sessionChangeQuote='Please fork'
    f.agent.session.deriveMessages=()=>[{role:'user',source:{kind:'user'},content:[{type:'text',text:'Please fork'}]}]
  }
  return args
}
function callBarrier(adapter,method) {
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),request=adapter.request
  adapter.request=async (...params)=>{
    if (params[0]===method) {entered.resolve();await release.promise}
    return request(...params)
  }
  return {entered,release}
}
const mutationCalls=f=>f.calls.filter(call=>call.method!=='thread/read')

import { fork } from 'node:child_process'
import { once } from 'node:events'
async function crashedOwner(t,f,stage,args) {
  const child=fork(new URL('./fixtures/execution-request-child.mjs',import.meta.url),[f.root,stage,JSON.stringify(args)],{stdio:['ignore','pipe','pipe','ipc']})
  const exited=once(child,'exit')
  let diagnostics=''
  child.stderr.on('data',chunk=>{diagnostics+=chunk.toString()})
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await exited})
  const ready=once(child,'message')
  const [message]=await Promise.race([ready,exited.then(()=>assert.fail('Fixture exited before barrier: '+diagnostics))])
  assert.equal(message.stage,stage)
  assert.equal(f.service.database.db.isTransaction,false)
  child.kill('SIGKILL')
  const [code,signal]=await exited
  assert.equal(code,null);assert.equal(signal,'SIGKILL')
}

export { fixture, peerFixture, workerRequest, request, executionOf, businessRows, baselineBarrier, codexBarrier, confirmed, counts, waitEntered, nativeAdapter, nativeWork, callBarrier, mutationCalls, crashedOwner }
