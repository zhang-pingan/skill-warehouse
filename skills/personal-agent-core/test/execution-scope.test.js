/** Scope conflicts never acquire a native session or write a replacement binding. */
import test from 'node:test'
import assert from 'node:assert/strict'
import {runScope} from './query-scope-fixture.js'
const check=(name,fn)=>test(name,()=>runScope(fn))
const protectedRows=db=>Object.fromEntries(['tasks','task_sources','task_sessions','executions','execution_sessions','outbox']
 .map(table=>[table,db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
function mockNative(s,cwd){
 const calls=[]
 let turns=0
 s.flags.set('routing.resume',true)
 s.adapter.request=async(method,params)=>{
  calls.push({method,params})
  if(method==='thread/read')return {thread:{id:params.threadId,cwd,turns:[],status:{type:'idle'}}}
  if(method==='thread/resume')return {cwd,runtimeWorkspaceRoots:[cwd],thread:{id:params.threadId,cwd,turns:[],status:{type:'idle'}}}
  if(method==='turn/start')return {thread:{id:params.threadId},turn:{id:++turns===1?'scope-test-turn':'scope-test-turn-'+turns,status:'inProgress'}}
  throw new Error('Unexpected simulated native operation '+method)
 }
 return calls
}

for(const identity of ['task','history','session','task+history','task+session','history+session','all']){
 check(`foreign ledger binding blocks explicit ${identity}`,async({s,op,db,l,link,rows:{AC,BC},projects,f})=>{
  link(AC,AC.taskId)
  l.upsertSession({system:'codex',externalId:'AC',cwd:BC.cwd,sourceKind:'app_server_thread',durability:'durable'})
  const calls=mockNative(s,BC.cwd),before=protectedRows(db)
  const ids={...(['task','task+history','task+session','all'].includes(identity)?{taskId:AC.taskId}:{}),
   ...(['history','task+history','history+session','all'].includes(identity)?{sessionTaskId:'AC'}:{}),
   ...(['session','task+session','history+session','all'].includes(identity)?{sessionId:'AC'}:{})}
  for(const action of ['route','execute']){
   const result=await s.operate({action,...ids,objective:'invoice AC',intent:'continue',projectId:projects.B,sourceSystem:'codex',requestId:'scope-'+identity,mutatesWorkspace:false},{...f.scope,codexMutationAuthority:true})
   assert.equal(result.blocked,true);assert.equal(result.code,'EXECUTION_SCOPE_CONFLICT')
   assert.deepEqual(protectedRows(db),before);assert.deepEqual(calls,[])
  }
 })
}

check('text and recent candidates filter a conflicting binding before rank, count and paging',async({s,discover,link,l,rows:{AC,BC},projects})=>{
 link(AC,AC.taskId)
 l.upsertSession({system:'codex',externalId:'AC',cwd:BC.cwd,sourceKind:'app_server_thread',durability:'durable'})
 const filters={projectId:projects.B,sourceSystem:'codex',limit:1}
 for(const query of ['invoice AC','parakeet']){
  const result=await discover(query,filters)
  assert.ok(result.candidates.every(x=>x.taskId!==AC.taskId && x.sessionTaskId!=='AC'))
  assert.equal(result.coverage.lanes.fallback.total+result.coverage.lanes.matches.total,1)
  const next=await discover(query,{...filters,offset:1})
  assert.equal(next.candidates.length,0);assert.equal(next.coverage.truncated,false)
 }
 let supplied
 s.config={...s.config,semanticRoutingEnabled:true};s.context.sessionController={}
 s.analysisRuns.run=async({input})=>{
  supplied=input.candidates
  return {sessionId:'mock-analysis',value:{candidates:input.candidates.map(x=>({candidateId:x.candidateId,compatible:false,confidence:0,reason:'unrelated'}))}}
 }
 const model=await s.semanticCandidates({query:'invoice AC',objective:'invoice AC',...filters})
 assert.ok(supplied.every(x=>x.candidateId!==AC.taskId));assert.equal(model.association.status,'complete')
})

for(const filtered of [true,false])check(`ledger selection preserves native cross-directory continuation, filtered=${filtered}`,async({s,db,l,link,rows:{AC,BC},projects,f})=>{
 link(AC,AC.taskId)
 l.upsertSession({system:'codex',externalId:'AC',cwd:BC.cwd,sourceKind:'app_server_thread',durability:'durable'})
 const calls=mockNative(s,BC.cwd)
 const result=await s.operate({action:'execute',taskId:AC.taskId,objective:'invoice AC',intent:'continue',sourceSystem:'codex',...(filtered?{projectId:projects.A}:{}),requestId:'legal-directory',mutatesWorkspace:false},{...f.scope,codexMutationAuthority:true})
 assert.ok(result.taskSubmitted);assert.equal(result.taskId,AC.taskId)
 assert.deepEqual(calls.filter(x=>x.method!=='thread/read').map(x=>x.method),['thread/resume','turn/start'])
 assert.equal(l.getTask(AC.taskId).projectId,projects.A)
 assert.ok(db.prepare('SELECT task_id FROM executions').all().every(x=>x.task_id===AC.taskId))
})

for(const change of ['rebind','bind-unbound','remove','task-project']){
 check(`fresh admission stops binding change after discovery: ${change}`,async({s,db,sql,rows:{AD,BD},link,f,filters})=>{
  if(change!=='bind-unbound')link(AD,AD.taskId)
  const original=s.semanticCandidates.bind(s)
  s.semanticCandidates=async args=>{
   const discovery=await original(args)
   if(change==='rebind')sql("UPDATE task_sources SET task_id=? WHERE source_key='history:AD'",BD.taskId)
   if(change==='bind-unbound')link(AD,BD.taskId)
   if(change==='remove')sql("DELETE FROM task_sources WHERE source_key='history:AD'")
   if(change==='task-project')sql('UPDATE tasks SET project_id=? WHERE task_id=?',BD.projectId,AD.taskId)
   return discovery
  }
  const result=await s.operate({action:'execute',...filters,sessionTaskId:'AD',objective:'invoice AD',intent:'continue',worker:'internal',mutatesWorkspace:false,requestId:change},f.scope)
  assert.equal(result.blocked,true);assert.ok(['EXECUTION_SCOPE_CONFLICT','EXECUTION_TARGET_CHANGED'].includes(result.code))
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n,4)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM executions').get().n,0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n,0)
  assert.equal(db.prepare("SELECT task_id FROM task_sources WHERE source_key='history:AD'").get()?.task_id,
   change==='remove'?undefined:change==='task-project'?AD.taskId:BD.taskId)
 })
 check(`final transaction stops binding change after workspace preparation: ${change}`,async({s,db,sql,rows:{AD,BD},link,f,filters})=>{
  if(change!=='bind-unbound')link(AD,AD.taskId)
  const prepare=s.prepareExecutionWorkspace.bind(s)
  let observed
  s.prepareExecutionWorkspace=async(...args)=>{
   const prepared=await prepare(...args)
   if(change==='rebind')sql("UPDATE task_sources SET task_id=? WHERE source_key='history:AD'",BD.taskId)
   if(change==='bind-unbound')link(AD,BD.taskId)
   if(change==='remove')sql("DELETE FROM task_sources WHERE source_key='history:AD'")
   if(change==='task-project')sql('UPDATE tasks SET project_id=? WHERE task_id=?',BD.projectId,AD.taskId)
   observed=protectedRows(db)
   return prepared
  }
  const result=await s.operate({action:'execute',...filters,sessionTaskId:'AD',objective:'invoice AD',intent:'continue',worker:'internal',workspacePath:AD.cwd,mutatesWorkspace:true,requestId:change},f.scope)
  assert.equal(result.blocked,true);assert.ok(['EXECUTION_SCOPE_CONFLICT','EXECUTION_TARGET_CHANGED'].includes(result.code))
  assert.deepEqual(protectedRows(db),observed)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace_baselines').get().n,0)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM leases WHERE lease_state='active'").get().n,0)
 })
}

check('native preflight cannot replace the discovered binding before the first control operation',async({s,db,l,sql,link,rows:{AC,BC},projects,f})=>{
 link(AC,AC.taskId)
 const calls=mockNative(s,AC.cwd),request=s.adapter.request
 s.adapter.request=async(method,params)=>{
  const response=await request(method,params)
  if(method==='thread/read')sql("UPDATE task_sources SET task_id=? WHERE source_key='history:AC'",BC.taskId)
  return response
 }
 const result=await s.operate({action:'execute',projectId:projects.A,sourceSystem:'codex',sessionTaskId:'AC',objective:'invoice AC',intent:'continue',requestId:'native-race',mutatesWorkspace:false},{...f.scope,codexMutationAuthority:true})
 assert.ok(result.blocked);assert.equal(result.code,'EXECUTION_TARGET_CHANGED')
 assert.deepEqual(calls.map(x=>x.method),['thread/read'])
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM executions').get().n,0)
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n,4)
 assert.equal(db.prepare("SELECT task_id FROM task_sources WHERE source_key='history:AC'").get().task_id,BC.taskId)
})

check('binding change after an acknowledged resume stops the subsequent turn',async({s,db,sql,link,rows:{AC,BC},projects,f})=>{
 link(AC,AC.taskId)
 const calls=mockNative(s,AC.cwd),request=s.adapter.request
 s.adapter.request=async(method,params)=>{
  const response=await request(method,params)
  if(method==='thread/resume')sql("UPDATE task_sources SET task_id=? WHERE source_key='history:AC'",BC.taskId)
  return response
 }
 await assert.rejects(s.operate({action:'execute',projectId:projects.A,sourceSystem:'codex',sessionTaskId:'AC',objective:'invoice AC',intent:'continue',requestId:'between-controls',mutatesWorkspace:false},{...f.scope,codexMutationAuthority:true}),{code:'EXECUTION_TARGET_CHANGED'})
 assert.ok(!calls.some(x=>x.method==='turn/start'))
 assert.deepEqual(db.prepare('SELECT method FROM outbox').all().map(x=>x.method),['thread/resume'])
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n,4)
 assert.equal(db.prepare("SELECT task_id FROM task_sources WHERE source_key='history:AC'").get().task_id,BC.taskId)
})

check('an unimported native session retains its requested registered project when adopting a Task',async({s,l,rows:{AC,BC},projects,f})=>{
 l.upsertSession({system:'codex',externalId:'unimported-scope',cwd:AC.cwd,sourceKind:'app_server_thread',durability:'durable'})
 const calls=mockNative(s,BC.cwd)
 const result=await s.operate({action:'execute',projectId:projects.A,sourceSystem:'codex',sessionId:'unimported-scope',objective:'Adopt native scope',intent:'continue',requestId:'native-scope-adoption',mutatesWorkspace:false},{...f.scope,codexMutationAuthority:true})
 assert.ok(result.taskSubmitted)
 assert.equal(l.getTask(result.taskId).projectId,projects.A)
 assert.ok(calls.filter(x=>x.method!=='thread/read').every(x=>x.params.threadId==='unimported-scope'))
})

const operator = {codexMutationAuthority:true}
const nativeRequest = (row, requestId) => ({action:'execute',requestId,objective:'invoice '+row.id,
  sourceSystem:row.system,projectId:row.projectId,intent:'continue',mutatesWorkspace:false})

async function completedFork({s,l,db,sql,rows:{AC}},objective='invoice AC'){
  sql('DELETE FROM task_sessions WHERE session_ref_id=?',AC.ref)
  s.flags.set('routing.fork',true)
  const calls=mockNative(s,AC.cwd),request=s.adapter.request
  s.adapter.request=async(method,params)=>{
    if(method==='thread/fork'){
      calls.push({method,params})
      return {cwd:AC.cwd,runtimeWorkspaceRoots:[AC.cwd],thread:{id:'child',forkedFromId:params.threadId,cwd:AC.cwd}}
    }
    const result=await request(method,params)
    if(method==='thread/read')result.thread.turns=[{id:'previous',status:'completed'}]
    return result
  }
  const fork=await s.operate({...nativeRequest(AC,'fork'),objective,sessionTaskId:AC.id,sessionAction:'fork'},operator)
  assert.equal(fork.taskSubmitted,true)
  assert.deepEqual(calls.map(x=>x.method),['thread/read','thread/read','thread/resume','thread/fork','turn/start'])
  assert.equal(calls.at(-1).params.threadId,'child')
  assert.equal(l.getTask(fork.taskId).projectId,AC.projectId)
  assert.deepEqual(Object.fromEntries(l.getTask(fork.taskId).sessions.map(x=>[x.externalId,x.relation])),{AC:'fork_source',child:'executor'})
  assert.equal(db.prepare("SELECT task_id FROM task_sources WHERE source_key='history:AC'").get().task_id,fork.taskId)
  s.projectCodexNotification({method:'turn/completed',params:{threadId:'child',turn:{id:'scope-test-turn',status:'completed'}}})
  calls.length=0
  return {taskId:fork.taskId,calls}
}

check('forking an imported target keeps the original history owner when its directory moves',async fixture=>{
  const {s,l,db,rows:{AC,BC}}=fixture
  const {calls}=await completedFork(fixture)
  l.upsertSession({system:'codex',externalId:AC.id,cwd:BC.cwd})
  const before=protectedRows(db)
  for(const action of ['route','execute']){
    const result=await s.operate({...nativeRequest(BC,'moved'),action,sessionId:AC.id},operator)
    assert.equal(result.code,'EXECUTION_SCOPE_CONFLICT')
    assert.equal(result.decision.action,'blocked')
    assert.deepEqual(protectedRows(db),before)
    assert.deepEqual(calls,[])
  }
})

check('a shared session excludes only foreign history owners before ambiguity and paging',async({s,l,link,sql,rows:{AC,BC},db})=>{
  link(AC,AC.taskId)
  l.attachTaskSession(AC.taskId,AC.ref,{relation:'interaction'})
  l.upsertSession({system:'codex',externalId:AC.id,cwd:BC.cwd})
  const calls=mockNative(s,BC.cwd)
  const args={...nativeRequest(BC,'shared'),action:'route',sessionId:AC.id}
  assert.equal((await s.operate(args,operator)).code,'EXECUTION_SCOPE_CONFLICT')
  const addHistory=(id,taskId)=>{
    sql(`INSERT INTO session_tasks(session_task_id,session_ref_id,title,goal,summary,state,context_version)
      VALUES(?,?,?,?,'','open','v')`,id,AC.ref,id,id)
    link({...AC,id},taskId)
  }
  addHistory('local',BC.taskId)
  const valid=await s.operate({...args,limit:1},operator)
  assert.equal(valid.target.taskId,BC.taskId)
  assert.equal(valid.target.sessionTaskId,'local')
  assert.equal(valid.target.sessionId,AC.id)
  assert.equal(valid.coverage.candidateRangeComplete,true)
  calls.length=0
  addHistory('second',l.createTask({objective:'second',projectId:BC.projectId,acceptance:['Verify']}).taskId)
  const before=protectedRows(db)
  for(const action of ['route','execute']){
    const both=await s.operate({...args,action},operator)
    assert.equal(both.code,'EXECUTION_TARGET_AMBIGUOUS')
    assert.deepEqual(both.candidates.map(c=>c.sessionTaskId).sort(),['local','second'])
    for(const offset of [0,1]){
      const result=await s.operate({...args,action,offset,limit:1,requestId:'page-'+offset},operator)
      assert.equal(result.code,'EXECUTION_DISCOVERY_INCOMPLETE')
    }
  }
  assert.deepEqual(protectedRows(db),before)
  assert.deepEqual(calls,[])
})

check('contradictory, foreign and missing explicit identities have distinct outcomes',async({s,link,db,rows:{AC,BC}})=>{
  link(AC,AC.taskId)
  const calls=mockNative(s,AC.cwd),before=protectedRows(db)
  const conflicts=[{sessionTaskId:BC.id},{sessionTaskId:'AD'},{sessionId:'AD'},{sessionTaskId:AC.id,sessionId:BC.id},
    {taskId:AC.taskId,sessionId:BC.id},{sessionTaskId:AC.id,taskId:BC.taskId}]
  const missing=[{sessionTaskId:'missing'},{taskId:'missing',sessionId:AC.id},{sessionId:'missing'}]
  for(const [i,ids] of [...conflicts,...missing].entries())for(const action of ['route','execute']){
    const result=await s.operate({...nativeRequest(AC,'identity-'+i),action,...ids},operator)
    assert.equal(result.code,i<conflicts.length?'EXECUTION_SCOPE_CONFLICT':'EXECUTION_TARGET_NOT_FOUND')
    assert.equal(result.decision.code,result.code)
    assert.equal(result.discovery.candidateCount,0)
  }
  assert.deepEqual(calls,[])
  assert.deepEqual(protectedRows(db),before)
})

function nativeBinding({l,sql,rows:{AC}},bound=true){
  const sessionId='native-worker'
  const {sessionRefId:ref}=l.upsertSession({system:'codex',externalId:sessionId,cwd:AC.cwd,sourceKind:'app_server_thread'})
  const key='session:'+ref
  l.attachTaskSession(AC.taskId,ref,{relation:'executor'})
  const bind=()=>sql('INSERT INTO task_sources VALUES(?,?,?,?,?,?,?)',key,AC.taskId,ref,null,null,'[]','2026-10-01T00:00:00Z')
  if(bound)bind()
  return {key,ref,bind,args:{...nativeRequest(AC,'binding-race'),sessionId}}
}

for(const bound of [true,false])check('native executor accepts its own binding transaction and replays once, initially bound='+bound,async fixture=>{
  const {s,db,rows:{AC}}=fixture
  const {key,args}=nativeBinding(fixture,bound)
  const calls=mockNative(s,AC.cwd)
  const result=await s.operate(args,operator)
  assert.equal(result.taskSubmitted,true)
  assert.equal(result.taskId,AC.taskId)
  assert.equal(db.prepare('SELECT task_id FROM task_sources WHERE source_key=?').get(key).task_id,AC.taskId)
  assert.equal((await s.operate(args,operator)).executionId,result.executionId)
  assert.deepEqual(calls.map(x=>x.method),['thread/read','thread/read','thread/resume','turn/start'])
})

for(const stage of ['first-read','second-read','resume'])for(const change of ['delete','rebind','executor','replace-source','create']){
  if(stage==='resume' && change==='create')continue
  check(`native binding ${change} at ${stage} stops before the next operation`,async fixture=>{
    const {s,db,sql,l,rows:{AC,BC}}=fixture
    const {key,ref,bind,args}=nativeBinding(fixture,change!=='create')
    const calls=mockNative(s,AC.cwd),request=s.adapter.request
    let afterChange
    s.adapter.request=async(method,params)=>{
      const reply=await request(method,params)
      if(calls.length===({'first-read':1,'second-read':2,resume:3})[stage]){
        if(change==='delete')sql('DELETE FROM task_sources WHERE source_key=?',key)
        if(change==='rebind')sql('UPDATE task_sources SET task_id=? WHERE source_key=?',BC.taskId,key)
        if(change==='executor')l.attachTaskSession(AC.taskId,ref,{relation:'interaction'})
        if(change==='replace-source')sql('UPDATE task_sources SET session_ref_id=? WHERE source_key=?',BC.ref,key)
        if(change==='create')bind()
        afterChange=protectedRows(db)
      }
      return reply
    }
    if(stage==='resume'){
      await assert.rejects(s.operate(args,operator),{code:'EXECUTION_TARGET_CHANGED'})
      const replay=await s.operate(args,operator)
      assert.equal(replay.taskSubmitted,false)
      assert.equal(replay.requestState,'interrupted')
      assert.deepEqual(replay.controlExecutions.map(x=>[x.method,x.state,x.dispatchState]),[['thread/resume','succeeded','acknowledged']])
      assert.equal(db.prepare('SELECT owner_token FROM execution_requests').get().owner_token,null)
      assert.ok(db.prepare('SELECT 1 FROM execution_request_claims').get())
      s.executionRequests.reconcile({triggerId:replay.triggerId,proof:'quiescent',acceptanceSummary:'Simulated resume only, no turn'})
      assert.equal((await s.operate(args,operator)).requestState,'closed')
      assert.equal(db.prepare('SELECT 1 FROM execution_request_claims').get(),undefined)
      assert.deepEqual(calls.map(x=>x.method),['thread/read','thread/read','thread/resume'])
    }else{
      assert.equal((await s.operate(args,operator)).code,'EXECUTION_TARGET_CHANGED')
      assert.deepEqual(calls.map(x=>x.method),stage==='first-read'?['thread/read']:['thread/read','thread/read'])
      assert.deepEqual(protectedRows(db),afterChange)
    }
    assert.deepEqual(protectedRows(db).task_sources,afterChange.task_sources)
    assert.deepEqual(protectedRows(db).task_sessions,afterChange.task_sessions)
    assert.equal(db.prepare("SELECT 1 FROM leases WHERE lease_state='active'").get(),undefined)
    assert.equal(s.nativeDispatches.size,0)
  })
}

check('a lost source after resume prevents fork before acquiring the child',async fixture=>{
  const {s,sql,db,rows:{AC}}=fixture
  const {key,args}=nativeBinding(fixture)
  const calls=mockNative(s,AC.cwd),request=s.adapter.request
  s.flags.set('routing.fork',true)
  s.adapter.request=async(method,params)=>{
    const reply=await request(method,params)
    if(method==='thread/read')reply.thread.turns=[{id:'previous',status:'completed'}]
    if(method==='thread/resume')sql('DELETE FROM task_sources WHERE source_key=?',key)
    return reply
  }
  await assert.rejects(s.operate({...args,sessionAction:'fork'},operator),{code:'EXECUTION_TARGET_CHANGED'})
  assert.deepEqual(calls.map(x=>x.method),['thread/read','thread/read','thread/resume'])
  assert.deepEqual(db.prepare('SELECT method FROM outbox').all().map(x=>x.method),['thread/resume'])
})

check('after turn claim a lost binding fails dispatch before handoff and closes the request',async fixture=>{
  const {s,sql,db,rows:{AC}}=fixture
  const {key,args}=nativeBinding(fixture)
  const calls=mockNative(s,AC.cwd)
  const claim=s.ledger.claimOutboxById.bind(s.ledger)
  s.ledger.claimOutboxById=(...input)=>{
    const items=claim(...input)
    if(items[0]?.method==='turn/start')sql('DELETE FROM task_sources WHERE source_key=?',key)
    return items
  }
  await assert.rejects(s.operate(args,operator),{code:'EXECUTION_TARGET_CHANGED'})
  const replay=await s.operate(args,operator)
  assert.equal(replay.taskSubmitted,false)
  assert.equal(replay.requestState,'closed')
  assert.deepEqual(calls.map(x=>x.method),['thread/read','thread/read','thread/resume'])
  assert.equal(db.prepare('SELECT 1 FROM task_sources WHERE source_key=?').get(key),undefined)
  assert.equal(db.prepare("SELECT outbox_state FROM outbox WHERE method='turn/start'").get().outbox_state,'failed')
  assert.equal(db.prepare("SELECT 1 FROM leases WHERE lease_state IN ('active','recovery_hold')").get(),undefined)
  assert.equal(db.prepare('SELECT 1 FROM execution_request_claims').get(),undefined)
})

check('a contradictory native binding blocks either explicit identity before preflight',async fixture=>{
  const {s,db,sql,rows:{AC,BC}}=fixture
  const {key,args}=nativeBinding(fixture)
  sql('UPDATE task_sources SET task_id=? WHERE source_key=?',BC.taskId,key)
  const before=protectedRows(db),calls=mockNative(s,AC.cwd)
  for(const action of ['route','execute'])for(const ids of [{sessionId:args.sessionId},{taskId:AC.taskId},{taskId:AC.taskId,sessionId:args.sessionId}]){
    const result=await s.operate({...nativeRequest(AC,JSON.stringify(ids)),action,...ids},operator)
    assert.equal(result.code,'EXECUTION_SCOPE_CONFLICT')
    assert.equal(result.decision.stage,'discovery')
    assert.equal(result.decision.next.at(-1).keepFilters,true)
  }
  assert.deepEqual(calls,[])
  assert.deepEqual(protectedRows(db),before)
})

for(const mode of ['fork','new'])check(`a new binding on the ${mode} thread stops the turn even with an unchanged parent`,async fixture=>{
  const {s,db,sql,rows:{AC,BC}}=fixture
  const {args}=nativeBinding(fixture)
  s.flags.set('routing.fork',true)
  s.flags.set('codex.new_thread.execute',true)
  const calls=mockNative(s,AC.cwd),request=s.adapter.request
  s.adapter.request=async(method,params)=>{
    if(['thread/fork','thread/start'].includes(method)){
      calls.push({method,params})
      return {cwd:AC.cwd,runtimeWorkspaceRoots:[AC.cwd],thread:{id:'child',cwd:AC.cwd}}
    }
    const result=await request(method,params)
    if(method==='thread/read')result.thread.turns=[{id:'previous',status:'completed'}]
    return result
  }
  const claim=s.ledger.claimOutboxById.bind(s.ledger)
  s.ledger.claimOutboxById=(...input)=>{
    const items=claim(...input)
    if(items[0]?.method==='turn/start'){
      const ref=db.prepare("SELECT session_ref_id FROM session_refs WHERE external_id='child'").get().session_ref_id
      sql('INSERT INTO task_sources VALUES(?,?,?,?,?,?,?)','session:'+ref,BC.taskId,ref,null,null,'[]',new Date().toISOString())
    }
    return items
  }
  s.config={...s.config,defaultWorkerPriority:'codex'}
  const execution={...args,sessionAction:mode,newTask:mode==='new',workspacePath:AC.cwd}
  await assert.rejects(s.operate(execution,operator),{code:'EXECUTION_TARGET_CHANGED'})
  assert.equal((await s.operate(execution,operator)).taskSubmitted,false)
  assert.deepEqual(calls.filter(x=>x.method!=='thread/read').map(x=>x.method),mode==='fork'?['thread/resume','thread/fork']:['thread/start'])
  assert.equal(db.prepare("SELECT 1 FROM leases WHERE lease_state IN ('active','recovery_hold')").get(),undefined)
})

check('an explicit historical source retains the original worker when the ledger now uses a different system',async({s,l,link,rows:{AC,AD}})=>{
  link(AC,AC.taskId)
  l.attachTaskSession(AC.taskId,AC.ref,{relation:'fork_source'})
  l.attachTaskSession(AC.taskId,AD.ref,{relation:'executor'})
  const calls=mockNative(s,AC.cwd)
  const args={...nativeRequest(AC,'explicit-history'),action:'route'}
  for(const identity of [{taskId:AC.taskId},{query:'invoice AC'}]){
    assert.equal((await s.operate({...args,...identity},operator)).code,'EXECUTION_SCOPE_CONFLICT')
  }
  assert.deepEqual(calls,[])
  for(const identity of [{sessionTaskId:AC.id},{sessionId:AC.id}]){
    const route=await s.operate({...args,...identity},operator)
    assert.equal(route.decision.action,'continue')
    assert.equal(route.target.sessionId,AC.id)
  }
  assert.deepEqual(calls.map(x=>[x.method,x.params.threadId]),[['thread/read',AC.id],['thread/read',AC.id]])
})

for(const selected of ['task','filtered task','text','original history','original session']){
  check('after a Codex fork route and execute select the same session by '+selected,async fixture=>{
    const {s,db,rows:{AC}}=fixture
    const objective='Fork AC'
    const {taskId,calls}=await completedFork(fixture,objective)
    const identity={task:{taskId,sourceSystem:undefined},'filtered task':{taskId},text:{query:objective},
      'original history':{sessionTaskId:AC.id},'original session':{sessionId:AC.id}}[selected]
    const expected=selected.startsWith('original')?AC.id:'child'
    const args={...nativeRequest(AC,'resume-fork'),objective,...identity}
    const route=await s.operate({...args,action:'route'},operator)
    assert.equal(route.decision.action,'continue')
    assert.equal(route.target.sessionId,expected)
    assert.equal(route.target.taskId,taskId)
    const result=await s.operate(args,operator)
    assert.equal(result.taskSubmitted,true)
    assert.equal(result.threadId,expected)
    assert.equal(result.taskId,taskId)
    assert.deepEqual(calls.map(x=>[x.method,x.params.threadId]),['thread/read','thread/read','thread/read','thread/resume','turn/start'].map(method=>[method,expected]))
    const original=db.prepare("SELECT task_id,session_ref_id FROM task_sources WHERE source_key='history:AC'").get()
    assert.deepEqual([original.task_id,original.session_ref_id],[taskId,AC.ref])
  })
}

function nativeTask({l,f,projects},id,objective,state='open',project='empty'){
  const projectId=projects[project],cwd=f.root+'/'+project
  const {sessionRefId:ref}=l.upsertSession({system:'codex',externalId:id,cwd,sourceKind:'app_server_thread',durability:'durable'})
  const {taskId}=l.createTask({objective,projectId,state,acceptance:['Verify'],sourceKey:'native:'+id})
  l.attachTaskSession(taskId,ref,{relation:'executor'})
  return {taskId,ref,id,cwd,projectId,system:'codex'}
}

const pin=(sql,ref,taskId)=>sql("INSERT INTO task_sources VALUES(?,?,?,NULL,NULL,'[]',?)",'session:'+ref,taskId,ref,'2026-11-15T00:00:00Z')

for(const by of ['taskId','sessionId','sessionId first page']){
  check('completed Task successor remains reachable by '+by+' without reviving its parent',async fixture=>{
    const {s,db,l}=fixture
    const parent=nativeTask(fixture,'followup','invoice followup','completed')
    const calls=mockNative(s,parent.cwd)
    const start=await s.operate({...nativeRequest(parent,'create-successor'),taskId:parent.taskId},operator)
    assert.equal(start.taskSubmitted,true)
    assert.notEqual(start.taskId,parent.taskId)
    assert.equal(l.getTask(start.taskId).parentTaskId,parent.taskId)
    s.projectCodexNotification({method:'turn/completed',params:{threadId:parent.id,turn:{id:'scope-test-turn',status:'completed'}}})
    calls.length=0
    const before=protectedRows(db)
    const args=nativeRequest(parent,'resume-successor')
    for(const action of ['route','execute']){
      const old=await s.operate({...args,action,taskId:parent.taskId,requestId:'superseded'},operator)
      assert.equal(old.code,'EXECUTION_SCOPE_CONFLICT')
      const later=await s.operate({...args,action,sessionId:parent.id,limit:1,offset:1,requestId:'later'},operator)
      assert.equal(later.code,'EXECUTION_DISCOVERY_INCOMPLETE')
    }
    assert.deepEqual(protectedRows(db),before)
    assert.deepEqual(calls,[])
    const ids=by==='taskId'?{taskId:start.taskId}:{sessionId:parent.id,...(by==='sessionId first page'?{limit:1}:{})}
    const route=await s.operate({...args,...ids,action:'route'},operator)
    assert.equal(route.decision.action,'continue')
    assert.equal(route.target.taskId,start.taskId)
    assert.deepEqual(route.coverage.lanes.ledger,{returned:1,hasMore:false,nextOffset:null})
    assert.equal(route.coverage.candidateRangeComplete,true)
    const resumed=await s.operate({...args,...ids},operator)
    assert.equal(resumed.taskSubmitted,true)
    assert.equal(resumed.taskId,start.taskId)
    assert.deepEqual(calls.filter(x=>x.method==='turn/start').map(x=>x.params.threadId),[parent.id])
    assert.equal(l.getTask(parent.taskId).state,'completed')
    assert.ok(l.getTask(parent.taskId).sessions.some(x=>x.externalId===parent.id && x.relation==='executor'))
    assert.equal(db.prepare('SELECT task_id FROM task_sources WHERE source_key=?').get('session:'+parent.ref).task_id,start.taskId)
    assert.equal(protectedRows(db).tasks.length,before.tasks.length)
  })
}

for(const position of ['first','last'])check('ineligible executor sorted '+position+' is absent before paging and ambiguity',async fixture=>{
  const {s,sql,db,rows:{BC}}=fixture
  const objective='invoice audit process'
  const bad=nativeTask(fixture,'wrong',objective),good=nativeTask(fixture,'valid',objective)
  pin(sql,bad.ref,BC.taskId)
  sql('UPDATE tasks SET updated_at=? WHERE task_id=?',position==='first'?'2099-01-01':'2000-01-01',bad.taskId)
  const calls=mockNative(s,good.cwd)
  const args={...nativeRequest(good,'page-valid'),objective,query:objective}
  for(const page of [{limit:1},{limit:2},{},{limit:1,offset:1}]){
    const first=!page.offset
    const input={...args,...page}
    const {candidates,coverage}=await s.readQuery('discover',input)
    assert.deepEqual(candidates.map(x=>x.taskId),first?[good.taskId]:[])
    assert.deepEqual(coverage.lanes.ledger,{returned:first?1:0,hasMore:false,nextOffset:null})
    assert.deepEqual([coverage.truncated,coverage.nextOffset,coverage.candidateRangeComplete],[false,null,first])
    const route=await s.operate({...input,action:'route'},operator)
    if(first)assert.equal(route.target.taskId,good.taskId)
    else assert.equal(route.code,'EXECUTION_TARGET_NOT_FOUND')
  }
  const result=await s.operate({...args,limit:1},operator)
  assert.equal(result.taskSubmitted,true)
  assert.deepEqual(calls.filter(x=>x.method==='turn/start').map(x=>x.params.threadId),[good.id])
  assert.ok(calls.every(x=>x.params.threadId===good.id))
  calls.length=0
  const other=nativeTask(fixture,'second',objective)
  const before=protectedRows(db)
  for(const action of ['route','execute']){
    const both=await s.operate({...args,requestId:'both',action,limit:2},operator)
    assert.equal(both.code,'EXECUTION_TARGET_AMBIGUOUS')
    assert.deepEqual(new Set(both.candidates.map(x=>x.taskId)),new Set([good.taskId,other.taskId]))
    for(const offset of [0,1]){
      const page=await s.operate({...args,requestId:'incomplete-'+offset,action,offset,limit:1},operator)
      assert.equal(page.code,'EXECUTION_DISCOVERY_INCOMPLETE')
      assert.deepEqual(page.coverage.lanes.ledger,{returned:1,hasMore:!offset,nextOffset:offset?null:1})
      assert.deepEqual([page.coverage.truncated,page.coverage.nextOffset,page.coverage.candidateRangeComplete],[!offset,offset?null:1,false])
    }
  }
  assert.deepEqual(calls,[])
  assert.deepEqual(protectedRows(db),before)
})

check('exact-name verification checks the fork source separately from the executor and ignores only ineligible competitors',async fixture=>{
  const {s,sql,db,rows:{AC,BC}}=fixture
  const {taskId,calls}=await completedFork(fixture)
  const name='Cobalt audit'
  sql('UPDATE session_tasks SET title=?,goal=? WHERE session_task_id=?',name,name,AC.id)
  sql(`INSERT INTO session_tasks(session_task_id,session_ref_id,title,goal,summary,state,context_version)
    VALUES('extra',?,'unrelated','unrelated','','open','v')`,AC.ref)
  const competitor=nativeTask(fixture,'competitor',name,'open','A')
  pin(sql,competitor.ref,BC.taskId)
  s.config={...s.config,semanticRoutingEnabled:true}
  s.context.sessionController={}
  s.analysisRuns.run=async({input})=>({sessionId:'fixture-model',value:{candidates:input.candidates.map(item=>({
    candidateId:item.candidateId,compatible:item.candidateId===taskId,confidence:item.candidateId===taskId?0.99:0,reason:'fixture',
  }))}})
  const args={...nativeRequest(AC,'exact-name'),objective:'继续“'+name+'”',query:name,limit:1}
  const route=await s.operate({...args,action:'route'},operator)
  assert.equal(route.decision.exactNameVerified,true)
  assert.equal(route.coverage.truncated,true)
  assert.equal(route.target.historySessionRefId,AC.ref)
  assert.equal(route.target.sessionId,'child')
  assert.equal(route.target.taskId,taskId)
  calls.length=0
  sql('DELETE FROM task_sources WHERE source_key=?','session:'+competitor.ref)
  const before=protectedRows(db)
  const blocked=await s.operate({...args,requestId:'competing-name'},operator)
  assert.equal(blocked.code,'EXECUTION_DISCOVERY_INCOMPLETE')
  assert.deepEqual(protectedRows(db),before)
  assert.deepEqual(calls,[])
  pin(sql,competitor.ref,BC.taskId)
  assert.equal((await s.operate(args,operator)).taskSubmitted,true)
  assert.deepEqual(calls.filter(x=>x.method==='turn/start').map(x=>x.params.threadId),['child'])
})

check('an invalid linked executor cannot return through history matches, recent fallback or the ledger',async fixture=>{
  const {s,link,sql,rows:{AC,BC}}=fixture
  link(AC,AC.taskId)
  pin(sql,AC.ref,BC.taskId)
  const good=nativeTask(fixture,'eligible','invoice AC','open','A')
  const calls=mockNative(s,AC.cwd)
  for (const query of ['invoice AC','unmatched']){
    const args={...nativeRequest(AC,'history-filter'),limit:1,query}
    const result=await s.readQuery('discover',args)
    assert.deepEqual(result.candidates.map(x=>x.taskId),[good.taskId])
    assert.equal(result.coverage.lanes.matches.total,0)
    assert.equal(result.coverage.lanes.fallback.total,0)
    assert.equal(result.coverage.candidateRangeComplete,true)
    assert.equal((await s.operate({...args,action:'route'},operator)).target.taskId,good.taskId)
  }
  assert.ok(calls.every(x=>x.params.threadId===good.id))
})

for(const change of ['child binding','history binding'])check('a change to the '+change+' after fork discovery blocks before resume',async fixture=>{
  const {s,sql,db,rows:{AC,BC}}=fixture
  const {taskId,calls}=await completedFork(fixture)
  const request=s.adapter.request
  const child=db.prepare("SELECT session_ref_id FROM session_refs WHERE external_id='child'").get().session_ref_id
  let afterChange
  s.adapter.request=async(method,params)=>{
    const result=await request(method,params)
    if(method==='thread/read' && !afterChange){
      if(change==='child binding')pin(sql,child,BC.taskId)
      else sql("UPDATE task_sources SET task_id=? WHERE source_key='history:AC'",BC.taskId)
      afterChange=protectedRows(db)
    }
    return result
  }
  const result=await s.operate({...nativeRequest(AC,'fork-race'),taskId},operator)
  assert.equal(result.code,'EXECUTION_TARGET_CHANGED')
  assert.deepEqual(calls.map(x=>[x.method,x.params.threadId]),[['thread/read','child']])
  assert.deepEqual(protectedRows(db),afterChange)
})

for(const owner of ['unassigned','other executor'])check('a contradictory same-project native key cannot use session fallback for '+owner,async fixture=>{
  const {s,l,sql,db,projects}=fixture
  const old=nativeTask(fixture,'lost','invoice lost')
  const other=owner==='unassigned'
    ? l.createTask({objective:'Different work',projectId:projects.empty,acceptance:['Verify']})
    : nativeTask(fixture,'different','Different work')
  pin(sql,old.ref,other.taskId)
  const before=protectedRows(db),calls=mockNative(s,old.cwd)
  for(const action of ['route','execute']){
    const result=await s.operate({...nativeRequest(old,'conflicting-owner'),action,sessionId:old.id},operator)
    assert.equal(result.code,'EXECUTION_SCOPE_CONFLICT')
  }
  assert.deepEqual(calls,[])
  assert.deepEqual(protectedRows(db),before)
})

check('an imported history without its own binding cannot take over a foreign pinned native session',async fixture=>{
  const {s,sql,db,rows:{AC,BC}}=fixture
  pin(sql,AC.ref,BC.taskId)
  const before=protectedRows(db),calls=mockNative(s,AC.cwd)
  for(const action of ['route','execute'])for(const id of ['sessionId','sessionTaskId']){
    const result=await s.operate({...nativeRequest(AC,'unbound-'+id),action,[id]:AC.id},operator)
    assert.equal(result.code,'EXECUTION_SCOPE_CONFLICT')
  }
  assert.deepEqual(calls,[])
  assert.deepEqual(protectedRows(db),before)
})

/** Exercise the public write path and verify the returned identity again after every completed turn. */
function lifecycle({s,l,db,op,rows:{AC},f},calls=mockNative(s,AC.cwd),turn=0){
  const scope={...f.scope,codexMutationAuthority:true}
  let sequence=0
  const request=ids=>({...nativeRequest(AC,'lifecycle-'+ ++sequence),...ids})
  const bindings=()=>Object.fromEntries(db.prepare('SELECT source_key,task_id FROM task_sources ORDER BY source_key').all()
    .map(row=>[row.source_key,row.task_id]))
  async function locate(ids,taskId,thread=AC.id){
    const route=await op('route',request(ids))
    assert.deepEqual([route.code,route.decision.action,route.target?.taskId,route.target?.sessionId],[undefined,'continue',taskId,thread])
    return route
  }
  async function execute(ids,thread=AC.id){
    const args=request(ids)
    const route=await op('route',args)
    assert.equal(route.decision.action,'continue',route.code)
    assert.equal(route.target.sessionId,thread)
    const result=await s.operate(args,scope)
    assert.equal(result.taskSubmitted,true,result.code)
    assert.equal(result.threadId,thread)
    assert.equal(calls.at(-1).method,'turn/start')
    assert.equal(calls.at(-1).params.threadId,thread)
    if(route.target.taskId && route.target.state!=='completed')assert.equal(result.taskId,route.target.taskId)
    const id=++turn===1?'scope-test-turn':'scope-test-turn-'+turn
    s.projectCodexNotification({method:'turn/completed',params:{threadId:thread,turn:{id,status:'completed',
      items:[{id:'proof-'+turn,type:'agentMessage',text:'Invoice AC verified for turn '+turn}]}}})
    await s.results.kick()
    await locate({taskId:result.taskId},result.taskId,thread)
    return {taskId:result.taskId,args}
  }
  async function finish(taskId){
    const {verification,state}=await op('get_task',{taskId})
    assert.equal(verification.executionState,'succeeded')
    assert.ok(verification.criteria.length && verification.evidenceIds.length)
    for(const criterion of verification.criteria)await op('record_acceptance',{executionId:verification.executionId,
      criterionId:criterion.id,acceptanceState:'passed',evidenceIds:verification.evidenceIds,acceptanceSummary:'Verified the invoice report'})
    await op('transition_task',{taskId,expectedState:state,state:'completed'})
    assert.equal(l.getTask(taskId).state,'completed')
  }
  async function reject(ids,code='EXECUTION_SCOPE_CONFLICT'){
    const args=request(ids)
    const before=protectedRows(db),start=calls.length
    for(const action of ['route','execute']){
      const result=await s.operate({...args,action},scope)
      assert.equal(result.code,code)
      assert.ok(!result.taskSubmitted)
      assert.deepEqual(protectedRows(db),before)
      assert.deepEqual(calls.slice(start),[])
    }
  }
  return {execute,finish,reject,locate,bindings,calls,scope}
}

check('two generations of accepted historical work transfer ownership without reviving either parent',async fixture=>{
  const {s,l,db,rows:{AC}}=fixture
  l.attachTaskSession(AC.taskId,AC.ref,{relation:'interaction'})
  const {execute,finish,locate,reject,bindings,calls,scope}=lifecycle(fixture)
  const {taskId:parent}=await execute({sessionTaskId:AC.id})
  assert.deepEqual(bindings(),{'history:AC':parent})
  await finish(parent)
  const original=protectedRows(db)
  const {taskId:child,args}=await execute({taskId:parent})
  assert.equal(l.getTask(child).parentTaskId,parent)
  assert.deepEqual(bindings(),{'history:AC':child})
  const before=protectedRows(db),start=calls.length
  const replay=await s.operate(args,scope)
  assert.deepEqual([replay.repeated,replay.taskId],[true,child])
  assert.deepEqual(protectedRows(db),before)
  assert.equal(calls.length,start)
  await reject({taskId:parent})
  await reject({taskId:parent,sessionId:AC.id,projectId:undefined,sourceSystem:undefined})
  await reject({sessionId:AC.id,offset:1,limit:1},'EXECUTION_DISCOVERY_INCOMPLETE')
  for(const ids of [{sessionId:AC.id,limit:1},{sessionTaskId:AC.id},{query:'invoice AC',limit:1},
    {sessionId:AC.id,sourceSystem:undefined,projectId:undefined},{taskId:child}]){
    const route=await locate(ids,child)
    assert.equal(route.coverage.candidateRangeComplete,true)
    assert.equal((await execute(ids)).taskId,child)
  }
  await finish(child)
  const {taskId:next}=await execute({sessionTaskId:AC.id})
  assert.equal(l.getTask(next).parentTaskId,child)
  assert.deepEqual(bindings(),{'history:AC':next})
  for(const taskId of [parent,child]){
    await reject({taskId})
    assert.equal(l.getTask(taskId).state,'completed')
    assert.ok(l.getTask(taskId).sessions.some(row=>row.externalId===AC.id && row.relation==='executor'))
  }
  assert.deepEqual(protectedRows(db).executions.filter(row=>row.task_id===parent),original.executions.filter(row=>row.task_id===parent))
  await locate({sessionId:AC.id,limit:1},next)
  await locate({sessionTaskId:AC.id,projectId:undefined,sourceSystem:undefined},next)
  assert.equal((await execute({query:'invoice AC'})).taskId,next)
})

check('a native pin rejects an uncorroborated history before preflight even with an identical title',async fixture=>{
  const {rows:{AC}}=fixture
  const {execute,reject,bindings}=lifecycle(fixture)
  const {taskId}=await execute({taskId:AC.taskId})
  assert.deepEqual(bindings(),{['session:'+AC.ref]:taskId})
  await reject({sessionTaskId:AC.id})
  await reject({sessionTaskId:AC.id,projectId:undefined,sourceSystem:undefined})
  assert.equal((await execute({sessionId:AC.id})).taskId,taskId)
  assert.deepEqual(bindings(),{['session:'+AC.ref]:taskId})
})

check('owned message evidence reuses a pinned Task and both keys transfer on acceptance',async fixture=>{
  const {l,rows:{AC}}=fixture
  const {execute,finish,bindings,reject,locate}=lifecycle(fixture)
  const {taskId}=await execute({taskId:AC.taskId})
  AC.publish(3,'Recorded invoice work',AC.id,taskId)
  await locate({query:'invoice AC',limit:1},taskId)
  assert.equal((await execute({sessionTaskId:AC.id})).taskId,taskId)
  const both=id=>({'history:AC':id,['session:'+AC.ref]:id})
  assert.deepEqual(bindings(),both(taskId))
  await finish(taskId)
  const {taskId:child}=await execute({sessionId:AC.id})
  assert.equal(l.getTask(child).parentTaskId,taskId)
  assert.deepEqual(bindings(),both(child))
  await reject({taskId})
  for(const ids of [{taskId:child},{sessionTaskId:AC.id},{sessionId:AC.id,limit:1}]){
    assert.equal((await execute(ids)).taskId,child)
  }
})

check('two independent historical jobs remain selectable after either job hands off',async fixture=>{
  const {l,sql,rows:{AC}}=fixture
  l.attachTaskSession(AC.taskId,AC.ref,{relation:'interaction'})
  sql(`INSERT INTO session_tasks(session_task_id,session_ref_id,title,goal,summary,state,context_version)
    VALUES('extra',?,'Separate report','Separate report','','open','v')`,AC.ref)
  const {execute,finish,bindings,reject,locate}=lifecycle(fixture)
  const {taskId:first}=await execute({sessionTaskId:AC.id})
  const {taskId:other}=await execute({sessionTaskId:'extra',objective:'Separate report'})
  assert.notEqual(first,other)
  await reject({sessionId:AC.id},'EXECUTION_TARGET_AMBIGUOUS')
  await finish(first)
  const {taskId:child}=await execute({taskId:first})
  await reject({taskId:first})
  await reject({sessionId:AC.id},'EXECUTION_TARGET_AMBIGUOUS')
  for(const offset of [0,1])await reject({sessionId:AC.id,limit:1,offset},'EXECUTION_DISCOVERY_INCOMPLETE')
  await locate({sessionTaskId:AC.id},child)
  await locate({sessionTaskId:'extra'},other)
  assert.equal((await execute({taskId:other})).taskId,other)
  assert.equal((await execute({taskId:child})).taskId,child)
  assert.deepEqual(bindings(),{'history:AC':child,'history:extra':other})
})

check('a fork successor keeps the history source while task and text follow the child executor',async fixture=>{
  const {rows:{AC},db}=fixture
  const {taskId,calls}=await completedFork(fixture)
  const {execute,finish,reject,locate}=lifecycle(fixture,calls,1)
  await execute({taskId},'child')
  await finish(taskId)
  const {taskId:next}=await execute({taskId},'child')
  await reject({taskId})
  await locate({sessionId:AC.id},next)
  await locate({sessionTaskId:AC.id},next)
  await locate({query:'invoice AC',limit:1},next,'child')
  const history=db.prepare("SELECT task_id,session_ref_id FROM task_sources WHERE source_key='history:AC'").get()
  assert.deepEqual([history.task_id,history.session_ref_id],[next,AC.ref])
})

check('a superseded name does not compete with its current owner in full-range verification',async fixture=>{
  const {l,s,sql,rows:{AC}}=fixture
  l.attachTaskSession(AC.taskId,AC.ref,{relation:'interaction'})
  const {execute,finish,locate}=lifecycle(fixture)
  const objective='Saffron handoff'
  sql('UPDATE session_tasks SET title=?,goal=? WHERE session_task_id=?',objective,objective,AC.id)
  const {taskId}=await execute({sessionTaskId:AC.id,objective})
  await finish(taskId)
  const {taskId:child}=await execute({taskId,objective})
  sql(`INSERT INTO session_tasks(session_task_id,session_ref_id,title,goal,summary,state,context_version)
    VALUES('extra',?,'Separate work','Separate work','','open','v')`,AC.ref)
  s.config={...s.config,semanticRoutingEnabled:true}
  s.context.sessionController={}
  s.analysisRuns.run=async({input})=>({sessionId:'fixture-model',value:{candidates:input.candidates.map(item=>({
    candidateId:item.candidateId,compatible:item.candidateId===child,confidence:item.candidateId===child?0.99:0,reason:'fixture',
  }))}})
  const ids={query:objective,objective:'继续“'+objective+'”',limit:1}
  const route=await locate(ids,child)
  assert.equal(route.coverage.truncated,true)
  assert.equal(route.decision.exactNameVerified,true)
  assert.equal((await execute(ids)).taskId,child)
})

check('conflicting task evidence cannot authorize a second history binding on a pinned session',async fixture=>{
  const {l,rows:{AC}}=fixture
  const {execute,reject,bindings}=lifecycle(fixture)
  await execute({taskId:AC.taskId})
  const other=l.createTask({objective:'other',projectId:AC.projectId,acceptance:['Verify']})
  AC.publish(3,'Evidence from one task',AC.id,AC.taskId)
  AC.publish(4,'Evidence from another task',AC.id,other.taskId)
  await reject({sessionTaskId:AC.id})
  assert.deepEqual(bindings(),{['session:'+AC.ref]:AC.taskId})
})

check('a pin added to the original fork source during child preflight blocks before resume',async fixture=>{
  const {s,sql,db,rows:{AC,BC}}=fixture
  const {taskId,calls}=await completedFork(fixture)
  const request=s.adapter.request
  let changed
  s.adapter.request=async(method,params)=>{
    const reply=await request(method,params)
    if(method==='thread/read' && !changed){
      pin(sql,AC.ref,BC.taskId)
      changed=protectedRows(db)
    }
    return reply
  }
  const result=await s.operate({...nativeRequest(AC,'original-race'),taskId},operator)
  assert.equal(result.code,'EXECUTION_TARGET_CHANGED')
  assert.deepEqual(calls.map(x=>[x.method,x.params.threadId]),[['thread/read','child']])
  assert.deepEqual(protectedRows(db),changed)
  const {reject}=lifecycle(fixture,calls)
  await reject({taskId})
  await reject({sessionTaskId:AC.id})
})

check('an incompatible pin inside successor admission rolls back the task and both keys',async fixture=>{
  const {l,s,db,rows:{AC}}=fixture
  l.attachTaskSession(AC.taskId,AC.ref,{relation:'interaction'})
  const {execute,finish,calls,bindings}=lifecycle(fixture)
  const {taskId}=await execute({sessionTaskId:AC.id})
  await finish(taskId)
  const before=protectedRows(db)
  db.exec(`CREATE TEMP TRIGGER conflicting_pin AFTER UPDATE OF task_id ON task_sources
    WHEN NEW.source_key='history:AC' AND NEW.task_id<>OLD.task_id BEGIN
    INSERT INTO task_sources VALUES('session:'||OLD.session_ref_id,OLD.task_id,OLD.session_ref_id,NULL,NULL,'[]',OLD.updated_at);
    END`)
  calls.length=0
  await assert.rejects(s.operate({...nativeRequest(AC,'atomic-handoff'),taskId},operator),{code:'EXECUTION_SCOPE_CONFLICT'})
  assert.deepEqual(protectedRows(db),before)
  assert.deepEqual(bindings(),{'history:AC':taskId})
  assert.deepEqual(calls.map(x=>x.method),['thread/read','thread/read'])
  db.exec('DROP TRIGGER conflicting_pin')
  assert.notEqual((await execute({taskId})).taskId,taskId)
})

check('a shared history message cannot bind two independent jobs to one native Task',async fixture=>{
  const {sql,rows:{AC}}=fixture
  const {execute,reject,bindings}=lifecycle(fixture)
  await execute({taskId:AC.taskId})
  sql(`INSERT INTO session_tasks(session_task_id,session_ref_id,title,goal,summary,state,context_version)
    VALUES('extra',?,'Other job','Other job','','open','v')`,AC.ref)
  const evidenceId=AC.publish(3,'Shared context',AC.id,AC.taskId)
  sql("INSERT INTO session_task_messages SELECT 'extra',message_id FROM history_messages WHERE evidence_id=?",evidenceId)
  for(const sessionTaskId of [AC.id,'extra'])await reject({sessionTaskId})
  assert.deepEqual(bindings(),{['session:'+AC.ref]:AC.taskId})
})

check('execution admission distinguishes a handoff from a subtask even if session roles later change',async fixture=>{
  const {l,rows:{AC}}=fixture
  l.attachTaskSession(AC.taskId,AC.ref,{relation:'interaction'})
  const {execute,finish,reject,locate}=lifecycle(fixture)
  const {taskId}=await execute({sessionTaskId:AC.id})
  await finish(taskId)
  const subtask=l.createTask({objective:'Separate work',parentTaskId:taskId,projectId:AC.projectId,acceptance:['Verify']})
  l.attachTaskSession(subtask.taskId,AC.ref,{relation:'interaction'})
  const {taskId:child}=await execute({taskId})
  l.attachTaskSession(child,AC.ref,{relation:'interaction'})
  await reject({taskId})
  await locate({taskId:child},child)
  await locate({sessionId:AC.id,limit:1},child)
})
