/** Execution request admission and replay against private ledgers and simulated native adapters. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fixture, peerFixture, workerRequest, request, executionOf, businessRows, baselineBarrier, codexBarrier, confirmed, counts, waitEntered, nativeAdapter, nativeWork, callBarrier, mutationCalls, crashedOwner } from './execution-fixture.js'

for (const worker of ['internal','dsh_subagent']) for (const scenario of ['changed','same-id']) {
  test(`baseline request ownership and project preservation (${worker}, ${scenario})`, { timeout: 10_000 }, async t => {
    const f = await fixture(t), peer = await peerFixture(f)
    const args = { ...workerRequest(f, worker), mutatesWorkspace: true }
    f.service.ledger.createTask({ objective: args.objective, state:'completed', acceptance:['Verify'] })
    f.service.ledger.upsertProject({ name:'OriginalProjectName', canonicalPath:f.root })
    const before = businessRows(f.service)
    const gate = baselineBarrier(t, f.service, f.root)
    const run = f.service.operate(args, f.scope), settled = Promise.allSettled([run])
    try {
      await waitEntered(gate, run)
      assert.equal(f.service.database.db.isTransaction, false)
      if (scenario === 'changed') f.service.updateRuntimeSettings({ routeCandidateLimit:1 })
      else {
        const second = await peer.operate(args, f.scope)
        assert.ok(second.pending || second.executionId)
        assert.ok(second.triggerId)
        assert.equal(second.code, undefined)
      }
    } finally { gate.restore(); await settled; await peer.dispose() }
    if (scenario === 'changed') {
      await assert.rejects(run, configChanged)
      assert.deepEqual(businessRows(f.service), before)
      assert.equal(counts(f.service).workspace_baselines, 0)
      const lease=f.service.database.db.prepare('SELECT * FROM leases').get()
      assert.equal(counts(f.service).leases, 1)
      assert.equal(lease.lease_state,'released')
      assert.equal(lease.execution_id,null)
      assert.equal(lease.workspace_location_id,null)
      const owner=f.service.database.db.prepare('SELECT * FROM execution_requests').get()
      assert.equal(owner.lease_id,lease.lease_id)
      assert.equal(owner.request_state,'retryable')
      assert.equal(owner.owner_token,null)
    } else {
      assert.ok(executionOf(await run))
      assert.equal(counts(f.service).executions, 1)
    }
    assert.equal(f.service.database.db.prepare('SELECT name FROM projects').get().name,'OriginalProjectName')
  })
}

for (const change of ['limit','history','concurrent']) test(`Codex preparation never reports a completed task (${change})`, { timeout:10_000 }, async t => {
  const f = await fixture(t, { defaultWorkerPriority:'codex' }), peer = await peerFixture(f)
  const args = workerRequest(f,'codex'), scope = { ...f.scope, codexMutationAuthority:true }
  f.service.ledger.createTask({ objective:args.objective, state:'completed', acceptance:['Verify'] })
  const gate = codexBarrier(f.service,f.calls)
  const run = f.service.operate(args,scope), settled = Promise.allSettled([run])
  try {
    await waitEntered(gate,run)
    if (change === 'limit') f.service.updateRuntimeSettings({ routeCandidateLimit:1 })
    if (change === 'history') f.service.flags.set('history.read',false)
    if (change === 'concurrent') assert.equal(confirmed(await peer.operate(args,scope)),false)
  } finally { gate.release.resolve(); await settled; await peer.dispose() }
  const replay = await f.service.operate(args,scope)
  if (!f.calls.some(call => call.method === 'turn/start')) assert.equal(confirmed(replay), false)
  else assert.equal(replay.executionId,executionOf(await run))
  assert.equal(f.calls.filter(call => call.method === 'thread/start').length,1)
  assert.equal(f.calls.filter(call => call.method === 'turn/start').length,1)
})

for (const same of [true,false]) test(`Codex durable task occupancy between control and objective (same=${same})`, { timeout:10_000 }, async t => {
  const f = await fixture(t, { defaultWorkerPriority:'codex' }), peer = await peerFixture(f)
  const task = f.service.ledger.createTask({ objective:request.objective, acceptance:['Verify'] })
  const args = { ...workerRequest(f,'codex'), taskId:task.taskId }, scope = { ...f.scope,codexMutationAuthority:true }
  const gate = codexBarrier(f.service,f.calls)
  const run = f.service.operate(args,scope), settled = Promise.allSettled([run])
  try {
    await waitEntered(gate,run)
    const second = await peer.operate(same ? args : { ...args,requestId:'competing',objective:'修改明日日程' },scope)
    if (same) assert.equal(confirmed(second),false)
    else assert.equal(second.code,'EXECUTION_SESSION_BUSY')
  } finally { gate.release.resolve(); await settled; await peer.dispose() }
  assert.ok(executionOf(await run))
  const turns = f.calls.filter(call => call.method === 'turn/start')
  assert.equal(turns.length,1)
  assert.equal(JSON.parse(turns[0].params.input[0].text).objective,args.objective)
  assert.equal(turns[0].params.threadId,f.calls.find(call => call.method === 'thread/start') ? 'thread-1' : null)
})
const configChanged = { code:'EXECUTION_REQUEST_CONFIG_CHANGED' }

for (const [kind,after] of [['resume','thread/resume'],['fork','thread/resume'],['fork','thread/fork']]) {
  for (const change of ['none','limit','history']) test(`native ${kind} retains request occupancy after ${after} (${change})`,{timeout:10_000},async t=>{
    const f=await fixture(t,{defaultWorkerPriority:'codex'});nativeAdapter(f)
    f.service.flags.set('routing.fork',true)
    const peer=await peerFixture(f),args=nativeWork(f,kind),scope={...f.scope,codexMutationAuthority:true}
    const gate=codexBarrier(f.service,f.calls,after)
    const run=f.service.operate(args,scope),settled=Promise.allSettled([run])
    try {
      await waitEntered(gate,run)
      const pending=await peer.operate(args,scope)
      assert.equal(pending.requestState,'dispatching');assert.equal(pending.taskSubmitted,false)
      assert.equal(pending.executionId,null);assert.equal(pending.executionState,null)
      for (const identity of [{taskId:args.taskId},{sessionId:'original-thread',sourceSystem:'codex',taskId:undefined}]) {
        const competitor=await peer.operate({...args,...identity,requestId:'competitor-'+JSON.stringify(identity),objective:'Wrong competing objective',sessionAction:undefined,sessionChangeQuote:undefined},scope)
        assert.equal(competitor.code,'EXECUTION_SESSION_BUSY')
      }
      if (change==='limit') f.service.updateRuntimeSettings({routeCandidateLimit:1})
      if (change==='history') f.service.flags.set('history.read',false)
      assert.equal(f.service.database.db.isTransaction,false)
    } finally {gate.release.resolve();await settled;await peer.dispose()}
    const result=await run,turn=f.calls.find(call=>call.method==='turn/start')
    assert.ok(executionOf(result));assert.ok(turn)
    assert.equal(turn.params.threadId,kind==='fork'?'forked-thread':'original-thread')
    assert.equal(JSON.parse(turn.params.input[0].text).objective,args.objective)
    assert.equal(f.calls.filter(call=>call.method==='turn/start').length,1)
    assert.equal(f.calls.filter(call=>call.method==='thread/resume').length,1)
    assert.equal(f.calls.filter(call=>call.method==='thread/fork').length,kind==='fork'?1:0)
    const replay=await f.service.operate(args,scope)
    assert.equal(replay.executionId,executionOf(result));assert.equal(replay.requestState,'submitted')
    assert.equal(replay.executionState,'running')
  })
}

for (const kind of ['new','resume','fork']) for (const method of kind==='new'?['thread/start','turn/start']:kind==='resume'?['thread/resume','turn/start']:['thread/resume','thread/fork','turn/start']) {
  test(`native occupancy while ${method} is sending (${kind})`,{timeout:10_000},async t=>{
    const f=await fixture(t,{defaultWorkerPriority:'codex'}),adapter=nativeAdapter(f)
    f.service.flags.set('routing.fork',true)
    const peer=await peerFixture(f),args=nativeWork(f,kind),scope={...f.scope,codexMutationAuthority:true}
    const gate=callBarrier(adapter,method),run=f.service.operate(args,scope),settled=Promise.allSettled([run])
    try {
      await waitEntered(gate,run)
      const same=await peer.operate(args,scope)
      assert.ok(same.pending || same.executionState==='dispatch_pending')
      assert.equal(confirmed(same),false)
      const other=await peer.operate({...args,requestId:'other',objective:'Must not be sent'},scope)
      assert.equal(other.code,'EXECUTION_SESSION_BUSY')
      assert.equal(peer.database.db.isTransaction,false)
    } finally {gate.release.resolve();await settled;await peer.dispose()}
    assert.ok(executionOf(await run))
    const turns=f.calls.filter(call=>call.method==='turn/start')
    assert.equal(turns.length,1);assert.equal(JSON.parse(turns[0].params.input[0].text).objective,args.objective)
  })
}

for (const worker of ['internal','dsh_subagent','codex']) for (const existing of [false,true]) {
  for (const failure of ['limit','history','cancel','snapshot','transaction']) test(`workspace preparation has atomic business effects (${worker}, existing=${existing}, ${failure})`,{timeout:10_000},async t=>{
    const f=await fixture(t,{defaultWorkerPriority:worker==='codex'?'codex':'dsh_standard'})
    if (worker==='codex') nativeAdapter(f)
    if (existing) f.service.ledger.upsertProject({name:'Custom project',canonicalPath:f.root})
    const original=f.service.ledger.createTask({objective:request.objective,state:'completed',acceptance:['Verify']})
    const args={...workerRequest(f,worker),mutatesWorkspace:true},scope={...f.scope,codexMutationAuthority:worker==='codex'}
    const controller=new AbortController(),gate=baselineBarrier(t,f.service,f.root)
    const before=businessRows(f.service),run=f.service.operate(args,{...scope,signal:controller.signal}),settled=Promise.allSettled([run])
    try {
      await waitEntered(gate,run)
      if (failure==='limit') f.service.updateRuntimeSettings({routeCandidateLimit:1})
      if (failure==='history') f.service.flags.set('history.read',false)
      if (failure==='cancel') controller.abort()
      if (failure==='snapshot') {
        gate.fail(new Error('Synthetic baseline read failure'))
      }
      if (failure==='transaction') f.service.database.db.exec("CREATE TEMP TRIGGER fail_execution BEFORE INSERT ON executions BEGIN SELECT RAISE(ABORT,'Synthetic final admission failure'); END")
    } finally {gate.restore();await settled}
    if (worker==='codex' && ['limit','history'].includes(failure)) {
      const runResult=await run
      assert.ok(executionOf(runResult))
      assert.deepEqual(counts(f.service),{tasks:2,executions:2,outbox:2,triggers:1,workspace_baselines:1,leases:1})
      assert.equal(f.calls.filter(call=>call.method==='turn/start').length,1)
      if (existing) assert.equal(f.service.database.db.prepare('SELECT name FROM projects').get().name,'Custom project')
      return
    }
    await assert.rejects(run)
    if (worker!=='codex') assert.deepEqual(businessRows(f.service),before)
    else {
      const rows=f.service.database.db.prepare("SELECT * FROM outbox WHERE method='turn/start'").all()
      assert.deepEqual(rows,[])
      assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM workspace_baselines').get().n,0)
    }
    assert.equal(f.service.ledger.getTask(original.taskId).state,'completed')
    const leases=f.service.database.db.prepare('SELECT * FROM leases').all()
    assert.equal(leases.length,1);assert.equal(leases[0].lease_state,'released');assert.equal(leases[0].execution_id,null)
    assert.equal(f.calls.filter(call=>['subagent/start','turn/start'].includes(call.method)).length,0)
  })
}

for (const worker of ['internal','dsh_subagent','codex']) test(`same request shares baseline preparation while unrelated workspace writers remain excluded (${worker})`,{timeout:10_000},async t=>{
  const f=await fixture(t,{defaultWorkerPriority:worker==='codex'?'codex':'dsh_standard'})
  if (worker==='codex') nativeAdapter(f)
  const peer=await peerFixture(f),args={...workerRequest(f,worker),mutatesWorkspace:true},scope={...f.scope,codexMutationAuthority:worker==='codex'}
  const task=f.service.ledger.createTask({objective:request.objective,acceptance:['Verify']})
  const unrelated=f.service.ledger.createTask({objective:'Independent unrelated work',acceptance:['Verify']})
  const gate=baselineBarrier(t,f.service,f.root),run=f.service.operate(args,scope),settled=Promise.allSettled([run])
  try {
    await waitEntered(gate,run)
    const mid=counts(f.service),lease=f.service.database.db.prepare('SELECT * FROM leases').get()
    assert.equal(lease.execution_id,null);assert.equal(lease.workspace_location_id,null)
    const pending=await peer.operate(args,scope)
    assert.equal(pending.taskSubmitted,false);assert.equal(pending.pending,true);assert.equal(pending.executionId,null)
    const row=f.service.database.db.prepare('SELECT * FROM execution_requests WHERE trigger_id=?').get(pending.triggerId)
    assert.equal(row.lease_id,lease.lease_id)
    assert.deepEqual(counts(f.service),mid)
    await assert.rejects(peer.operate({...args,worker:'internal',agentPreset:undefined,taskId:unrelated.taskId,requestId:'unrelated-writer'},scope),{code:'LEASE_CONFLICT'})
    assert.deepEqual(counts(f.service),{...mid,triggers:mid.triggers+1})
    assert.equal(f.service.ledger.getTask(task.taskId).state,worker==='codex'?'active':'open')
  } finally {gate.restore();await settled;await peer.dispose()}
  const id=executionOf(await run),replay=await f.service.operate(args,scope)
  assert.equal(replay.executionId,id)
  assert.equal(counts(f.service).workspace_baselines,1)
  assert.equal(counts(f.service).leases,1)
  assert.equal(counts(f.service).tasks,2)
  assert.equal(f.calls.filter(call=>['subagent/start','turn/start'].includes(call.method)).length,worker==='internal'?0:1)
})

for (const worker of ['internal','dsh_subagent']) for (const failure of ['snapshot','cancel']) test(`same ID retries after safe baseline ${failure} without stale business data (${worker})`,{timeout:10_000},async t=>{
  const f=await fixture(t),args={...workerRequest(f,worker),mutatesWorkspace:true},scope=f.scope
  f.service.ledger.createTask({objective:request.objective,state:'completed',acceptance:['Verify']})
  const gate=baselineBarrier(t,f.service,f.root),controller=new AbortController()
  const run=f.service.operate(args,{...scope,signal:controller.signal}),settled=Promise.allSettled([run])
  try {await waitEntered(gate,run);if(failure==='snapshot')gate.fail(new Error('Synthetic capture failure'));else controller.abort()}
  finally {gate.restore();await settled}
  await assert.rejects(run)
  const result=await f.service.operate(args,scope)
  assert.ok(executionOf(result))
  assert.deepEqual(counts(f.service),{tasks:2,executions:1,outbox:0,triggers:1,workspace_baselines:1,leases:2})
  assert.equal(f.service.database.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='execution.request_bound'").get().n,1)
})

for (const failure of [false,true]) test(`concurrent project edit survives baseline ${failure?'rejection':'commit'}`,{timeout:10_000},async t=>{
  const f=await fixture(t),peer=await peerFixture(f),args={...workerRequest(f,'internal'),mutatesWorkspace:true}
  f.service.ledger.upsertProject({name:'Original name',canonicalPath:f.root})
  f.service.ledger.createTask({objective:args.objective,acceptance:['Verify']})
  const gate=baselineBarrier(t,f.service,f.root),run=f.service.operate(args,f.scope),settled=Promise.allSettled([run])
  try {
    await waitEntered(gate,run)
    peer.ledger.upsertProject({name:'Legitimate concurrent edit',canonicalPath:f.root})
    if(failure)f.service.flags.set('history.read',false)
  } finally {gate.restore();await settled;await peer.dispose()}
  if(failure)await assert.rejects(run,configChanged);else assert.ok(executionOf(await run))
  assert.equal(f.service.database.db.prepare('SELECT name FROM projects').get().name,'Legitimate concurrent edit')
})

for (const kind of ['new','resume','fork']) for (const unknown of [false,true]) test(`native control ${unknown?'unknown':'failed'} does not become task success (${kind})`,async t=>{
  const f=await fixture(t,{defaultWorkerPriority:'codex'}),adapter=nativeAdapter(f)
  f.service.flags.set('routing.fork',true)
  const args=nativeWork(f,kind),scope={...f.scope,codexMutationAuthority:true},invoke=adapter.request
  adapter.request=async (method,params)=>{
    if(method===(kind==='new'?'thread/start':kind==='resume'?'thread/resume':'thread/fork')) {
      f.calls.push({method,params});throw Object.assign(new Error('Synthetic control failure'),{deliveryUnknown:unknown})
    }
    return invoke(method,params)
  }
  const run=await f.service.operate(args,scope)
  assert.equal(run.taskSubmitted,false);assert.equal(run.incomplete,true);assert.equal(confirmed(run),false)
  assert.equal(f.calls.some(call=>call.method==='turn/start'),false)
  const before=f.calls.length
  await f.restart()
  const replay=await f.service.operate(args,scope)
  assert.equal(replay.taskSubmitted,false);assert.equal(confirmed(replay),false);assert.equal(f.calls.length,before)
  assert.equal(replay.requestState,unknown?'reconciling':kind==='fork'?'interrupted':'closed')
})

for (const state of ['unknown','running','succeeded','failed']) test(`actual Codex objective ${state} is replayed by operation identity`,async t=>{
  const f=await fixture(t,{defaultWorkerPriority:'codex'}),adapter=nativeAdapter(f)
  const args=nativeWork(f,'new'),scope={...f.scope,codexMutationAuthority:true},invoke=adapter.request
  if(state==='unknown')adapter.request=async(method,params)=>{if(method==='turn/start'){f.calls.push({method,params});throw Object.assign(new Error('Lost reply'),{deliveryUnknown:true})}return invoke(method,params)}
  const run=await f.service.operate(args,scope),id=executionOf(run)
  if(['succeeded','failed'].includes(state))f.service.projectCodexNotification({method:'turn/completed',params:{threadId:'created-thread',turn:{id:'objective-turn',status:state==='succeeded'?'completed':'failed'}}})
  const result={executionId:id,output:'Original persisted objective result'}
  if(state==='succeeded')f.service.results.record(id,result,{delivered:true})
  const before=f.calls.length,replay=await f.service.operate(args,scope)
  assert.equal(replay.executionId,id);assert.equal(replay.executionState,state==='unknown'?'dispatch_unknown':state)
  assert.equal(replay.requestState,state==='unknown'?'reconciling':'submitted')
  assert.equal(replay.taskSubmitted,state!=='unknown')
  const stored=f.service.database.db.prepare('SELECT result_json FROM execution_results WHERE execution_id=?').get(id)
  assert.deepEqual(replay.result,stored?JSON.parse(stored.result_json):null)
  assert.equal(f.calls.length,before)
  const other=await f.service.operate({...args,requestId:'other',objective:'Next objective'},scope)
  if(['unknown','running'].includes(state))assert.equal(other.code,'EXECUTION_SESSION_BUSY')
})

test('authorized steer is the requested operation and retains the original active turn claims',async t=>{
  const f=await fixture(t,{defaultWorkerPriority:'codex'}),adapter=nativeAdapter(f),args=nativeWork(f,'new'),scope={...f.scope,codexMutationAuthority:true}
  const run=await f.service.operate(args,scope),originalId=executionOf(run),threadId='created-thread',invoke=adapter.request
  f.service.flags.set('control.steer',true)
  adapter.request=async(method,params)=>{
    if(method==='thread/read'){f.calls.push({method,params});return {thread:{id:threadId,cwd:f.root,turns:[{id:'objective-turn',status:'inProgress'}]}}}
    return invoke(method,params)
  }
  const correction={...args,requestId:'correction',kind:'correction',objective:'Correct this active turn'}
  const result=await f.service.operate(correction,scope),id=executionOf(result)
  assert.ok(id);assert.notEqual(id,originalId)
  const replay=await f.service.operate(correction,scope)
  assert.equal(replay.executionId,id);assert.equal(replay.executionState,'succeeded');assert.equal(replay.taskSubmitted,true)
  assert.equal(f.calls.filter(call=>call.method==='turn/steer').length,1)
  assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM execution_request_claims WHERE trigger_id=?').get(run.triggerId).n>0,true)
})

for (const worker of ['internal','dsh_subagent']) test(`confirmed process death releases unbound baseline preparation and retries once (${worker})`,{timeout:10_000},async t=>{
  const f=await fixture(t),args={...workerRequest(f,worker),mutatesWorkspace:true}
  f.service.ledger.createTask({objective:args.objective,state:'completed',acceptance:['Verify']})
  await crashedOwner(t,f,'baseline',args)
  assert.equal(f.service.database.db.prepare("SELECT COUNT(*) AS n FROM leases WHERE lease_state='active'").get().n,1)
  await f.restart()
  const run=await f.service.operate(args,f.scope)
  assert.ok(run.executionId)
  assert.deepEqual(counts(f.service),{tasks:2,executions:1,outbox:0,triggers:1,workspace_baselines:1,leases:2})
  assert.equal(f.service.database.db.prepare("SELECT COUNT(*) AS n FROM leases WHERE execution_id IS NULL AND lease_state='released'").get().n,1)
  assert.equal(f.calls.filter(call=>call.method==='subagent/start').length,worker==='internal'?0:1)
})

test('control-only crash is never replayed as success, retains claims and has explicit operator recovery',{timeout:10_000},async t=>{
  const f=await fixture(t,{defaultWorkerPriority:'codex'}),args=workerRequest(f,'codex'),scope={...f.scope,codexMutationAuthority:true}
  const task=f.service.ledger.createTask({objective:args.objective,acceptance:['Verify']})
  await crashedOwner(t,f,'control',args)
  await f.restart()
  const replay=await f.service.operate(args,scope)
  assert.equal(replay.requestState,'reconciling');assert.equal(replay.taskSubmitted,false);assert.equal(replay.executionId,null)
  assert.deepEqual(counts(f.service),{tasks:1,executions:1,outbox:1,triggers:1,workspace_baselines:0,leases:0})
  const busy=await f.service.operate({...args,taskId:task.taskId,requestId:'after-crash'},scope)
  assert.equal(busy.code,'EXECUTION_SESSION_BUSY')
  await assert.rejects(f.service.operate({action:'reconcile_execution',triggerId:replay.triggerId,proof:'quiescent',acceptanceSummary:'Inspect inert thread'},f.scope),/authenticated operator/)
  const closed=await f.service.operate({action:'reconcile_execution',triggerId:replay.triggerId,proof:'quiescent',acceptanceSummary:'Fixture confirms no objective input was submitted'},scope)
  assert.equal(closed.requestState,'closed');assert.equal(closed.taskSubmitted,false);assert.equal(closed.retryRequiresNewRequestId,true)
  assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM execution_request_claims').get().n,0)
  assert.deepEqual(f.calls,[])
})

for (const worker of ['internal','dsh_subagent']) test(`clean unload during baseline drains preparation before its retry (${worker})`,{timeout:10_000},async t=>{
  const f=await fixture(t),args={...workerRequest(f,worker),mutatesWorkspace:true}
  f.service.ledger.createTask({objective:args.objective,acceptance:['Verify']})
  const gate=baselineBarrier(t,f.service,f.root),run=f.service.operate(args,f.scope),settled=Promise.allSettled([run])
  await waitEntered(gate,run)
  const closing=f.service.dispose()
  gate.restore();await settled;await closing
  await assert.rejects(run)
  await f.restart()
  const accepted=await f.service.operate(args,f.scope)
  assert.ok(executionOf(accepted))
  assert.equal(counts(f.service).executions,1)
  assert.equal(counts(f.service).workspace_baselines,1)
})

test('a live owner is not recovered by another instance startup or expiry during dispatch',{timeout:10_000},async t=>{
  const f=await fixture(t,{defaultWorkerPriority:'codex'}),adapter=nativeAdapter(f),args=nativeWork(f,'new'),scope={...f.scope,codexMutationAuthority:true}
  const gate=callBarrier(adapter,'thread/start'),run=f.service.operate(args,scope),settled=Promise.allSettled([run])
  let peer
  try {
    await waitEntered(gate,run)
    f.service.database.db.prepare("UPDATE execution_requests SET updated_at='1970-01-01T00:00:00Z'").run()
    peer=await peerFixture(f)
    assert.equal(peer.database.db.prepare('SELECT outbox_state FROM outbox').get().outbox_state,'sending')
    const same=await peer.operate(args,scope)
    assert.equal(same.pending,true)
    await assert.rejects(peer.operate({action:'reconcile_execution',triggerId:same.triggerId,proof:'quiescent',acceptanceSummary:'Cannot override live owner'},scope),/dispatch owner/)
    await peer.dispose()
    assert.equal(f.service.database.db.prepare('SELECT outbox_state FROM outbox').get().outbox_state,'sending')
  } finally {gate.release.resolve();await settled;await peer?.dispose()}
  assert.ok(executionOf(await run))
  assert.equal(f.service.database.db.prepare("SELECT execution_state FROM executions e JOIN outbox o USING(execution_id) WHERE o.method='turn/start'").get().execution_state,'running')
})

test('a fenced owner cannot commit its captured baseline or dispatch a worker',{timeout:10_000},async t=>{
  const f=await fixture(t),args={...workerRequest(f,'internal'),mutatesWorkspace:true}
  f.service.ledger.createTask({objective:args.objective,acceptance:['Verify']})
  const gate=baselineBarrier(t,f.service,f.root),run=f.service.operate(args,f.scope),settled=Promise.allSettled([run])
  try {
    await waitEntered(gate,run)
    f.service.database.db.prepare("UPDATE execution_requests SET owner_token='replacement-fence'").run()
  } finally {gate.restore();await settled}
  const progress=await run
  assert.equal(progress.pending,true);assert.equal(progress.taskSubmitted,false)
  assert.equal(counts(f.service).executions,0);assert.equal(counts(f.service).workspace_baselines,0)
  assert.equal(f.service.database.db.prepare('SELECT lease_state FROM leases').get().lease_state,'released')
  assert.deepEqual(f.calls,[])
})

for (const worker of ['internal','dsh_subagent','codex']) test(`execution transactions use prepared directory identities (${worker})`,async t=>{
  const f=await fixture(t,{defaultWorkerPriority:worker==='codex'?'codex':'dsh_standard'})
  if(worker==='codex')nativeAdapter(f)
  const args={...workerRequest(f,worker),mutatesWorkspace:true},scope={...f.scope,codexMutationAuthority:worker==='codex'}
  f.service.ledger.createTask({objective:args.objective,state:'completed',acceptance:['Verify']})
  for (const method of ['resolveProject','resolveSession']) {
    const original=f.service.ledger[method].bind(f.service.ledger)
    f.service.ledger[method]=(...params)=>{assert.equal(f.service.database.db.isTransaction,false,method+' performed filesystem work inside a transaction');return original(...params)}
  }
  assert.ok(executionOf(await f.service.operate(args,scope)))
})

import { mkdirSync } from 'node:fs'
for (const worker of ['internal','dsh_subagent']) test(`a preparing request does not serialize unrelated workspaces (${worker})`,{timeout:10_000},async t=>{
  const f=await fixture(t),peer=await peerFixture(f),args={...workerRequest(f,worker),mutatesWorkspace:true}
  f.service.ledger.createTask({objective:args.objective,acceptance:['Verify']})
  const other=f.service.ledger.createTask({objective:'Parallel work in a different directory',acceptance:['Verify']})
  const directory=path.join(f.root,'parallel');mkdirSync(directory)
  const gate=baselineBarrier(t,f.service,f.root),run=f.service.operate(args,f.scope),settled=Promise.allSettled([run])
  try {
    await waitEntered(gate,run)
    // Sibling paths are required because nested writer leases intentionally conflict.
    const separate=realpathSync(mkdtempSync(path.join(os.tmpdir(),'pac-independent-')))
    t.after(()=>rmSync(separate,{recursive:true,force:true}))
    peer.config={...peer.config,allowedWorkspaceRoots:[f.root,separate]}
    const parallel=await peer.operate({...args,taskId:other.taskId,requestId:'parallel',workspacePath:separate},{agent:{session:{id:'parallel-caller',seq:0,header:{cwd:separate}}},callerWorkspaceRoot:separate})
    assert.ok(executionOf(parallel))
    assert.equal(counts(f.service).workspace_baselines,1)
  } finally {gate.restore();await settled;await peer.dispose()}
  assert.ok(executionOf(await run))
  assert.equal(counts(f.service).executions,2);assert.equal(counts(f.service).workspace_baselines,2)
})

async function historicalWork(f) {
  const ref=f.service.ledger.upsertSession({system:'codex',externalId:'original-thread',sourceKind:'app_server_thread',cwd:f.root,durability:'durable'})
  const h=f.service.ledger.history
  h.stage({sessionRefId:ref.sessionRefId,sourceSystem:'codex',sourceKind:'message',sourceUri:'codex://original-thread',sourceLocator:'first',sourceIdentity:'first',text:request.objective,authorRole:'user'})
  h.complete(ref.sessionRefId)
  f.service.analysisRuns.run=async(options,commit)=>commit(options.input.messages?{tasks:[{id:'new:one',title:request.objective,goal:request.objective,summary:'Fixture original work',state:'open'}],assignments:options.input.messages.map(message=>({messageId:message.messageId,taskIds:['new:one'],status:'assigned'}))}:{merges:[]})
  await h.segmentNext()
  return f.service.database.db.prepare('SELECT * FROM session_tasks WHERE session_ref_id=?').get(ref.sessionRefId)
}

test('a completed historical parent, its new child and all native identities share dispatch occupancy',{timeout:10_000},async t=>{
  const f=await fixture(t,{defaultWorkerPriority:'codex'});nativeAdapter(f)
  const old=await historicalWork(f),parent=f.service.ledger.createTask({objective:request.objective,state:'completed',acceptance:['Verify']})
  f.service.database.db.prepare('INSERT INTO task_sources VALUES(?,?,?,?,?,?,?)').run(`history:${old.session_task_id}`,parent.taskId,old.session_ref_id,old.session_task_id,old.context_version,'[]',new Date().toISOString())
  const peer=await peerFixture(f),args={...workerRequest(f,'codex'),sessionTaskId:old.session_task_id},scope={...f.scope,codexMutationAuthority:true}
  const gate=codexBarrier(f.service,f.calls,'thread/resume'),run=f.service.operate(args,scope),settled=Promise.allSettled([run])
  try {
    await waitEntered(gate,run)
    const child=f.service.database.db.prepare('SELECT task_id FROM tasks WHERE parent_task_id=?').get(parent.taskId)
    assert.ok(child)
    for (const [index,identity] of [{taskId:parent.taskId},{taskId:child.task_id},{sessionTaskId:old.session_task_id},{sessionId:'original-thread',sourceSystem:'codex'}].entries()) {
      const result=await peer.operate({...workerRequest(f,'codex'),...identity,requestId:'other-'+index,objective:'Competing objective'},scope)
      assert.equal(result.code,'EXECUTION_SESSION_BUSY')
    }
  } finally {gate.release.resolve();await settled;await peer.dispose()}
  assert.ok(executionOf(await run))
  assert.equal(counts(f.service).tasks,2)
  assert.equal(f.calls.filter(call=>call.method==='turn/start').length,1)
  assert.equal(JSON.parse(f.calls.find(call=>call.method==='turn/start').params.input[0].text).objective,args.objective)
})

for (const denied of ['worker','permission','workspace']) test(`post-admission native stages retain current ${denied} authorization`,{timeout:10_000},async t=>{
  const f=await fixture(t,{defaultWorkerPriority:'codex'});nativeAdapter(f)
  const args=nativeWork(f,'new'),scope={...f.scope,codexMutationAuthority:true},gate=codexBarrier(f.service,f.calls)
  const run=f.service.operate(args,scope),settled=Promise.allSettled([run])
  try {
    await waitEntered(gate,run)
    if(denied==='worker')f.service.config={...f.service.config,codexWorkerEnabled:false}
    if(denied==='permission')f.service.flags.set('codex.new_thread.execute',false)
    if(denied==='workspace')f.service.config={...f.service.config,allowedWorkspaceRoots:[path.join(f.root,'disallowed')]}
  } finally {gate.release.resolve();await settled}
  await assert.rejects(run)
  const progress=await f.service.operate(args,scope)
  assert.equal(progress.taskSubmitted,false);assert.equal(progress.requestState,'interrupted')
  assert.equal(progress.executionState,null)
  assert.deepEqual(mutationCalls(f).map(call=>call.method),['thread/start'])
})

test('a conflicting request cannot recover or mutate an abandoned preparation',{timeout:10_000},async t=>{
  const f=await fixture(t),args={...workerRequest(f,'internal'),mutatesWorkspace:true}
  f.service.ledger.createTask({objective:args.objective,acceptance:['Verify']})
  await crashedOwner(t,f,'baseline',args)
  const db=f.service.database.db,owner=db.prepare('SELECT * FROM execution_requests').get(),lease=db.prepare('SELECT * FROM leases').get()
  await assert.rejects(f.service.operate({...args,limit:1},f.scope),/already bound/)
  assert.deepEqual(db.prepare('SELECT * FROM execution_requests').get(),owner)
  assert.deepEqual(db.prepare('SELECT * FROM leases').get(),lease)
  const result=await f.service.operate(args,f.scope)
  assert.ok(result.executionId)
})
