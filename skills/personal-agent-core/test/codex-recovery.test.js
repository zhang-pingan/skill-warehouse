/** Exercise dispatch, real adapter event ordering and takeover on isolated ledgers. */
import test from 'node:test'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fixture, nativeWork, crashedOwner, executionOf, peerFixture, callBarrier, baselineBarrier } from './execution-fixture.js'

const config = { defaultWorkerPriority:'codex' }
const scope = f => ({ ...f.scope, codexMutationAuthority:true })
const inspect = { action:'reconcile_execution', proof:'quiescent', acceptanceSummary:'Independently checked that the mock writer is idle.' }
const state = s => s.database.db.prepare(`SELECT e.execution_id,e.execution_state,e.result_class,o.*,l.lease_state,q.request_state,
  q.operation_accepted,q.owner_token,c.instance_id,a.approval_state,
  (SELECT count(*) FROM execution_request_claims WHERE trigger_id=q.trigger_id) claims
  FROM executions e JOIN outbox o USING(execution_id) JOIN leases l USING(execution_id)
  JOIN execution_requests q ON q.operation_execution_id=e.execution_id LEFT JOIN codex_execution_connections c USING(execution_id)
  LEFT JOIN approvals a USING(execution_id) WHERE o.method='turn/start'`).get()
const count = (s, from) => s.database.db.prepare('SELECT count(*) AS n FROM '+from).get().n
const threadId = 'new-thread', turnId = 'known-turn'
const turn = status => ({ id:turnId, status, items:[] })
const terminal = (status='completed') => ({ method:'turn/completed', params:{threadId,turn:turn(status)} })

function transport(f, mode, status='completed') {
  const s=f.service, adapter=s.adapter=s.dispatcher.adapter=s.approvals.adapter=s.fixtureTransport
  const ready=epoch=>{
    adapter.initialized=true
    adapter.connectionEpoch=epoch
    adapter.emit('ready',s.ownership.connection())
  }
  const deliver=(message,epoch=adapter.connectionEpoch)=>adapter.onMessage(Buffer.from(JSON.stringify(message)),epoch)
  const close=()=>adapter.onClose(1,1006,'lost')
  const calls=[]
  adapter.close=async()=>{}
  adapter.ws={readyState:1,send(text,done){
    const {id,method,params}=JSON.parse(text)
    calls.push(method)
    queueMicrotask(()=>{
      done()
      const reply=result=>deliver({id,result})
      if (method==='thread/start') return reply({thread:{id:threadId,cwd:f.root},cwd:f.root,runtimeWorkspaceRoots:[f.root]})
      assert.equal(params.threadId,threadId)
      if (method==='turn/start') {
        if (mode==='missing') return reply({thread:{id:threadId}})
        if (mode==='terminal') deliver(terminal())
        else deliver({method:'turn/started',params:{threadId,turn:turn('inProgress')}})
        if (mode==='conflict') return reply({thread:{id:threadId},turn:{id:'different',status:'inProgress'}})
        if (mode==='ambiguous') deliver({method:'turn/started',params:{threadId,turn:{id:'other',status:'inProgress'}}})
        if (mode==='receipt') return reply({thread:{id:threadId},turn:turn('inProgress')})
        if (mode==='timeout') return adapter.rejectPending(1,()=>Object.assign(new Error('RPC timeout'),{deliveryUnknown:true,code:'RPC_TIMEOUT'}))
        return close()
      }
      assert.ok(['thread/read','thread/resume'].includes(method))
      return reply({thread:{id:threadId,turns:[turn(status),{id:'later',status:'completed'}]}})
    })
  }}
  ready(1)
  return { ready, close, calls, deliver }
}

for (const [mode,status] of [['receipt','completed'],['lost','completed'],['lost','failed'],['lost','interrupted'],['lost','inProgress']]) {
  test(`native ${status} with RPC mode ${mode} preserves submission and original RPC evidence`,async t=>{
    const f=await fixture(t,config), s=f.service, args=nativeWork(f,'new'), wire=transport(f,mode,status)
    const id=executionOf(await s.operate(args,scope(f)))
    if (mode==='receipt') wire.close()
    await Promise.allSettled([...s.inFlightOperations])
    assert.equal(state(s).outbox_state,mode==='receipt'?'acknowledged':'uncertain')
    assert.equal(state(s).lease_state,'recovery_hold')
    assert.equal(count(s,"inbox WHERE method='turn/started' AND processed_at IS NOT NULL"),1)
    assert.throws(()=>s.assertMemoryWorkersIdle(),{code:'MEMORY_WORKERS_ACTIVE'})
    wire.ready(2)
    const running=status==='inProgress', expected=running?'running':status==='completed'?'succeeded':status
    const summary=await s.reconcileExecutions()
    assert.equal(summary[running?'running':'terminal'],1)
    const row=state(s), replay=await s.operate(args,scope(f))
    assert.equal(row.execution_id,id)
    assert.equal(row.execution_state,expected)
    assert.equal(row.operation_accepted,1)
    assert.equal(row.request_state,'submitted')
    assert.equal(row.outbox_state,'acknowledged')
    assert.equal(!!row.acknowledged_at,mode==='receipt')
    assert.equal(!!row.external_result_json,mode==='receipt')
    assert.equal(replay.taskSubmitted,true)
    assert.equal(replay.receiptOrigin,mode==='receipt'?'rpc':'native')
    assert.equal(replay.rpcAcknowledged,mode==='receipt')
    assert.equal(replay.rpcResultRecorded,mode==='receipt')
    assert.equal(replay.needsReconciliation,false)
    assert.ok(!replay.incomplete && !replay.attentionRequired)
    assert.equal((await s.reconcileExecutions()).examined,0)
    assert.deepEqual(wire.calls,['thread/start','turn/start','thread/read',...(running?['thread/resume']:[])])
    if (running) {
      assert.ok(row.claims>0)
      assert.equal(row.lease_state,'recovery_hold')
      await assert.rejects(s.operate({...inspect,executionId:id},scope(f)))
      wire.deliver(terminal())
    }
    assert.equal(state(s).claims,0)
    assert.equal(state(s).lease_state,'released')
    assert.equal(count(s,"acceptance_results WHERE state='passed'"),0)
    const result=await s.operate(args,scope(f))
    assert.equal(result.result.state,running?'succeeded':expected)
    wire.deliver(terminal('failed'),1)
    wire.deliver(terminal(running?'completed':status))
    assert.equal(count(s,'execution_results'),1)
    assert.equal(count(s,"evidence WHERE source_type='worker_terminal'"),1)
    s.assertMemoryWorkersIdle()
    await f.restart()
    const again=await f.service.operate(args,scope(f))
    assert.equal(again.taskSubmitted,true)
    assert.equal(again.executionId,id)
    assert.deepEqual(again.result,result.result)
    f.service.assertMemoryWorkersIdle()
    assert.deepEqual(f.calls,[])
  })
}

for (const stage of ['approval','running','waiting_user']) test('live peer takes over after death during '+stage,{timeout:12000},async t=>{
  const f=await fixture(t,config), s=f.service, args=nativeWork(f,'new')
  await crashedOwner(t,f,stage,args)
  const before=state(s)
  const replay=await s.operate(args,scope(f))
  assert.equal(replay.executionId,before.execution_id)
  assert.equal(state(s).owner_token,null)
  assert.equal(state(s).instance_id,null)
  assert.equal(state(s).lease_state,'recovery_hold')
  assert.ok(state(s).claims>0)
  if (stage==='approval') assert.equal(state(s).approval_state,'invalidated')
  const calls=[]
  s.adapter.request=async(method,params)=>{
    calls.push([method,params.threadId])
    return {thread:{id:'crash-thread',turns:[{id:'crash-turn',status:'completed'}]}}
  }
  s.registerCodexConnection(s.ownership.connection())
  assert.equal((await s.reconcileExecutions()).terminal,1)
  assert.equal((await s.reconcileExecutions()).examined,0)
  assert.deepEqual(calls,[['thread/read','crash-thread']])
  assert.equal(state(s).execution_state,'succeeded')
  assert.equal(state(s).lease_state,'released')
  assert.equal(count(s,"attention_items WHERE state='open' AND kind='approval_required'"),0)
  s.assertMemoryWorkersIdle()
})

test('a killed sender without a Turn can only be closed by inspected Execution ID',{timeout:12000},async t=>{
  const f=await fixture(t,config), args=nativeWork(f,'new')
  await crashedOwner(t,f,'sending',args)
  const s=await f.restart()
  const {executionId,triggerId}=await s.operate(args,scope(f))
  assert.equal((await s.reconcileExecutions()).unresolved,1)
  const input={...inspect,executionId}
  await assert.rejects(s.operate({...inspect,triggerId},scope(f)),/actual task/)
  await assert.rejects(s.operate(input,f.scope),/authenticated operator/)
  for (const change of [{proof:null},{proof:'process_dead'},{acceptanceSummary:' '}]) await assert.rejects(s.operate({...input,...change},scope(f)))
  assert.equal(state(s).lease_state,'recovery_hold')
  const [first,second]=await Promise.all([s.operate(input,scope(f)),s.operate(input,scope(f))])
  assert.ok(first.evidenceId)
  assert.equal(second.evidenceId,first.evidenceId)
  assert.equal(count(s,"events WHERE event_type='execution.reconciled'"),1)
  assert.equal(count(s,"evidence WHERE source_type='recovery_inspection'"),1)
  assert.equal(count(s,'acceptance_results'),0)
  assert.equal(state(s).execution_state,'interrupted')
  assert.equal(state(s).outbox_state,'cancelled')
  assert.equal(state(s).request_state,'closed')
  assert.equal(state(s).operation_accepted,0)
  assert.equal(state(s).instance_id,null)
  assert.equal(state(s).lease_state,'released')
  assert.equal(state(s).claims,0)
  s.assertMemoryWorkersIdle()
  await f.restart()
  const replay=await f.service.operate(args,scope(f))
  assert.equal(replay.executionId,executionId)
  assert.equal(replay.taskSubmitted,false)
  assert.equal(replay.recovery.evidenceId,first.evidenceId)
  assert.equal(replay.submissionState,'unknown')
  assert.equal(replay.needsReconciliation,false)
  assert.equal(replay.retryRequiresNewRequestId,true)
  assert.equal(replay.result,null)
  assert.equal((await f.service.operate(input,scope(f))).evidenceId,first.evidenceId)
  const task=f.service.ledger.createTask({objective:'independent',acceptance:['Verify']})
  const other=await f.service.operate({...args,worker:'internal',objective:'independent',taskId:task.taskId,requestId:'other'},scope(f))
  assert.ok(other.executionId)
  assert.deepEqual(f.calls,[])
})

for (const mode of ['terminal','timeout']) test('terminal notification settles a missing RPC receipt at '+mode,async t=>{
  const f=await fixture(t,config), s=f.service, args=nativeWork(f,'new'), wire=transport(f,mode)
  const id=executionOf(await s.operate(args,scope(f)))
  if (mode==='timeout') {
    assert.equal(state(s).outbox_state,'uncertain')
    wire.deliver(terminal())
  }
  await Promise.allSettled([...s.inFlightOperations])
  const after=state(s)
  assert.equal(after.execution_state,'succeeded')
  assert.equal(after.outbox_state,'acknowledged')
  assert.equal(after.acknowledged_at,null)
  assert.equal(after.external_result_json,null)
  assert.ok(after.last_error)
  assert.equal(count(s,"events WHERE event_type='execution.native_confirmed'"),1)
  assert.equal(count(s,"inbox WHERE method='turn/completed' AND processed_at IS NOT NULL"),1)
  assert.equal((await s.operate(args,scope(f))).executionId,id)
  assert.deepEqual(wire.calls,['thread/start','turn/start'])
  s.assertMemoryWorkersIdle()
})

test('unattributed broadcasts and historical replay cannot assign an unknown turn',async t=>{
  const f=await fixture(t,config), s=f.service, args=nativeWork(f,'new'), wire=transport(f,'missing')
  const id=executionOf(await s.operate(args,scope(f)))
  const receipt=state(s).external_result_json
  wire.deliver({method:'turn/started',params:{threadId,turn:turn('inProgress')}})
  wire.deliver(terminal())
  await s.retryInboxProjections()
  assert.equal(s.codexRecovery.identity(id),null)
  assert.equal((await s.reconcileExecutions()).unresolved,1)
  assert.equal(state(s).outbox_state,'uncertain')
  assert.throws(()=>s.assertMemoryWorkersIdle(),{code:'MEMORY_WORKERS_ACTIVE'})
  await assert.rejects(s.cancelWorker(id,{operator:true}),/unknown/)
  await s.operate({...inspect,executionId:id},scope(f))
  assert.equal(state(s).external_result_json,receipt)
  assert.equal(state(s).execution_state,'interrupted')
  assert.deepEqual(wire.calls,['thread/start','turn/start'])
})

for (const mismatch of ['thread','turn','duplicate']) test('exact reconciliation refuses '+mismatch+' identity mismatch',async t=>{
  const f=await fixture(t,config), s=f.service, args=nativeWork(f,'new'), wire=transport(f,'lost')
  const id=executionOf(await s.operate(args,scope(f)))
  await Promise.allSettled([...s.inFlightOperations])
  wire.ready(2)
  const calls=[]
  s.adapter.request=async(method,params)=>{
    calls.push([method,params.threadId])
    return {thread:{id:mismatch==='thread'?'another':threadId,turns:mismatch==='turn'?[{id:'newest',status:'completed'}]:
      mismatch==='duplicate'?[turn('completed'),turn('inProgress')]:[turn('completed')]}}
  }
  assert.equal((await s.reconcileExecutions()).unresolved,1)
  assert.deepEqual(calls,[['thread/read',threadId]])
  wire.deliver(terminal(),1)
  assert.equal(state(s).outbox_state,'uncertain')
  assert.equal(state(s).lease_state,'recovery_hold')
  const outcome=await s.operate({...inspect,executionId:id},scope(f))
  wire.deliver(terminal())
  const replay=await s.operate(args,scope(f))
  assert.equal(replay.recovery.evidenceId,outcome.evidenceId)
  assert.equal(replay.result,null)
  assert.equal(replay.executionState,'interrupted')
  assert.equal(count(s,"attention_items WHERE state='open'"),0)
})

for (const corrupt of [true,false]) test('terminal receipt repair requires matching stored evidence, corrupt='+corrupt,async t=>{
  const f=await fixture(t,config), s=f.service, args=nativeWork(f,'new'), wire=transport(f,'receipt')
  const id=executionOf(await s.operate(args,scope(f)))
  wire.deliver(terminal())
  const db=s.database.db
  db.prepare("UPDATE outbox SET outbox_state='uncertain',acknowledged_at=NULL,external_result_json=NULL,last_error='lost' WHERE execution_id=?").run(id)
  db.exec("UPDATE execution_requests SET operation_accepted=0,request_state='closed'")
  if (corrupt) db.prepare("UPDATE execution_results SET result_json=json_set(result_json,'$.turnId','different') WHERE execution_id=?").run(id)
  const prior=db.prepare('SELECT result_json FROM execution_results WHERE execution_id=?').get(id)
  for (let n=0;n<2;n++) {
    const service=await f.restart(), replay=await service.operate(args,scope(f))
    assert.equal(replay.executionId,id)
    assert.equal(replay.taskSubmitted,!corrupt)
    assert.equal(state(service).outbox_state,corrupt?'uncertain':'acknowledged')
    assert.equal(state(service).acknowledged_at,null)
    assert.equal(count(service,"events WHERE event_type='execution.native_confirmed'"),corrupt?0:1)
    assert.deepEqual(service.database.db.prepare('SELECT result_json FROM execution_results WHERE execution_id=?').get(id),prior)
    if (corrupt) assert.throws(()=>service.assertMemoryWorkersIdle(),{code:'MEMORY_WORKERS_ACTIVE'})
    else service.assertMemoryWorkersIdle()
  }
  assert.deepEqual(f.calls,[])
})

test('two peers claim a dead connection once and a live terminal notification wins over the pending read',{timeout:12000},async t=>{
  const f=await fixture(t,config), s=f.service, args=nativeWork(f,'new')
  const peer=await peerFixture(f)
  const calls=[]
  peer.adapter={...peer.adapter,adapterInstanceId:'other',connectionEpoch:3,request:async method=>calls.push(method)}
  peer.logger={warn:()=>{}}
  const gate=Promise.withResolvers(), release=Promise.withResolvers()
  s.adapter.request=async(method,params)=>{
    calls.push([method,params.threadId])
    gate.resolve()
    await release.promise
    return {thread:{id:'crash-thread',turns:[{id:'crash-turn',status:'failed'}]}}
  }
  try {
    await crashedOwner(t,f,'approval',args)
    const reading=s.reconcileExecutions()
    await Promise.race([gate.promise,reading.then(()=>assert.fail('No takeover'))])
    const id=state(s).execution_id
    assert.equal(s.database.db.isTransaction,false)
    assert.equal((await peer.reconcileExecutions()).examined,0)
    assert.equal((await s.reconcileExecutions()).examined,0)
    for (const service of [peer,s]) await assert.rejects(service.operate({...inspect,executionId:id},scope(f)))
    const notification={method:'turn/completed',params:{threadId:'crash-thread',turn:{id:'crash-turn',status:'completed'}}}
    assert.equal(peer.projectCodexNotification(notification),false)
    assert.equal(s.projectCodexNotification(notification),true)
    release.resolve()
    assert.equal((await reading).terminal,0)
    assert.deepEqual(calls,[['thread/read','crash-thread']])
    assert.equal(state(s).execution_state,'succeeded')
    assert.equal(count(s,'execution_results'),1)
    assert.equal(state(s).lease_state,'released')
  } finally { release.resolve(); await peer.dispose() }
})

test('pending RPC owns dispatch until its reply drains',async t=>{
  const f=await fixture(t,config), s=f.service, args=nativeWork(f,'new')
  s.logger={warn:()=>{}}
  const gate=callBarrier(s.adapter,'turn/start')
  const run=s.operate(args,scope(f))
  try {
    await gate.entered.promise
    const row=state(s)
    await assert.rejects(s.operate({...inspect,executionId:row.execution_id},scope(f)))
    assert.equal(s.projectCodexNotification({method:'turn/started',params:{threadId:'thread-1',turn:turn('inProgress')}}),false)
    assert.equal(s.codexRecovery.identity(row.execution_id),null)
    assert.equal((await s.reconcileExecutions()).examined,0)
    assert.deepEqual(state(s),row)
  } finally {gate.release.resolve();await run}
  assert.equal(state(s).execution_state,'running')
  assert.equal(state(s).outbox_state,'acknowledged')
})

for (const concurrent of ['terminal','running','manual']) test('manual inspection rechecks ownership and state after '+concurrent,async t=>{
  const f=await fixture(t,config), s=f.service, args=nativeWork(f,'new'), wire=transport(f,'timeout','inProgress')
  const id=executionOf(await s.operate(args,scope(f)))
  const gate=baselineBarrier(t,s,f.root,'recovery_hold')
  const options={...inspect,executionId:id}
  const inspecting=s.operate(options,scope(f))
  try {
    await Promise.race([gate.entered.promise,inspecting.then(()=>assert.fail('No inspection'))])
    assert.equal(s.database.db.isTransaction,false)
    assert.equal((await s.operate(args,scope(f))).needsReconciliation,true)
    if (concurrent==='terminal') wire.deliver(terminal())
    if (concurrent==='running') assert.equal((await s.reconcileExecutions()).running,1)
    if (concurrent==='manual') {
      const winner=await s.operate({...options,proof:'isolated_worktree'},scope(f))
      gate.release.resolve()
      assert.equal((await inspecting).evidenceId,winner.evidenceId)
      assert.equal(count(s,"events WHERE event_type='execution.reconciled'"),1)
      return
    }
    gate.release.resolve()
    await assert.rejects(inspecting,{code:'CODEX_RECOVERY_UNSAFE'})
    assert.equal(count(s,"evidence WHERE source_type='recovery_inspection'"),0)
    assert.equal(state(s).execution_state,concurrent==='running'?'running':'succeeded')
    assert.equal(state(s).operation_accepted,1)
    assert.equal(state(s).lease_state,concurrent==='running'?'recovery_hold':'released')
  } finally {gate.restore()}
})

test('unreadable accepted turn retains original receipt through operator interruption',async t=>{
  const f=await fixture(t,config), s=f.service, args=nativeWork(f,'new'), wire=transport(f,'receipt')
  const id=executionOf(await s.operate(args,scope(f)))
  wire.close()
  await Promise.allSettled([...s.inFlightOperations])
  wire.ready(2)
  const calls=[]
  s.adapter.request=async method=>{ calls.push(method);throw new Error('Native record unavailable') }
  assert.equal((await s.reconcileExecutions()).unresolved,1)
  const before=state(s)
  assert.equal(count(s,"attention_items WHERE kind='reconciliation_failed' AND state='open'"),1)
  await s.operate({...inspect,executionId:id},scope(f))
  assert.equal(state(s).acknowledged_at,before.acknowledged_at)
  assert.equal(state(s).external_result_json,before.external_result_json)
  assert.equal(count(s,"attention_items WHERE state='open'"),0)
  const replay=await s.operate(args,scope(f))
  assert.equal(replay.executionState,'interrupted')
  assert.equal(replay.taskSubmitted,true)
  assert.equal(replay.result,null)
  assert.deepEqual(calls,['thread/read'])
  s.assertMemoryWorkersIdle()
})

test('recovery of one dead instance preserves a live writer, approval and server request',{timeout:12000},async t=>{
  const f=await fixture(t,config), s=f.service, db=s.database.db
  const left=path.join(f.root,'left'),right=path.join(f.root,'right')
  mkdirSync(left);mkdirSync(right)
  const mine=await s.operate({...nativeWork(f,'new'),workspacePath:left,requestId:'mine'},scope(f))
  const handle={...s.ownership.connection(),externalRequestId:99}
  const method='item/fileChange/requestApproval', params={threadId:'thread-1',turnId:'turn-2'}
  await s.onServerRequest({handle,method,params})
  s.ledger.recordInbox({...handle,method,externalEventId:100,payload:params,dedupeKey:'live'})
  const view=()=>db.prepare(`SELECT e.execution_state,l.lease_state,a.approval_state,c.*,q.owner_token,i.processed_at
    FROM executions e JOIN leases l USING(execution_id) JOIN approvals a USING(execution_id)
    JOIN codex_execution_connections c USING(execution_id) JOIN execution_requests q ON q.operation_execution_id=e.execution_id
    JOIN inbox i ON i.adapter_instance_id=c.adapter_instance_id AND i.connection_epoch=c.connection_epoch
    WHERE e.execution_id=?`).get(executionOf(mine))
  const before=view()
  assert.equal(before.approval_state,'pending')
  const args={...nativeWork(f,'new'),workspacePath:right}
  await crashedOwner(t,f,'approval',args)
  s.ledger.recordInbox({adapterInstanceId:'crash-fixture',connectionEpoch:1,method,externalEventId:101,payload:{threadId:'crash-thread',turnId:'crash-turn'},dedupeKey:'dead'})
  const calls=[]
  s.adapter.request=async(method,params)=>{
    calls.push([method,params.threadId])
    return {thread:{id:'crash-thread',turns:[{id:'crash-turn',status:'completed'}]}}
  }
  assert.equal((await s.reconcileExecutions()).terminal,1)
  assert.ok(db.prepare("SELECT processed_at FROM inbox WHERE dedupe_key='dead'").get().processed_at)
  assert.deepEqual(view(),before)
  assert.deepEqual(calls,[['thread/read','crash-thread']])
  assert.throws(()=>s.assertMemoryWorkersIdle(),{code:'MEMORY_WORKERS_ACTIVE'})
})

test('remote instance identity protects the dead-looking request until ownership can be verified',{timeout:12000},async t=>{
  const f=await fixture(t,config), s=f.service, args=nativeWork(f,'new')
  await crashedOwner(t,f,'approval',args)
  const before=state(s), db=s.database.db
  const owner=db.prepare('SELECT * FROM service_instances WHERE instance_id=?').get(before.instance_id)
  db.prepare("UPDATE service_instances SET owner_host='remote-host' WHERE instance_id=?").run(before.instance_id)
  assert.equal((await s.reconcileExecutions()).examined,0)
  assert.deepEqual(state(s),before)
  assert.deepEqual(f.calls,[])
  db.prepare('UPDATE service_instances SET owner_host=? WHERE instance_id=?').run(owner.owner_host,before.instance_id)
  assert.throws(()=>s.assertMemoryWorkersIdle(),{code:'MEMORY_WORKERS_ACTIVE'})
  assert.equal(state(s).approval_state,'invalidated')
  assert.equal(state(s).lease_state,'recovery_hold')
})

test('a failed terminal result write rolls back native confirmation and can be retried',async t=>{
  const f=await fixture(t,config), s=f.service, args=nativeWork(f,'new'), wire=transport(f,'timeout')
  await s.operate(args,scope(f))
  const db=s.database.db
  db.exec("CREATE TEMP TRIGGER fail_result BEFORE INSERT ON execution_results BEGIN SELECT RAISE(ABORT,'result unavailable'); END")
  wire.deliver(terminal())
  assert.equal(state(s).operation_accepted,0)
  assert.equal(state(s).outbox_state,'uncertain')
  assert.ok(state(s).claims>0)
  assert.equal(state(s).lease_state,'recovery_hold')
  assert.equal(count(s,"events WHERE event_type='execution.native_confirmed'"),0)
  db.exec('DROP TRIGGER fail_result')
  assert.equal((await s.retryInboxProjections()).completed,1)
  assert.equal(state(s).execution_state,'succeeded')
  assert.equal(state(s).outbox_state,'acknowledged')
  assert.equal(count(s,"events WHERE event_type='execution.native_confirmed'"),1)
  s.assertMemoryWorkersIdle()
})

for (const mode of ['ambiguous','conflict']) test('conflicting Turn identities during RPC stay unresolved, '+mode,async t=>{
  const f=await fixture(t,config), s=f.service, args=nativeWork(f,'new'), wire=transport(f,mode)
  const id=executionOf(await s.operate(args,scope(f)))
  await Promise.allSettled([...s.inFlightOperations])
  wire.ready(2)
  assert.equal((await s.reconcileExecutions()).unresolved,1)
  assert.equal(state(s).outbox_state,'uncertain')
  assert.equal(state(s).lease_state,'recovery_hold')
  await assert.rejects(s.cancelWorker(id,{operator:true}),/outcome is unknown/)
  const restarted=await f.restart()
  assert.equal((await restarted.reconcileExecutions()).unresolved,1)
  assert.deepEqual(f.calls,[])
  const after=await restarted.operate({...inspect,executionId:id},scope(f))
  assert.ok(after.evidenceId)
  assert.equal((await restarted.operate(args,scope(f))).submissionState,'unknown')
  assert.equal(count(restarted,"events WHERE event_type='execution.native_confirmed'"),0)
  assert.deepEqual(wire.calls,['thread/start','turn/start'])
})

test('a later epoch finishes while the old reconciliation response is still outstanding',async t=>{
  const f=await fixture(t,config), s=f.service, args=nativeWork(f,'new'), wire=transport(f,'lost')
  await s.operate(args,scope(f))
  await Promise.allSettled([...s.inFlightOperations])
  wire.ready(2)
  const entered=Promise.withResolvers(), release=Promise.withResolvers(), calls=[]
  s.adapter.request=async(method,params)=>{
    const epoch=s.adapter.connectionEpoch
    calls.push([method,params.threadId,epoch])
    if (epoch===2) { entered.resolve(); await release.promise }
    return {thread:{id:threadId,turns:[turn(epoch===2?'inProgress':'completed')]}}
  }
  const read=s.reconcileExecutions()
  try {
    await Promise.race([entered.promise,read.then(()=>assert.fail('No initial read'))])
    wire.ready(3)
    assert.equal((await s.reconcileExecutions()).terminal,1)
    release.resolve()
    assert.equal((await read).unresolved,1)
    assert.deepEqual(calls,[['thread/read',threadId,2],['thread/read',threadId,3]])
    assert.equal(state(s).execution_state,'succeeded')
    assert.equal(count(s,"events WHERE event_type='execution.native_confirmed'"),1)
    assert.equal(count(s,'execution_results'),1)
    s.assertMemoryWorkersIdle()
  } finally { release.resolve() }
})
