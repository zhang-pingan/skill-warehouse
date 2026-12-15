/** Cross-instance reset, execution authorization, connection ownership and crash recovery. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PersonalAgentService } from '../lib/service.js'
import { fixture, workerRequest, executionOf, baselineBarrier, waitEntered, nativeAdapter, nativeWork, mutationCalls, crashedOwner } from './execution-fixture.js'

const codex = { defaultWorkerPriority: 'codex' }
const scope = f => ({ ...f.scope, codexMutationAuthority: true })
const inspect = { action:'reconcile_execution', proof:'quiescent', acceptanceSummary:'Verified no native writer remains.' }
const tables = ['tasks','executions','outbox','triggers','execution_requests','execution_request_claims','workspace_baselines','leases','approvals','inbox','attention_items']
const snapshot = db => Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
const sizes = db => Object.values(snapshot(db)).map(rows => rows.length)
const one = (db, table) => db.prepare(`SELECT * FROM ${table}`).get()
const turn = db => db.prepare(`SELECT e.execution_id,e.execution_state,o.outbox_state,l.lease_state,q.request_state,q.owner_instance_id
  FROM executions e JOIN outbox o USING(execution_id) JOIN leases l USING(execution_id)
  JOIN execution_requests q ON q.operation_execution_id=e.execution_id WHERE o.method='turn/start'`).get()
async function openPeer(f) {
  const peer = new PersonalAgentService(f.service.config, {logger:{warn(){}}})
  await peer.initialize()
  return peer
}

function barrier(object, name, when = () => true) {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const original = object[name].bind(object)
  object[name] = async (...args) => {
    if (when(...args)) { entered.resolve(); await release.promise }
    return original(...args)
  }
  return {entered,release}
}

for (const step of ['close','assistantSessionTarget']) test(`reset excludes a new cross-instance dispatch during ${step}`, {timeout:10000}, async t => {
  const f = await fixture(t,{...codex,historyRead:false}), peer = await openPeer(f)
  const args = {...workerRequest(f,'codex'),intent:'new',mutatesWorkspace:true}
  const db = f.service.database.db, gate = barrier(step==='close'?peer.adapter:peer,step)
  try {
    peer.initializeMemory({confirmed:true})
    await waitEntered(gate,peer.memoryInitializationOperation)
    const answer = await f.service.operate(args,scope(f))
    assert.equal(answer.code,'MEMORY_INITIALIZING')
    assert.equal(f.calls.length,0)
    assert.deepEqual(sizes(db),tables.map(()=>0))
    assert.throws(()=>f.service.initializeMemory({confirmed:true}),{code:'MEMORY_INITIALIZING'})
    gate.release.resolve()
    await peer.memoryInitializationOperation
    assert.equal(peer.memoryInitializationView().state,'succeeded')
    const run = await f.service.operate(args,scope(f)), before = snapshot(db)
    assert.equal(executionOf(await f.service.operate(args,scope(f))),executionOf(run))
    assert.deepEqual(snapshot(db),before)
    assert.deepEqual(sizes(db),[1,2,2,1,1,3,1,1,0,0,0])
    assert.deepEqual(f.calls.map(c=>c.method),['thread/start','turn/start'])
    assert.equal(f.calls[1].params.threadId,'thread-1')
    assert.equal(JSON.parse(f.calls[1].params.input[0].text).objective,args.objective)
  } finally { gate.release.resolve(); await peer.dispose() }
})

for (const worker of ['codex','dsh_subagent']) for (const remote of [false,true]) {
  test(`snapshot revocation stops ${worker} before admission, peer=${remote}`,{timeout:10000},async t=>{
    const f=await fixture(t,worker==='codex'?codex:{}), s=f.service, db=s.database.db
    const settings=remote?await openPeer(f):s
    const other=path.join(f.root,'other'); mkdirSync(other)
    const args=worker==='codex'?nativeWork(f,'new'):{...workerRequest(f,worker),mutatesWorkspace:true,taskId:s.ledger.createTask({objective:'old',acceptance:['Verify']}).taskId}
    const gate=baselineBarrier(t,s,f.root), run=s.operate(args,scope(f)), settled=Promise.allSettled([run])
    try {
      await waitEntered(gate,run)
      settings.updateRuntimeSettings(worker==='codex'?{allowedWorkspaceRoots:[other]}:{dshWorkerPresets:['standard']})
    } finally {gate.restore();await settled;if(remote)await settings.dispose()}
    assert.deepEqual(mutationCalls(f).map(c=>c.method),worker==='codex'?['thread/start']:[])
    assert.equal((await settled)[0].status,'rejected')
    assert.equal(one(db,'leases').lease_state,'released')
    assert.deepEqual(sizes(db).slice(0,8),worker==='codex'?[1,1,1,1,1,3,0,1]:[1,0,0,1,1,0,0,1])
    if(worker==='codex'){
      const replay=await s.operate(args,scope(f))
      assert.equal(replay.taskSubmitted,false)
      assert.equal(replay.controlExecutions[0].state,'succeeded')
      assert.equal(f.calls.length,1)
    } else assert.deepEqual(sizes(db).slice(0,6),[1,0,0,1,1,0])
  })
}

const approval = {method:'item/fileChange/requestApproval',params:{threadId:'created-thread',turnId:'objective-turn',itemId:'item'}}
async function receiveApproval(s) {
  const {adapterInstanceId,connectionEpoch}=s.adapter
  await s.onServerRequest({...approval,handle:{adapterInstanceId,connectionEpoch,externalRequestId:5}})
  assert.equal(one(s.database.db,'approvals').approval_state,'pending')
}
for (const state of ['running','waiting_approval','waiting_user']) for (const event of ['startup','disconnect']) {
  test(`peer ${event} and disposal preserve ${state} on another connection`,async t=>{
    const f=await fixture(t,codex), s=f.service, db=s.database.db
    nativeAdapter(f)
    const run=await s.operate(nativeWork(f,'new'),scope(f))
    if(state==='waiting_approval')await receiveApproval(s)
    assert.deepEqual(sizes(db).slice(0,8),[1,2,2,1,1,3,1,1])
    if(state==='waiting_user')s.ledger.transitionExecution(executionOf(run),state)
    const before=snapshot(db)
    const peer=await openPeer(f)
    try {
      assert.notEqual(peer.adapter.adapterInstanceId,s.adapter.adapterInstanceId)
      if(event==='disconnect') {
        peer.adapter.emit('disconnected',{connectionEpoch:peer.adapter.connectionEpoch})
        await Promise.allSettled([...peer.inFlightOperations])
      }
      assert.deepEqual(snapshot(db),before)
    } finally {await peer.dispose()}
    assert.deepEqual(snapshot(db),before)
    if(state==='waiting_approval'){
      const replies=[]
      s.adapter.replyToServerRequest=async handle=>replies.push(handle)
      await s.approvals.decide(one(db,'approvals').approval_id,{state:'denied'})
      assert.equal(replies.length,1)
      assert.equal(one(db,'approvals').approval_state,'denied')
    }
  })
}

for(const stage of ['pre-send','sending','approval']) test(`process death at ${stage} preserves delivery evidence and lease scope`, {timeout:12000}, async t=>{
  const f=await fixture(t,codex), args=nativeWork(f,'new')
  await crashedOwner(t,f,stage,args)
  const before=turn(f.service.database.db)
  assert.equal(before.outbox_state,{'pre-send':'pending',sending:'sending',approval:'acknowledged'}[stage])
  assert.equal(before.lease_state,'active')
  await f.restart()
  const db=f.service.database.db, after=turn(db), unsent=stage==='pre-send'
  assert.equal(after.execution_id,before.execution_id)
  assert.equal(after.execution_state,unsent?'cancelled':'reconciling')
  assert.equal(after.lease_state,unsent?'released':'recovery_hold')
  assert.equal(after.outbox_state,unsent?'cancelled':stage==='sending'?'uncertain':'acknowledged')
  assert.equal(after.owner_instance_id,null)
  if(stage==='approval') assert.equal(one(db,'approvals').approval_state,'invalidated')
  const replay=await f.service.operate(args,scope(f))
  assert.equal(replay.executionId,before.execution_id)
  assert.equal(replay.taskSubmitted,stage==='approval')
  if(unsent){
    assert.equal(replay.requestState,'closed')
    assert.deepEqual(sizes(db).slice(0,8),[1,2,2,1,1,0,1,1])
  }
  await f.restart()
  assert.deepEqual(turn(f.service.database.db),after)
  assert.equal(f.calls.length,0)
  const task=f.service.ledger.createTask({objective:'Independent task',acceptance:['Verify']})
  const independent=f.service.operate({...args,worker:'internal',requestId:'other',taskId:task.taskId},f.scope)
  if(unsent)assert.ok((await independent).executionId)
  else await assert.rejects(independent,{code:'LEASE_CONFLICT'})
})

async function oldControl(f,method,state) {
  const s=f.service, task=s.ledger.createTask({objective:'Historical setup'})
  const triggerId=s.ledger.recordTrigger({kind:'execute',content:'legacy',dedupeKey:'old-trigger'})
  const routeDecisionId=s.ledger.saveRouteDecision({semanticAction:'new_task',deliveryAction:'start_thread',snapshot:{},reasonCodes:[],inputSnapshotHash:'old',explanation:'Historical setup'},{triggerId,taskId:task.taskId})
  const run=s.ledger.planExecution({taskId:task.taskId,executorKind:'codex',routeDecisionId,method,params:{}})
  if(state!=='pending')s.ledger.claimOutboxById(run.outboxId)
  if(!['pending','sending'].includes(state)) {
    s.ledger.resolveOutbox(run.outboxId,state,{result:{thread:{id:'old-thread'}}})
    if(state==='acknowledged')s.ledger.transitionExecution(run.executionId,'succeeded',{resultClass:'control_acknowledged'})
    if(state==='cancelled')s.ledger.transitionExecution(run.executionId,'cancelled')
  }
  await s.dispose()
  const legacy=new DatabaseSync(s.config.databasePath)
  try {legacy.exec('DROP TABLE codex_execution_connections; DROP TABLE service_instances; DROP TABLE execution_request_claims; DROP TABLE execution_requests; PRAGMA user_version=4')} finally {legacy.close()}
  await f.restart()
  return {...run,triggerId}
}

for(const method of ['thread/start','thread/resume','thread/fork']) for(const state of ['pending','sending','uncertain','acknowledged','failed','cancelled']) {
  test(`operator closes schema 4 ${method} in ${state} without dispatch`,async t=>{
    const f=await fixture(t,codex), run=await oldControl(f,method,state)
    await f.restart()
    const s=f.service, db=s.database.db, action={...inspect,triggerId:run.triggerId}
    await assert.rejects(s.operate(action,f.scope),/operator/)
    await assert.rejects(s.operate({...action,acceptanceSummary:''},scope(f)),/proof/)
    const result=await s.operate(action,scope(f))
    assert.equal(result.reconciled,true)
    assert.deepEqual(sizes(db).slice(0,8),[1,1,1,1,1,0,0,0])
    assert.equal(result.requestState,'closed')
    assert.equal(result.taskSubmitted,false)
    assert.equal(one(db,'execution_request_claims'),undefined)
    assert.equal(one(db,'executions').execution_id,run.executionId)
    assert.equal(one(db,'executions').execution_state,({pending:'cancelled',acknowledged:'succeeded',failed:'failed',cancelled:'cancelled'})[state]??'interrupted')
    assert.equal(one(db,'outbox').outbox_state,['pending','sending','uncertain'].includes(state)?'cancelled':state)
    assert.deepEqual(await s.operate(action,scope(f)),result)
    assert.equal(f.calls.length,0)
  })
}

function backedUp(s) {
  const {path:file,manifestPath}=s.database.backup(path.join(s.config.backupDir,'ledger-2026-12-14T11.00.00.000Z.sqlite'))
  const expected=[file,manifestPath].map(name=>readFileSync(name))
  return ()=>assert.deepEqual([file,manifestPath].map(name=>readFileSync(name)),expected)
}

test('a new internal request owns preparation even before any target claim or execution', {timeout:10000},async t=>{
  const f=await fixture(t,{historyRead:false}), s=f.service, peer=await openPeer(f), db=s.database.db
  const args={...workerRequest(f,'internal'),intent:'new',mutatesWorkspace:true}
  const verify=backedUp(s), gate=baselineBarrier(t,s,f.root), run=s.operate(args,f.scope)
  try {
    await waitEntered(gate,run)
    const before=snapshot(db)
    assert.ok(before.execution_requests[0].owner_token)
    assert.deepEqual(sizes(db),[0,0,0,1,1,0,0,1,0,0,0])
    assert.throws(()=>peer.initializeMemory({confirmed:true}),{code:'MEMORY_WORKERS_ACTIVE'})
    assert.deepEqual(snapshot(db),before); verify()
  } finally {gate.restore(); await peer.dispose()}
  const original=await run
  assert.equal((await s.operate(args,f.scope)).executionId,original.executionId)
  assert.equal(f.calls.length,0)
})

for(const reason of ['rollback','drain','uncertain','running'])test(`failed reset preserves the ledger and both backup files during ${reason}`,async t=>{
  const f=await fixture(t,codex), s=f.service, db=s.database.db, peer=await openPeer(f)
  const args=nativeWork(f,'new'), adapter=nativeAdapter(f)
  let id
  try {
    if(reason==='uncertain'||reason==='running'){
      const invoke=adapter.request
      if(reason==='uncertain')adapter.request=async(method,params)=>{
        if(method==='turn/start'){f.calls.push({method,params});throw Object.assign(new Error('Lost reply'),{deliveryUnknown:true})}
        return invoke(method,params)
      }
      id=executionOf(await s.operate(args,scope(f)))
    }
    const verify=backedUp(s), before=snapshot(db)
    if(id)assert.throws(()=>peer.initializeMemory({confirmed:true}),{code:'MEMORY_WORKERS_ACTIVE'})
    else {
      if(reason==='rollback')peer.database.db.exec("CREATE TEMP TRIGGER stop_clear BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT,'rollback'); END")
      else peer.assistantSessionTarget=async()=>{throw new Error('Rejected binding')}
      peer.initializeMemory({confirmed:true})
      await peer.memoryInitializationOperation
      assert.equal(peer.memoryInitializationView().state,'failed')
    }
    assert.deepEqual(snapshot(db),before); verify()
    const retry=await s.operate(args,scope(f))
    assert.equal(executionOf(retry),id??turn(db).execution_id)
    assert.deepEqual(f.calls.map(c=>c.method),['thread/start','turn/start'])
  } finally {await peer.dispose()}
})

test('death while draining a reset releases maintenance without continuing deletion', {timeout:12000},async t=>{
  const f=await fixture(t,codex), s=f.service
  const args=nativeWork(f,'new'), verify=backedUp(s), before=snapshot(s.database.db)
  await crashedOwner(t,f,'reset',args)
  await f.restart()
  assert.equal(f.service.memoryInitializationView().state,'failed')
  assert.deepEqual(snapshot(f.service.database.db),before);verify()
  assert.ok(executionOf(await f.service.operate(args,scope(f))))
  assert.deepEqual(f.calls.map(c=>c.method),['thread/start','turn/start'])
})

test('a live peer history writer blocks clearing and a post-reset query sees only fresh state',async t=>{
  const f=await fixture(t,{historyRead:true,codexHistoryEnabled:false}), s=f.service, peer=await openPeer(f)
  const entered=Promise.withResolvers(), release=Promise.withResolvers()
  s.context.sessionPersistence={list:async()=>{entered.resolve();await release.promise;return []},open:async()=>{}}
  peer.context=s.context
  const history=s.importHistory()
  try {
    await waitEntered({entered},history)
    assert.throws(()=>peer.initializeMemory({confirmed:true}),{code:'MEMORY_INSTANCE_BUSY'})
    release.resolve()
    await history
    await s.readQuery('list',{type:'memory'})
    peer.initializeMemory({confirmed:true})
    await peer.memoryInitializationOperation
    assert.equal(peer.memoryInitializationView().state,'succeeded')
    await s.readQuery('list',{type:'memory'})
    assert.equal(f.reads.length,2)
  } finally {release.resolve();await history;await peer.dispose()}
})

function pauseSend(s, method) {
  return barrier(s.dispatcher,'dispatchOnce',(_limit,opts)=>
    s.database.db.prepare('SELECT method FROM outbox WHERE outbox_id=?').get(opts.outboxId).method===method)
}
for (const method of ['thread/start','thread/resume','thread/fork','turn/start','turn/steer']) test(`permission revoked before Outbox claim stops ${method}`,{timeout:10000},async t=>{
  const f=await fixture(t,codex), s=f.service, db=s.database.db, adapter=nativeAdapter(f)
  let args=nativeWork(f,method==='thread/resume'?'resume':method==='thread/fork'?'fork':'new')
  if(method==='turn/steer') {
    await s.operate(args,scope(f))
    s.flags.set('control.steer',true)
    const invoke=adapter.request
    adapter.request=async (name,params)=>name==='thread/read'?{thread:{id:params.threadId,cwd:f.root,turns:[{id:'objective-turn',status:'inProgress'}]}}:invoke(name,params)
    args={...args,kind:'correction',objective:'Correction',requestId:'correction'}
  }
  const gate=pauseSend(s,method), run=s.operate(args,scope(f)), settled=Promise.allSettled([run])
  try {
    await waitEntered(gate,run)
    assert.equal(db.isTransaction,false)
    s.flags.set(({'thread/resume':'routing.resume','thread/fork':'routing.fork','turn/steer':'control.steer'})[method]??'codex.new_thread.execute',false)
  } finally {gate.release.resolve();await settled}
  assert.equal((await settled)[0].status,'rejected')
  assert.equal(f.calls.filter(c=>c.method===method).length,0)
  const row=db.prepare('SELECT * FROM outbox JOIN executions USING(execution_id) WHERE method=?').get(method)
  assert.equal(row.attempt_count,0)
  assert.equal(row.outbox_state,'cancelled')
  assert.equal(row.execution_state,'cancelled')
  if(method==='turn/start')assert.equal(turn(db).lease_state,'released')
  if(method==='turn/steer')assert.equal(turn(db).lease_state,'active')
  const before=snapshot(db)
  const replay=await s.operate(args,scope(f))
  assert.equal(replay.taskSubmitted,false)
  assert.deepEqual(snapshot(db),before)
})

test('a revoked permission after Outbox claim still prevents sending',async t=>{
  const f=await fixture(t,codex), s=f.service, args=nativeWork(f,'new')
  const claim=s.ledger.claimOutboxById.bind(s.ledger)
  s.ledger.claimOutboxById=(...input)=>{
    const items=claim(...input)
    if(items[0]?.method==='turn/start')s.flags.set('codex.new_thread.execute',false)
    return items
  }
  const id=executionOf(await s.operate(args,scope(f)))
  const replay=await s.operate(args,scope(f))
  assert.equal(replay.executionId,id)
  assert.equal(replay.taskSubmitted,false)
  assert.equal(replay.requestState,'closed')
  assert.deepEqual(f.calls.map(c=>c.method),['thread/start'])
  assert.equal(turn(s.database.db).lease_state,'released')
})

for(const stop of ['abort','unload','cancel'])test(`pending turn releases only its lease on ${stop}`,{timeout:10000},async t=>{
  const f=await fixture(t,codex), s=f.service, db=s.database.db, args=nativeWork(f,'new')
  const controller=new AbortController(), gate=pauseSend(s,'turn/start')
  const run=s.operate(args,{...scope(f),signal:controller.signal}), settled=Promise.allSettled([run])
  let id, draining
  try {
    await waitEntered(gate,run)
    id=turn(db).execution_id
    if(stop==='unload')draining=s.dispose()
    else if(stop==='abort')controller.abort()
    else await s.cancelWorker(id,{operator:true})
  } finally { gate.release.resolve();await settled;await draining }
  await f.restart()
  const after=turn(f.service.database.db)
  assert.equal(after.execution_id,id)
  assert.equal(after.execution_state,'cancelled')
  assert.equal(after.request_state,'closed')
  assert.equal(after.lease_state,'released')
  assert.equal((await f.service.operate(args,scope(f))).taskSubmitted,false)
  assert.deepEqual(f.calls.map(c=>c.method),['thread/start'])
})

test('schema 5 cancelled pre-claim lease is repaired once and an unrelated lease survives', {timeout:12000},async t=>{
  const f=await fixture(t,codex), s=f.service, args=nativeWork(f,'new')
  await crashedOwner(t,f,'pre-send',args)
  const other=s.ledger.acquireLease({resourceKey:'workspace:/synthetic-independent',locationId:null,ttlMs:100000})
  await s.dispose()
  const db=new DatabaseSync(s.config.databasePath)
  db.exec(`UPDATE executions SET execution_state='cancelled' WHERE execution_state='dispatch_pending';
    UPDATE outbox SET outbox_state='cancelled' WHERE outbox_state='pending';
    UPDATE execution_requests SET owner_token=NULL,owner_instance_id=NULL,request_state='submitted';
    DROP TABLE codex_execution_connections; DROP TABLE service_instances; PRAGMA user_version=5`)
  db.close()
  await f.restart()
  const after=turn(f.service.database.db)
  assert.equal(after.lease_state,'released')
  assert.equal(after.request_state,'closed')
  await f.restart()
  assert.deepEqual(turn(f.service.database.db),after)
  assert.equal(f.service.database.db.prepare('SELECT lease_state FROM leases WHERE lease_id=?').get(other.leaseId).lease_state,'active')
  assert.equal(f.calls.length,0)
})

// Keep the actual adapter's registered EventEmitter callbacks, replacing only transport I/O.
function simulatedConnection(s,epoch,root,label) {
  const adapter=s.fixtureTransport??s.adapter, calls=[]
  s.adapter=s.approvals.adapter=s.dispatcher.adapter=adapter
  adapter.initialized=true
  adapter.connectionEpoch=epoch
  adapter.close=async()=>{}
  adapter.request=async(method,params)=>{
    calls.push({method,params})
    if (method==='thread/start')return {cwd:root,runtimeWorkspaceRoots:[root],thread:{id:label,cwd:root}}
    if (method==='turn/start')return {thread:{id:label},turn:{id:label+'-turn',status:'inProgress'}}
    throw new Error('Unexpected transport call '+method)
  }
  adapter.replyToServerRequest=async(handle,response)=>calls.push({handle,response})
  adapter.emit('ready',{adapterInstanceId:adapter.adapterInstanceId,connectionEpoch:epoch})
  return calls
}

test('one connection can lose its turn without invalidating the other instance’s inbox or approval',async t=>{
  const f=await fixture(t,codex), a=f.service, db=a.database.db
  const left=path.join(f.root,'left'),right=path.join(f.root,'right')
  mkdirSync(left);mkdirSync(right)
  const sent=simulatedConnection(a,3,left,'left')
  const run=await a.operate({...nativeWork(f,'new'),workspacePath:left},scope(f))
  const handle={adapterInstanceId:a.adapter.adapterInstanceId,connectionEpoch:3,externalRequestId:33}
  const params={threadId:'left',turnId:'left-turn',itemId:'item'}
  const {inboxId}=a.ledger.recordInbox({...handle,externalEventId:33,method:approval.method,payload:params,dedupeKey:'owner-approval'})
  const before=snapshot(db), b=await openPeer(f)
  try {
    const receiver=simulatedConnection(b,9,right,'right')
    assert.deepEqual(snapshot(db),before)
    assert.equal((await b.retryInboxProjections()).examined,0)
    a.adapter.emit('serverRequest',{handle,method:approval.method,params,inboxId})
    await Promise.allSettled([...a.inFlightOperations])
    assert.equal(one(db,'approvals').approval_state,'pending')
    assert.ok(one(db,'inbox').processed_at)
    const task=b.ledger.createTask({objective:'Parallel work',acceptance:['Verify']})
    const parallel=await b.operate({...workerRequest(f,'codex'),requestId:'parallel',taskId:task.taskId,workspacePath:right},scope(f))
    assert.equal(receiver.length,2)
    b.adapter.emit('disconnected',{connectionEpoch:9})
    await Promise.allSettled([...b.inFlightOperations])
    const state=id=>db.prepare('SELECT execution_state,lease_state FROM executions JOIN leases USING(execution_id) WHERE execution_id=?').get(id)
    assert.deepEqual({...state(executionOf(parallel))},{execution_state:'reconciling',lease_state:'recovery_hold'})
    assert.deepEqual({...state(executionOf(run))},{execution_state:'waiting_approval',lease_state:'active'})
    assert.equal(one(db,'attention_items').state,'open')
    assert.equal(one(db,'approvals').approval_state,'pending')
    const decision={action:'decide_approval',approvalId:one(db,'approvals').approval_id,decision:'approved'}
    await assert.rejects(b.operate(decision,{approvalAuthority:true}),/another/)
    await a.operate(decision,{approvalAuthority:true})
    assert.equal(sent.length,3)
    assert.deepEqual(sent[2].handle,handle)
    assert.equal(state(executionOf(run)).execution_state,'running')
    assert.equal(one(db,'attention_items').state,'resolved')
    a.adapter.emit('disconnected',{connectionEpoch:2})
    await Promise.allSettled([...a.inFlightOperations])
    assert.equal(state(executionOf(run)).execution_state,'running')
    a.adapter.emit('disconnected',{connectionEpoch:3})
    await Promise.allSettled([...a.inFlightOperations])
    assert.deepEqual({...state(executionOf(run))},{execution_state:'reconciling',lease_state:'recovery_hold'})
  } finally { await b.dispose() }
})

test('a new epoch retires only its own old handles and rejects stale approval events',async t=>{
  const f=await fixture(t,codex),s=f.service,db=s.database.db
  simulatedConnection(s,10,f.root,'created-thread')
  await s.operate(nativeWork(f,'new'),scope(f))
  const handle={adapterInstanceId:s.adapter.adapterInstanceId,connectionEpoch:10,externalRequestId:9}
  const params={threadId:'created-thread',turnId:'created-thread-turn',itemId:'one'}
  s.adapter.emit('serverRequest',{handle,method:approval.method,params})
  await Promise.allSettled([...s.inFlightOperations])
  assert.equal(one(db,'approvals').approval_state,'pending')
  simulatedConnection(s,11,f.root,'created-thread')
  assert.equal(one(db,'approvals').approval_state,'invalidated')
  assert.equal(one(db,'attention_items').state,'resolved')
  assert.equal(turn(db).lease_state,'recovery_hold')
  assert.equal(turn(db).execution_state,'reconciling')
  const before=snapshot(db)
  s.adapter.emit('serverRequest',{handle:{...handle,externalRequestId:10},method:approval.method,params})
  await Promise.allSettled([...s.inFlightOperations])
  assert.deepEqual(snapshot(db),before)
})

test('actual turn cannot be closed by reconciling the control trigger',async t=>{
  const f=await fixture(t,codex),s=f.service,args=nativeWork(f,'new')
  const run=await s.operate(args,scope(f))
  await f.restart()
  const db=f.service.database.db,before=snapshot(db)
  await assert.rejects(f.service.operate({...inspect,triggerId:run.triggerId},scope(f)),/actual task/)
  assert.deepEqual(snapshot(db),before)
  assert.equal(executionOf(await f.service.operate(args,scope(f))),executionOf(run))
  assert.equal(turn(db).lease_state,'recovery_hold')
  assert.equal(f.calls.length,2)
})

test('schema 5 partial fork preserves acknowledged source and closes pending fork exactly once',async t=>{
  const f=await fixture(t,codex),s=f.service,db=s.database.db
  const task=s.ledger.createTask({objective:'Fork',acceptance:['Verify']})
  const triggerId=s.ledger.recordTrigger({content:'old',dedupeKey:'partial-fork'})
  const routeDecisionId=s.ledger.saveRouteDecision({semanticAction:'new_task',deliveryAction:'fork_thread',snapshot:{},reasonCodes:[],inputSnapshotHash:'old',explanation:'Partial fork'},{triggerId,taskId:task.taskId})
  const plan=method=>s.ledger.planExecution({taskId:task.taskId,executorKind:'codex',method,params:{threadId:'source'},routeDecisionId})
  const first=plan('thread/resume')
  s.ledger.claimOutboxById(first.outboxId)
  s.ledger.resolveOutbox(first.outboxId,'acknowledged',{result:{thread:{id:'source'}}})
  s.ledger.transitionExecution(first.executionId,'succeeded',{resultClass:'control_acknowledged'})
  const ref=s.ledger.upsertSession({system:'codex',externalId:'source',sourceKind:'app_server_thread'})
  s.ledger.attachExecutionSession(first.executionId,ref.sessionRefId,{role:'executor'})
  const second=plan('thread/fork')
  db.prepare("INSERT INTO execution_requests(trigger_id,request_state,worker,task_id,updated_at) VALUES(?,'reconciling','codex',?,?)").run(triggerId,task.taskId,new Date().toISOString())
  db.prepare('INSERT INTO execution_request_claims VALUES(?,?)').run('native:codex:source',triggerId)
  const before=one(db,'executions')
  await s.dispose()
  const old=new DatabaseSync(s.config.databasePath)
  try {old.exec('DROP TABLE codex_execution_connections; DROP TABLE service_instances; PRAGMA user_version=5')} finally {old.close()}
  await f.restart()
  const close=()=>f.service.operate({...inspect,triggerId},scope(f))
  const result=await close()
  await f.restart()
  assert.deepEqual(await close(),result)
  const after=f.service.database.db
  assert.deepEqual(one(after,'executions'),before)
  assert.equal(one(after,'session_refs').external_id,'source')
  assert.equal(after.prepare('SELECT execution_state FROM executions WHERE execution_id=?').get(second.executionId).execution_state,'cancelled')
  assert.equal(after.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='execution.request_reconciled'").get().n,1)
  assert.equal(one(after,'execution_request_claims'),undefined)
  assert.equal(f.calls.length,0)
})

test('an unrelated settings patch keeps peer revocations and history switches',async t=>{
  const f=await fixture(t), s=f.service, peer=await openPeer(f)
  const roots=[path.join(f.root,'other')]
  mkdirSync(roots[0])
  try {
    s.updateRuntimeSettings({allowedWorkspaceRoots:roots,dshWorkerPresets:['standard'],historySyncEnabled:false})
    const {previous,settings}=peer.updateRuntimeSettings({routeCandidateLimit:1})
    for (const value of [previous,settings]) {
      assert.deepEqual(value.allowedWorkspaceRoots,roots)
      assert.deepEqual(value.dshWorkerPresets,['standard'])
      assert.equal(value.historyPeriodicSyncEnabled,false)
      assert.equal(value.historyStartupSyncEnabled,false)
    }
    await assert.rejects(s.canonicalWorkspacePath(f.root,{requireAllowed:true}),{code:'WORKER_WORKSPACE_NOT_ALLOWED'})
  } finally {await peer.dispose()}
})
