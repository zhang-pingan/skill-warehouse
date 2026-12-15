/** Scope conflicts never acquire a native session or write a replacement binding. */
import test from 'node:test'
import assert from 'node:assert/strict'
import {runScope} from './query-scope-fixture.js'
const check=(name,fn)=>test(name,()=>runScope(fn))
const protectedRows=db=>Object.fromEntries(['tasks','task_sources','task_sessions','executions','execution_sessions','outbox']
 .map(table=>[table,db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
function mockNative(s,cwd){
 const calls=[]
 s.flags.set('routing.resume',true)
 s.adapter.request=async(method,params)=>{
  calls.push({method,params})
  if(method==='thread/read')return {thread:{id:params.threadId,cwd,turns:[],status:{type:'idle'}}}
  if(method==='thread/resume')return {cwd,runtimeWorkspaceRoots:[cwd],thread:{id:params.threadId,cwd,turns:[],status:{type:'idle'}}}
  if(method==='turn/start')return {thread:{id:params.threadId},turn:{id:'scope-test-turn',status:'inProgress'}}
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
 assert.ok(supplied.every(x=>x.taskId!==AC.taskId));assert.equal(model.association.status,'complete')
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

check('forking an imported target keeps the original history owner when its directory moves',async({s,l,db,sql,rows:{AC,BC}})=>{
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
  const fork=await s.operate({...nativeRequest(AC,'fork'),sessionTaskId:AC.id,sessionAction:'fork'},operator)
  assert.equal(fork.taskSubmitted,true)
  assert.deepEqual(calls.map(x=>x.method),['thread/read','thread/read','thread/resume','thread/fork','turn/start'])
  assert.equal(calls.at(-1).params.threadId,'child')
  assert.equal(l.getTask(fork.taskId).projectId,AC.projectId)
  assert.deepEqual(Object.fromEntries(l.getTask(fork.taskId).sessions.map(x=>[x.externalId,x.relation])),{AC:'fork_source',child:'executor'})
  assert.equal(db.prepare("SELECT task_id FROM task_sources WHERE source_key='history:AC'").get().task_id,fork.taskId)
  s.projectCodexNotification({method:'turn/completed',params:{threadId:'child',turn:{id:'scope-test-turn',status:'completed'}}})
  l.upsertSession({system:'codex',externalId:AC.id,cwd:BC.cwd})
  calls.length=0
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
