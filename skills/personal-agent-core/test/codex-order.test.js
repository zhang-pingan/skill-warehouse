/** Exercise receipt ordering and recovery observations through the native adapter on a private ledger. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, nativeWork, executionOf, baselineBarrier, peerFixture } from './execution-fixture.js'

const operator = f => ({ ...f.scope, codexMutationAuthority:true })
const inspect = { action:'reconcile_execution', proof:'quiescent', acceptanceSummary:'Checked the synthetic workspace and external writer.' }
const count = (s, from) => s.database.db.prepare('SELECT count(*) AS n FROM '+from).get().n
const state = (s,id) => s.database.db.prepare(`SELECT e.execution_state,o.outbox_state,q.request_state,q.operation_accepted,l.lease_state,
  (SELECT count(*) FROM execution_request_claims WHERE trigger_id=q.trigger_id) AS claims
  FROM executions e JOIN outbox o USING(execution_id) JOIN leases l USING(execution_id)
  JOIN execution_requests q ON q.operation_execution_id=e.execution_id WHERE e.execution_id=?`).get(id)

async function setup(t,kind='new',retry=false) {
  const f=await fixture(t,{defaultWorkerPriority:'codex'}), s=f.service
  s.updateRuntimeSettings({inboxRetryEnabled:retry,inboxBatchSize:1,inboxRetryLimit:1})
  assert.equal(s.config.inboxRetryEnabled,retry)
  const args=nativeWork(f,kind)
  if (kind==='fork') s.flags.set('routing.fork',true)
  const adapter=s.adapter=s.dispatcher.adapter=s.approvals.adapter=s.fixtureTransport
  const calls=[], reads=[]
  const threadId=kind==='new'?'new-thread':kind==='fork'?'forked-thread':'original-thread', turnId='known-turn'
  const ready=epoch=>{
    adapter.initialized=true
    adapter.connectionEpoch=epoch
    adapter.emit('ready',s.ownership.connection())
  }
  const deliver=(message,epoch=adapter.connectionEpoch)=>adapter.onMessage(Buffer.from(JSON.stringify(message)),epoch)
  const turn=(status,id=turnId)=>({id,status,items:[]})
  const notice=(status,id=turnId,extra={},epoch)=>deliver({method:status==='inProgress'?'turn/started':'turn/completed',
    params:{threadId,turn:turn(status,id),...extra}},epoch)
  const close=async()=>{
    adapter.onClose(adapter.connectionEpoch,1006,'Disconnected')
    await Promise.allSettled([...s.inFlightOperations])
  }
  const wire={ready,close,deliver,notice,calls,reads,threadId,turnId,sendTurn:reply=>reply(),read:'error',resume:'error'}
  let sent=false
  adapter.close=async()=>{}
  adapter.ws={readyState:1,send(text,done){
    const {id,method,params}=JSON.parse(text)
    calls.push(method)
    const epoch=adapter.connectionEpoch
    queueMicrotask(()=>{
      done()
      const reply=result=>deliver({id,result},epoch)
      const thread={id:threadId,cwd:f.root}
      const setup={cwd:f.root,runtimeWorkspaceRoots:[f.root],thread}
      if (method==='thread/start') return reply(setup)
      if (method==='turn/start') {
        assert.equal(params.threadId,threadId)
        sent=true
        return wire.sendTurn(()=>reply({thread,turn:turn('inProgress')}))
      }
      if (!sent) {
        assert.equal(params.threadId,'original-thread')
        const original={id:'original-thread',cwd:f.root}
        if (method==='thread/read') return reply({thread:{...original,turns:[turn('completed','previous')]}})
        if (method==='thread/resume') return reply({...setup,thread:original})
        if (method==='thread/fork') return reply({...setup,thread:{...thread,forkedFromId:original.id}})
      }
      assert.ok(['thread/read','thread/resume'].includes(method))
      assert.equal(params.threadId,threadId)
      const status=method==='thread/read'?wire.read:wire.resume
      if (status==='error') return deliver({id,error:{code:-32000,message:'Simulated failure of '+method}},epoch)
      reads.push([method,threadId,turnId,status])
      reply({thread:{...thread,turns:[turn(status)]}})
    })
  }}
  ready(1)
  return {f,s,args,wire,adapter,execute:()=>f.service.operate(args,operator(f))}
}

const assertHeld = (s,id,execution='reconciling') => {
  assert.deepEqual({...state(s,id)},{execution_state:execution,outbox_state:'acknowledged',request_state:'submitted',
    operation_accepted:1,lease_state:'recovery_hold',claims:3})
  assert.equal(count(s,"events WHERE event_type='execution.reconciled'"),0)
  assert.equal(count(s,"evidence WHERE source_type='recovery_inspection'"),0)
  assert.throws(()=>s.assertMemoryWorkersIdle(),{code:'MEMORY_WORKERS_ACTIVE'})
}

async function whileInspecting(t,{s,f},id,during) {
  const barrier=baselineBarrier(t,s,f.root,'recovery_hold')
  const outcome=s.operate({...inspect,executionId:id},operator(f)).catch(error=>({error}))
  try {
    await Promise.race([barrier.entered.promise,outcome.then(()=>assert.fail('Workspace inspection did not run'))])
    assert.equal(s.database.db.isTransaction,false)
    await during()
  } finally { barrier.restore() }
  return outcome
}

test('a second exact running read invalidates inspection even if the same owner cannot resubscribe',async t=>{
  const env=await setup(t), {s,f,execute,wire,args}=env
  const id=executionOf(await execute())
  await wire.close()
  wire.ready(2)
  assert.equal((await s.reconcileExecutions()).unresolved,1)
  assertHeld(s,id)
  wire.read='inProgress'
  const outcome=await whileInspecting(t,env,id,async()=>{
    assert.deepEqual(await s.reconcileExecutions(),{examined:1,running:0,terminal:0,unresolved:1})
    assertHeld(s,id)
  })
  assert.deepEqual(wire.calls,['thread/start','turn/start','thread/read','thread/read','thread/resume'])
  assert.deepEqual(wire.reads,[['thread/read',wire.threadId,wire.turnId,'inProgress']])
  const other=s.ledger.createTask({objective:'Independent writer',acceptance:['Verify']})
  const next=()=>f.service.operate({...args,taskId:other.taskId,objective:other.objective,worker:'internal',requestId:'other'},f.scope)
  await assert.rejects(next(),{code:'LEASE_CONFLICT'})
  assert.equal(outcome.error?.code,'CODEX_RECOVERY_UNSAFE')
  assertHeld(s,id)
  assert.equal((await execute()).needsReconciliation,true)
  await s.operate({...inspect,executionId:id,acceptanceSummary:'Rechecked writer after the latest running observation.'},operator(f))
  assert.equal(state(s,id).lease_state,'released')
  assert.ok((await next()).executionId)
})

async function assertTerminal(env,id,expected='succeeded') {
  const {s,wire,execute}=env
  assert.deepEqual({...state(s,id)},{execution_state:expected,outbox_state:'acknowledged',request_state:'submitted',
    operation_accepted:1,lease_state:'released',claims:0})
  assert.equal(count(s,'execution_results'),1)
  assert.equal(count(s,"evidence WHERE source_type='worker_terminal'"),1)
  assert.equal(count(s,"acceptance_results WHERE state='pending'"),1)
  assert.equal(count(s,"attention_items WHERE state='open'"),0)
  const calls=[...wire.calls]
  const replay=await execute()
  assert.equal(replay.executionId,id)
  assert.equal(replay.executionState,expected)
  assert.equal(replay.taskSubmitted,true)
  assert.equal(replay.result.state,expected)
  assert.equal(replay.result.threadId,wire.threadId)
  assert.equal(replay.result.turnId,wire.turnId)
  assert.deepEqual(wire.calls,calls)
  s.assertMemoryWorkersIdle()
}

for (const kind of ['new','resume']) test('automatic retries disabled, completion during '+kind+' dispatch',async t=>{
  const env=await setup(t,kind), {s,wire,execute}=env
  wire.sendTurn=reply=>{
    wire.notice('inProgress')
    if (kind==='resume') wire.notice('completed')
    reply()
    if (kind==='new') wire.notice('completed')
  }
  const id=executionOf(await execute())
  await Promise.allSettled([...s.inFlightOperations])
  assert.deepEqual(wire.calls,kind==='new'?['thread/start','turn/start']:['thread/read','thread/read','thread/resume','turn/start'])
  await assertTerminal(env,id)
  assert.equal(count(s,'inbox WHERE processed_at IS NULL OR retry_attempts<>0 OR process_error IS NOT NULL'),0)
})

async function disconnected(t) {
  const env=await setup(t), {s,wire,execute}=env
  const id=executionOf(await execute())
  await wire.close()
  wire.ready(2)
  assert.equal((await s.reconcileExecutions()).unresolved,1)
  assertHeld(s,id)
  return {...env,id}
}

test('repeated running observations with identical timestamps survive failed subscriptions and restart',async t=>{
  const env=await disconnected(t), {s,wire,id,f,execute,adapter}=env
  s.ledger.clock=()=>Date.UTC(2026,0,1)
  wire.read='inProgress'
  const versions=new Set()
  const observe=async()=>{
    assert.equal((await s.reconcileExecutions()).unresolved,1)
    const {protection,needsReconciliation}=await execute()
    assert.ok(needsReconciliation)
    assert.equal(protection.subscriptionState,'unconfirmed')
    const {eventId,...record}=protection.lastRunningObservation
    assert.deepEqual(record,{source:'thread/read',status:'inProgress',threadId:wire.threadId,turnId:wire.turnId,
      instanceId:s.ownership.id,adapterInstanceId:adapter.adapterInstanceId,connectionEpoch:2})
    assert.ok(eventId && !versions.has(eventId))
    versions.add(eventId)
    assertHeld(s,id)
  }
  await observe()
  for (let i=0;i<2;i++) {
    const outcome=await whileInspecting(t,env,id,observe)
    assert.equal(outcome.error?.code,'CODEX_RECOVERY_UNSAFE')
    assert.match(outcome.error.message,/最新原生状态/)
    assertHeld(s,id)
  }
  assert.equal(count(s,"events WHERE event_type='execution.native_running_observed'"),3)
  assert.equal(s.database.db.prepare("SELECT count(DISTINCT occurred_at) AS n FROM events WHERE event_type='execution.native_running_observed'").get().n,1)
  assert.deepEqual(wire.calls,['thread/start','turn/start','thread/read',...Array(3).fill(['thread/read','thread/resume']).flat()])
  const before=(await execute()).protection.lastRunningObservation
  await f.restart()
  assert.deepEqual((await execute()).protection.lastRunningObservation,before)
  assertHeld(f.service,id)
  const input={...inspect,executionId:id,proof:'isolated_worktree',acceptanceSummary:'Verified isolation after the most recent observation.'}
  const closed=await f.service.operate(input,operator(f))
  assert.equal((await f.service.operate(input,operator(f))).evidenceId,closed.evidenceId)
  assert.equal(count(f.service,"events WHERE event_type='execution.reconciled'"),1)
  assert.equal(count(f.service,"evidence WHERE source_type='recovery_inspection'"),1)
  assert.equal(state(f.service,id).claims,0)
  assert.equal(state(f.service,id).lease_state,'released')
  assert.deepEqual(f.calls,[])
})

for (const change of ['subscribe','started','completed','epoch','claims']) test('operator revalidates concurrent '+change,async t=>{
  const env=await disconnected(t), {s,wire,id,execute}=env
  const outcome=await whileInspecting(t,env,id,async()=>{
    if (change==='subscribe') {
      wire.read=wire.resume='inProgress'
      assert.equal((await s.reconcileExecutions()).running,1)
    } else if (change==='epoch') wire.ready(3)
    else if (change==='claims') {
      s.database.db.prepare("UPDATE execution_request_claims SET resource_key='session:changed' WHERE resource_key LIKE 'session:%'").run()
    } else wire.notice(change==='started'?'inProgress':'completed')
  })
  assert.equal(outcome.error?.code,'CODEX_RECOVERY_UNSAFE')
  assert.equal(count(s,"evidence WHERE source_type='recovery_inspection'"),0)
  assert.equal(count(s,"events WHERE event_type='execution.reconciled'"),0)
  assert.deepEqual(wire.calls,['thread/start','turn/start','thread/read',...(change==='subscribe'?['thread/read','thread/resume']:[])])
  if (change==='completed') return assertTerminal(env,id)
  assertHeld(s,id,['started','subscribe'].includes(change)?'running':'reconciling')
  assert.equal((await execute()).taskSubmitted,true)
})

test('unrelated ledger changes, stale frames and an unauthorized peer cannot invalidate a fresh inspection',async t=>{
  const env=await disconnected(t), {s,f,id,wire}=env
  const peer=await peerFixture(f)
  peer.adapter={...peer.adapter,adapterInstanceId:'peer',connectionEpoch:3,request:async()=>assert.fail('Peer must not read this turn')}
  try {
    const outcome=await whileInspecting(t,env,id,async()=>{
      assert.equal((await peer.reconcileExecutions()).examined,0)
      await assert.rejects(peer.operate({...inspect,executionId:id},operator(f)),/owner|owned/)
      wire.notice('inProgress',wire.turnId,{},1)
      peer.ledger.appendEvent('execution','unrelated','execution.native_running_observed',{status:'inProgress'})
      assert.equal(s.codexRecovery.latestRunning(id),null)
    })
    assert.ok(outcome.reconciled)
    assert.equal(state(s,id).lease_state,'released')
    assert.deepEqual(wire.calls,['thread/start','turn/start','thread/read'])
    assert.equal(count(s,"events WHERE event_type='execution.reconciled'"),1)
  } finally { await peer.dispose() }
})

for (const [kind,order,retry,status] of [
  ['new','reply-first',false,'completed'],
  ['new','same-batch',true,'failed'],
  ['new','terminal-first',false,'interrupted'],
  ['resume','terminal-first',true,'completed'],
  ['resume','same-batch',false,'interrupted'],
  ['fork','terminal-first',false,'completed'],
  ['fork','reply-first',true,'failed'],
  ['resume','after-commit',false,'completed'],
]) test(`${kind} ${order} ${status} with retries ${retry} settles once`,async t=>{
  const env=await setup(t,kind,retry), {s,f,execute,wire}=env
  let deliveries=0
  const notify=s.results.kick.bind(s.results)
  s.results.kick=()=>{deliveries++;return notify()}
  wire.sendTurn=reply=>{
    if (order==='reply-first') reply()
    wire.notice('inProgress')
    wire.notice('inProgress')
    if (order==='same-batch'||order==='after-commit') reply()
    if (order!=='after-commit') wire.notice(status)
    if (order==='terminal-first') reply()
  }
  const id=executionOf(await execute())
  if (order==='after-commit') wire.notice(status)
  const expected=status==='completed'?'succeeded':status
  await assertTerminal(env,id,expected)
  wire.notice(status)
  wire.notice(status,wire.turnId,{eventId:'duplicate'})
  wire.notice('inProgress',wire.turnId,{eventId:'late'})
  await Promise.allSettled([...s.inFlightOperations])
  await assertTerminal(env,id,expected)
  assert.equal(count(s,"inbox WHERE processed_at IS NULL OR retry_attempts<>0 OR process_error IS NOT NULL"),0)
  assert.equal(deliveries,1)
  assert.equal(wire.calls.filter(method=>method==='turn/start').length,1)
  assert.equal(wire.calls.filter(method=>method==='thread/fork').length,kind==='fork'?1:0)
  const result=(await execute()).result
  await f.restart()
  assert.deepEqual((await execute()).result,result)
  assert.deepEqual(f.calls,[])
})

test('direct turn on a ready thread consumes its first pending terminal after the receipt',async t=>{
  const {s,f,wire,args}=await setup(t,'resume')
  s.threadEpochs.set(wire.threadId,s.adapter.connectionEpoch)
  const session=s.database.db.prepare("SELECT session_ref_id FROM session_refs WHERE system='codex' AND external_id=?").get(wire.threadId)
  wire.sendTurn=reply=>{wire.notice('inProgress');wire.notice('completed');reply()}
  const result=await s.dispatchCodex({taskId:args.taskId,method:'turn/start',params:{threadId:wire.threadId,input:[]},
    workspacePath:f.root,executionSessions:[{sessionRefId:session.session_ref_id,role:'executor'}]})
  assert.deepEqual(wire.calls,['turn/start'])
  assert.equal(s.database.db.prepare('SELECT execution_state FROM executions WHERE execution_id=?').get(result.executionId).execution_state,'succeeded')
  assert.equal(count(s,'execution_results'),1)
  assert.equal(count(s,"leases WHERE lease_state='released'"),1)
  assert.equal(count(s,'inbox WHERE processed_at IS NULL OR retry_attempts<>0'),0)
})

test('immediate projection reads only the current receipt, without scanning historical or peer Inbox rows',async t=>{
  const env=await setup(t,'resume'), {s,f,wire,execute,adapter}=env, db=s.database.db
  const peer=await peerFixture(f)
  peer.adapter={...peer.adapter,adapterInstanceId:'peer',connectionEpoch:8}
  peer.registerCodexConnection(peer.ownership.connection())
  const payload={threadId:wire.threadId,turn:{id:wire.turnId,status:'failed',items:[]}}
  const record=(connection,key,method='turn/completed')=>s.ledger.recordInbox({...connection,method,payload,dedupeKey:key})
  const own=s.ownership.connection()
  const rows=()=>db.prepare("SELECT * FROM inbox WHERE dedupe_key LIKE 'fixture-%' ORDER BY inbox_id").all()
  const original=s.ledger.pendingInbox.bind(s.ledger)
  let scans=0
  s.ledger.pendingInbox=(...args)=>{scans++;return original(...args)}
  try {
    record(own,'fixture-historical')
    record(peer.ownership.connection(),'fixture-other-instance')
    record(peer.ownership.connection(),'fixture-peer-approval','item/fileChange/requestApproval')
    record({...own,connectionEpoch:0},'fixture-prior-epoch')
    db.exec("UPDATE inbox SET retry_attempts=1,process_error='prior error' WHERE dedupe_key='fixture-historical'")
    let untouched
    wire.sendTurn=reply=>{
      record(own,'fixture-unrelated-insert')
      untouched=rows()
      wire.notice('failed',wire.turnId,{},0)
      wire.notice('failed','previous')
      wire.notice('inProgress')
      wire.notice('completed')
      reply()
      wire.notice('failed','future')
    }
    const id=executionOf(await execute())
    await assertTerminal(env,id)
    assert.equal(scans,0)
    assert.deepEqual(rows(),untouched)
    const ours=db.prepare("SELECT * FROM inbox WHERE dedupe_key NOT LIKE 'fixture-%' ORDER BY rowid").all()
    assert.equal(ours.length,4)
    for (const row of ours) {
      const params=JSON.parse(row.payload_json)
      assert.equal(params.threadId,wire.threadId)
      assert.equal(!!row.processed_at,params.turn.id===wire.turnId)
      assert.equal(row.adapter_instance_id,adapter.adapterInstanceId)
      assert.equal(row.connection_epoch,1)
      assert.equal(row.retry_attempts,0)
    }
  } finally { await peer.dispose() }
})

for (const initial of [true,false]) test('receipt wait survives settings change, initial retries '+initial,async t=>{
  const env=await setup(t,'resume',initial), {s,wire,execute,adapter}=env
  const entered=Promise.withResolvers(), release=Promise.withResolvers()
  wire.sendTurn=reply=>{
    wire.notice('inProgress')
    wire.notice('completed')
    wire.notice('completed')
    entered.resolve()
    release.promise.then(reply)
  }
  const run=execute()
  try {
    await Promise.race([entered.promise,run.then(()=>assert.fail('No RPC'))])
    s.updateRuntimeSettings({inboxRetryEnabled:!initial,inboxBatchSize:10,inboxRetryLimit:5})
    assert.equal(s.config.inboxRetryEnabled,!initial)
    assert.equal(s.database.db.isTransaction,false)
    assert.equal((await s.retryInboxProjections()).examined,0)
    assert.equal(count(s,'inbox WHERE processed_at IS NULL AND retry_attempts=0 AND process_error IS NULL'),2)
    assert.equal(count(s,'execution_results'),0)
    assert.equal(count(s,"leases WHERE lease_state='active'"),1)
    const concurrent=s.retryInboxProjections()
    release.resolve()
    const [done]=await Promise.all([run,concurrent])
    await assertTerminal(env,executionOf(done))
    assert.equal(count(s,'inbox WHERE processed_at IS NULL OR retry_attempts<>0 OR process_error IS NOT NULL'),0)
    assert.equal(adapter.turnDispatches.size,0)
    assert.deepEqual(wire.calls,['thread/read','thread/read','thread/resume','turn/start'])
  } finally {release.resolve();await run}
})

test('receipt handling preserves a real terminal projection failure until explicit retry',async t=>{
  const env=await setup(t,'resume'), {s,wire,execute}=env, db=s.database.db
  db.exec("CREATE TEMP TRIGGER fail_result BEFORE INSERT ON execution_results BEGIN SELECT RAISE(ABORT,'unavailable result store'); END")
  wire.sendTurn=reply=>{wire.notice('inProgress');reply();wire.notice('completed')}
  const id=executionOf(await execute())
  const row=()=>db.prepare("SELECT * FROM inbox WHERE method='turn/completed'").get()
  assert.equal(row().processed_at,null)
  assert.match(row().process_error,/unavailable result store/)
  assert.equal(row().retry_attempts,0)
  assert.equal(count(s,"attention_items WHERE state='open' AND kind='projection_failed'"),1)
  assert.equal(count(s,"evidence WHERE source_type='worker_terminal'"),0)
  assert.equal(count(s,'execution_results'),0)
  assert.equal(count(s,'acceptance_results'),0)
  assert.equal(state(s,id).lease_state,'active')
  assert.equal(state(s,id).claims,4)
  db.exec('DROP TRIGGER fail_result')
  assert.equal((await s.retryInboxProjections()).completed,1)
  await assertTerminal(env,id)
  assert.equal(row().retry_attempts,1)
  assert.ok(row().processed_at)
  assert.equal(row().process_error,null)
  assert.equal((await s.retryInboxProjections()).examined,0)
})

test('a reused thread with no receipt leaves early broadcasts unassigned and retains protection',async t=>{
  const {s,wire,execute,adapter}=await setup(t,'resume')
  wire.sendTurn=()=>{
    wire.notice('inProgress')
    wire.notice('completed')
    adapter.onClose(1,1006,'Missing receipt')
  }
  const id=executionOf(await execute())
  await Promise.allSettled([...s.inFlightOperations])
  assert.equal(adapter.turnDispatches.size,0)
  assert.equal(s.codexRecovery.identity(id),null)
  assert.equal(state(s,id).outbox_state,'uncertain')
  assert.equal(state(s,id).lease_state,'recovery_hold')
  assert.equal(state(s,id).claims,4)
  assert.equal(count(s,'execution_results'),0)
  assert.equal(count(s,'inbox WHERE processed_at IS NULL AND retry_attempts=0'),2)
  wire.ready(2)
  assert.equal((await s.reconcileExecutions()).unresolved,1)
  assert.equal((await execute()).taskSubmitted,false)
  assert.deepEqual(wire.calls,['thread/read','thread/read','thread/resume','turn/start'])
})

test('repeated projections and late starts deliver one durable notice to the simulated main session',async t=>{
  const env=await setup(t,'resume'), {s,wire,execute}=env
  const prompts=[]
  s.mainSession={binding:()=>({session_id:'main'}),ensure:async()=>({sessionId:'main',version:1,
    agent:{session:{},status:'idle',inbox:{nextTurn:[],nextStep:[]}}})}
  s.results.projection={stateOf:()=>({})}
  s.context.sessionController={prompt:async input=>prompts.push(input)}
  s.context.sessionPersistence={flush:async()=>{}}
  wire.sendTurn=reply=>{
    wire.notice('completed')
    wire.notice('completed',wire.turnId,{eventId:'second'})
    reply()
    wire.notice('inProgress')
  }
  const id=executionOf(await execute())
  await s.results.kick()
  await assertTerminal(env,id)
  wire.notice('completed',wire.turnId,{eventId:'third'})
  await s.retryInboxProjections()
  await s.results.kick()
  const delivery=s.database.db.prepare('SELECT * FROM execution_results WHERE execution_id=?').get(id)
  assert.equal(delivery.delivery_state,'delivered')
  assert.deepEqual(prompts.map(p=>p.requestId),[delivery.request_id])
  assert.equal(s.database.db.prepare("SELECT count(*) AS n FROM events WHERE event_type='execution.succeeded' AND aggregate_id=?").get(id).n,1)
  assert.equal(count(s,'inbox WHERE processed_at IS NULL OR retry_attempts<>0'),0)
  await assertTerminal(env,id)
})
