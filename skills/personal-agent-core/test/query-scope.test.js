import test from 'node:test'
import assert from 'node:assert/strict'
import {runScope as run} from './query-scope-fixture.js'
const check=(name,fn)=>test(name,()=>run(fn))

for(const name of ['history','search','discover','no-terms','no-history']){
  check('scope coverage '+name,async({rows:{BC},sql,filters,history,search,discover})=>{
    sql("UPDATE history_sessions SET revision=revision+1,last_error='BC error' WHERE session_ref_id=?",BC.ref)
    const result=await ({history,search,discover,'no-terms':search,'no-history':search})[name](name==='no-terms'?'!!!':'invoice',{...filters,...(name==='no-history'?{includeHistory:false}:{})})
    const {sessions,sessionsPending,errors,messages}=result.coverage
    assert.deepEqual([sessions,sessionsPending,errors,Object.fromEntries(messages.map(x=>[x.ownership,x.count]))],[1,0,[],{assigned:1,'no-task':1}])
  })
}
check('route ignores only unrelated backlog',async({rows:{AD,BC},op,sql,filters})=>{
 const route=()=>op('route',{...filters,query:'parakeet',objective:'parakeet'})
 const base=await route()
 assert.equal(base.decision.action,'new-session')
 const error=row=>sql("UPDATE history_sessions SET revision=revision+1,last_error='error' WHERE session_ref_id=?",row.ref)
 error(BC)
 const cross=await route()
 error(AD)
 assert.equal((await route()).code,'EXECUTION_DISCOVERY_INCOMPLETE')
 assert.equal(cross.decision.action,base.decision.action)
})
check('DSH alias eligibility',async({rows:{AD,AC},search,filters})=>{
 AD.entity('Atlas');AC.entity('Atlas',['Nebula'])
 assert.equal((await search('Nebula',{...filters,sourceSystem:'codex'})).entities.length,1)
 assert.equal((await search('Nebula',filters)).entities.length,0)
})
check('same source must supply valid entity support',async({rows:{BD,AC},sql,search})=>{
 BD.entity('Crimson');AC.entity('Crimson')
 sql("UPDATE evidence SET redaction_state='redacted' WHERE evidence_id=?",BD.evidenceId)
 assert.equal((await search('Crimson',{sourceSystem:'dsh'})).entities.length,0)
})
for(const q of ['Common','invoice'])check('only scoped memory citations '+q,async({rows:{AD,AC},filters,search,quote,record})=>{
 const {id}=record('Common rule.',[quote(AD),quote(AC)])
 AD.link(id);AC.link(id)
 const v=(await search(q,filters)).memories.find(r=>r.id===id)
 assert.ok(v)
 if(q==='invoice')assert.equal(v.association.sessionTaskId,'AD')
 assert.deepEqual([v.sources.map(r=>r.evidenceId),v.sessionTasks.map(t=>t.id),v.relations.map(e=>e.evidence_id).filter(Boolean)],[[AD.evidenceId],['AD'],[AD.evidenceId]])
})
check('preserve source on raw reads',async({history,filters})=>{
 const [v]=(await history('invoice',filters)).supplementary
 for(const r of [v.next,v.contextRead])assert.deepEqual([r.projectId,r.sourceSystem],[filters.projectId,'dsh'])
})
check('scoped details reject mismatched source',async({rows:{AC},get,filters})=>{
 const request={...filters,evidenceId:AC.evidenceId}
 assert.equal((await get({...request,sourceSystem:'codex'})).id,AC.evidenceId)
 await assert.rejects(get(request),e=>e.statusCode===404)
})
check('reject conflicting evidence before preview and pagination',async({rows:{AD,BD},history,get,filters})=>{
 AD.publish(3,'zephyr outside','AD',BD.taskId)
 AD.publish(4,'zephyr raw outside',null,BD.taskId)
 AD.publish(5,'zephyr local','AD')
 const r=await history('zephyr',filters)
 const page=await get({...filters,sessionTaskId:'AD',limit:2})
 assert.deepEqual([r.records[0].matchCount,r.supplementaryTotal,page.messages.length,page.hasMore],[1,0,2,false])
})
check('scoped raw message honors redaction',async({rows:{AD},sql,get,filters})=>{
 sql("UPDATE evidence SET redaction_state='redacted' WHERE evidence_id=?",AD.raw)
 await assert.rejects(get({...filters,historyMessageId:'AD-2'}),e=>e.statusCode===404)
})
check('project change must not import a foreign ledger identity into execution',async({rows:{AC,BC},projects,l,link,discover,op,s})=>{
 link(AC,AC.taskId)
 const a={projectId:projects.A,sourceSystem:'codex'}
 assert.equal((await discover('invoice AC',a)).candidates.find(c=>c.sessionTaskId==='AC').taskId,AC.taskId)
 l.upsertSession({system:'codex',externalId:'AC',cwd:BC.cwd,sourceKind:'app_server_thread',durability:'durable'})
 const b={...a,projectId:projects.B}
 const d=await discover('invoice AC',b)
 const target={taskId:AC.taskId,sessionTaskId:'AC',sessionRefId:AC.ref,contextVersion:'vAC'}
 const verified=await s.readQuery('verify-exact-continuation',{...b,name:'invoice AC',target})
 const route=await op('route',{...b,objective:'invoice AC',intent:'continue',taskId:AC.taskId,sessionTaskId:'AC',worker:'internal'})
 assert.deepEqual([d.candidates.some(c=>c.taskId===AC.taskId),verified,!!route.blocked],[false,false,true])
})
check('control: eligible relation support and mixed project memory',async({rows:{AD,AC,BD},quote,record,filters,search})=>{
 const atlas=AD.entity('Atlas'),tool=AD.entity('SQLite')
 AC.entity('Atlas');AC.entity('SQLite')
 record('Atlas uses SQLite.',[quote(AD,'Atlas uses SQLite.'),quote(AC,'Atlas uses SQLite.')],{entityId:atlas,predicate:'uses',object:{entityId:tool}})
 const {id}=record('Common rule.',[quote(AD),quote(BD)])
 assert.deepEqual((await search('uses',filters)).relations.find(v=>v.relation==='uses').sources.map(r=>r.evidenceId),[AD.evidenceId])
 assert(!(await search('Common',filters)).memories.some(v=>v.id===id))
})

for (const cold of [false,true]) check(`four scope combinations and stable pages, cold=${cold}`,async({s,db,sql,projects,rows,search,history,discover})=>{
 if(cold){
  const {gzipSync}=await import('node:zlib')
  for(const row of db.prepare('SELECT content_hash,content FROM source_blobs').all())sql('UPDATE source_blobs SET content=NULL,compressed=? WHERE content_hash=?',gzipSync(row.content),row.content_hash)
 }
 for(const [filters,ids] of [[{},['AD','AC','BD','BC']],[{projectId:projects.A},['AD','AC']],[{sourceSystem:'dsh'},['AD','BD']],[{projectId:projects.A,sourceSystem:'dsh'},['AD']],[{projectId:projects.empty},[]]]){
  const wanted=new Set(ids)
  const h=await history('invoice',filters),m=await search('invoice',filters),d=await discover('invoice',filters)
  assert.deepEqual(new Set(h.records.map(x=>x.id)),wanted)
  assert.deepEqual(new Set(m.sessionTasks.map(x=>x.id)),wanted)
  assert.deepEqual(new Set(m.tasks.map(x=>x.id)),new Set(ids.map(id=>rows[id].taskId)))
  assert.equal(d.coverage.sessions,ids.length)
  assert.equal(h.coverage.sessions,ids.length)
  assert.deepEqual(new Set(d.candidates.map(x=>x.sessionTaskId).filter(Boolean)),wanted)
  const seen=[],raw=[]
  for(let offset=0;offset<ids.length+1;offset++){
   const page=await history('invoice',{...filters,limit:1,offset})
   seen.push(...page.records.map(x=>x.id));raw.push(...page.supplementary.map(x=>x.id))
   assert.equal(page.total,ids.length);assert.equal(page.supplementaryTotal,ids.length)
   assert.equal(page.hasMore,offset+1<ids.length)
  }
  assert.deepEqual(new Set(seen),wanted);assert.equal(seen.length,wanted.size);assert.equal(new Set(raw).size,ids.length)
  const listed=await s.manageMemory({action:'list',type:'session-task',...filters})
  assert.equal(listed.coverage.sessions,ids.length)
 }
 for(const projectId of ['', 'missing'])await assert.rejects(history('invoice',{projectId}),{code:'MEMORY_PROJECT_NOT_FOUND',statusCode:404})
})

check('scope conditions and valid support must belong to the same evidence',async({rows:{AD,BC},record,quote,search,filters,get})=>{
 const entity=AD.entity('Atlas');BC.entity('Atlas')
 const memory=record('Common rule.',[quote(AD),quote(BC)],{entityId:entity})
 const mismatched={...filters,sourceSystem:'codex'}
 const result=await search('Atlas',mismatched)
 assert.equal(result.entities.length,0);assert.equal(result.memories.length,0)
 for(const target of [{entityId:entity},{memoryId:memory.id}])await assert.rejects(get({...mismatched,...target}),{statusCode:404})
 assert.equal((await get({...filters,entityId:entity})).id,entity)
})

check('manager excludes foreign aliases before matching and paging and trims sources',async({rows:{AD,AC},s,filters,record,quote})=>{
 const entity=AD.entity('Atlas');AC.entity('Atlas',['Nebula'])
 const memory=record('Common rule.',[quote(AD),quote(AC)])
 const list=args=>s.manageMemory({action:'list',...filters,...args})
 assert.equal((await list({type:'entity',query:'Nebula',limit:1})).records.length,0)
 const view=(await list({type:'entity',query:'Atlas'})).records[0]
 assert.equal(view.id,entity);assert.deepEqual(view.aliases,[]);assert.deepEqual(view.attributes,{})
 const recordView=(await list({type:'memory',query:'Common'})).records.find(x=>x.id===memory.id)
 assert.deepEqual(recordView.sources.map(x=>x.evidenceId),[AD.evidenceId])
 assert.equal((await list({type:'entity',query:'Nebula',sourceSystem:'codex'})).records.length,1)
})

for(const cold of [false,true])check(`every detail selector and neighboring page retains source, cold=${cold}`,async({db,sql,rows:{AD,AC},filters,record,quote,get})=>{
 const entity=AC.entity('Atlas')
 const memory=record('Common rule.',[quote(AC)],{entityId:entity})
 if(cold){
  const {gzipSync}=await import('node:zlib')
  for(const row of db.prepare('SELECT content_hash,content FROM source_blobs').all())sql('UPDATE source_blobs SET content=NULL,compressed=? WHERE content_hash=?',gzipSync(row.content),row.content_hash)
 }
 const targets=[{memoryId:memory.id},{entityId:entity},{taskId:AC.taskId},{sessionTaskId:'AC'},
  {sessionTaskId:'AC',evidenceId:AC.evidenceId},{historyMessageId:'AC-2'},{evidenceId:AC.evidenceId}]
 for(const target of targets){
  for(const range of [{sourceSystem:'dsh'},filters])await assert.rejects(get({...range,...target}),{statusCode:404})
  assert.ok(await get({...filters,sourceSystem:'codex',...target}))
  assert.ok(await get(target))
 }
 const foreign=AD.publish(3,'foreign source', 'AD',null,'codex')
 const local=AD.publish(4,'local neighbor','AD')
 sql("UPDATE evidence SET redaction_state='redacted' WHERE evidence_id=?",AD.raw)
 const first=await get({...filters,evidenceId:AD.evidenceId,contextLimit:1})
 assert.deepEqual(first.surrounding.map(x=>x.evidenceId),[local]);assert.equal(first.contextPage.hasMore,false)
 const unscoped=await get({evidenceId:AD.evidenceId,contextLimit:10})
 assert.ok(unscoped.surrounding.some(x=>x.evidenceId===foreign))
 assert.ok(!unscoped.surrounding.some(x=>x.evidenceId===AD.raw))
})

check('staged messages without evidence remain readable in their registered scope',async({rows:{AD},l,sql,filters,get,history})=>{
 const source={sourceSystem:'dsh',sessionRefId:AD.ref,sourceKind:'message',sourceUri:'staged://test',sourceLocator:'seq:9',sourceIdentity:'staging',text:'staged parakeet',authorRole:'user'}
 const {messageId}=l.history.stage(source)
 const result=await history('parakeet',filters)
 assert.equal(result.supplementary[0].id,messageId)
 assert.equal((await get({...filters,historyMessageId:messageId})).content,source.text)
 await assert.rejects(get({...filters,sourceSystem:'codex',historyMessageId:messageId}),{statusCode:404})
})

check('shared relations choose identical valid support for search, manager and details',async({s,m,rows:{AD,AC,BD},sql,filters,record,quote,search,get})=>{
 const atlas=AD.entity('Atlas'),tool=AD.entity('SQLite')
 for(const row of [AC,BD]){row.entity('Atlas');row.entity('SQLite')}
 const make=row=>record('Atlas uses SQLite.',[quote(row,'Atlas uses SQLite.')],{entityId:atlas,predicate:'uses',object:{entityId:tool},scope:{projectId:row.projectId,sourceSystem:row.system}})
 const dsh=make(AD),codex=make(AC),other=make(BD)
 const result=(await search('uses',filters)).relations.find(x=>x.relation==='uses')
 assert.equal(result.evidenceId,AD.evidenceId)
 assert.equal((await get({...filters,edgeId:result.id})).evidenceId,result.evidenceId)
 assert.equal((await s.manageMemory({action:'list',type:'relation',...filters})).records.find(x=>x.id===result.id).evidenceId,result.evidenceId)
 m.retract(dsh.id)
 assert.ok(!(await search('uses',filters)).relations.some(x=>x.id===result.id))
 await assert.rejects(get({...filters,edgeId:result.id}),{statusCode:404})
 assert.equal((await get({...filters,sourceSystem:'codex',edgeId:result.id})).evidenceId,AC.evidenceId)
 sql("UPDATE evidence SET redaction_state='redacted' WHERE evidence_id=?",AC.evidenceId)
 await assert.rejects(get({sourceSystem:'codex',edgeId:result.id}),{statusCode:404})
 assert.equal((await get({projectId:BD.projectId,edgeId:result.id})).evidenceId,BD.evidenceId)
})

check('ledger source is the latest executor and never an interaction or fork source',async({l,s,rows:{AD,AC,BD},filters,search,get})=>{
 l.attachTaskSession(AC.taskId,AD.ref,{relation:'interaction'})
 l.attachTaskSession(AC.taskId,BD.ref,{relation:'fork_source'})
 assert.ok(!(await search('invoice',filters)).tasks.some(x=>x.id===AC.taskId))
 assert.ok((await search('invoice',{...filters,sourceSystem:'codex'})).tasks.some(x=>x.id===AC.taskId))
 const waiting=l.createTask({objective:'invoice waiting',projectId:AD.projectId})
 l.attachTaskSession(waiting.taskId,AD.ref,{relation:'interaction'})
 assert.ok(!(await search('invoice',filters)).tasks.some(x=>x.id===waiting.taskId))
 assert.ok((await search('invoice',{})).tasks.some(x=>x.id===waiting.taskId))
 l.planExecution({taskId:waiting.taskId,executorKind:'internal',method:'internal/execute',params:{},workerPolicy:{worker:'internal'},dispatch:false,idempotencyKey:'scope-internal'})
 assert.ok((await search('invoice',filters)).tasks.some(x=>x.id===waiting.taskId))
 assert.ok(!(await search('invoice',filters)).tasks.some(x=>x.id===AC.taskId))
 const detail=await get({...filters,taskId:waiting.taskId})
 assert.ok(detail.sessions.every(x=>x.system==='dsh'));assert.ok(detail.executions.every(x=>x.executor_kind==='internal'))
 assert.equal((await s.manageMemory({action:'list',type:'task',...filters})).records.some(x=>x.id===waiting.taskId),true)
})

check('memory pages and nested references exclude foreign owners before returning a page',async({rows:{AD,AC,BD},record,quote,m,filters,search,get})=>{
 const outside=AC.entity('Nebula'),object=BD.entity('SQLite')
 const previous=record('Prior rule.',[quote(AC)])
 const first=record('Common rule. first',[quote(AD),quote(AC)],{entityId:outside,object:{entityId:object},supersedesId:previous.id})
 const second=record('Common rule. second',[quote(AD)])
 AD.link(first.id);AC.link(first.id);BD.link(first.id)
 m.addEdge({fromKind:'memory',fromId:first.id,relation:'outside',toKind:'entity',toId:outside,evidenceId:AC.evidenceId})
 const wanted=new Set([first.id,second.id]),seen=[]
 for(let memoryOffset=0;memoryOffset<3;memoryOffset++){
  const result=await search('Common',{...filters,limit:1,memoryOffset,includeHistory:false})
  seen.push(...result.memories.map(x=>x.id))
  assert.equal(result.memoryPage.hasMore,memoryOffset===0)
  if(memoryOffset<2)assert.equal(result.memories.length,1)
 }
 assert.deepEqual(new Set(seen),wanted);assert.equal(seen.length,2)
 const value=await get({...filters,memoryId:first.id})
 assert.equal(value.entity,null);assert.equal(value.entityId,null);assert.equal(value.object,null);assert.equal(value.supersedesId,null)
 assert.deepEqual(value.sessionTasks.map(x=>x.id),['AD']);assert.ok(value.relations.every(x=>x.evidence_id===AD.evidenceId))
})

check('invalid quotations cannot borrow eligibility from another source',async({rows:{AD,AC},filters,sql,search,s})=>{
 const id=AD.entity('Atlas');AC.entity('Atlas')
 sql('UPDATE memory_entity_sources SET quote=? WHERE entity_id=? AND evidence_id=?','absent quote',id,AD.evidenceId)
 assert.equal((await search('Atlas',filters)).entities.length,0)
 assert.equal((await s.manageMemory({action:'list',type:'entity',sourceSystem:'dsh'})).records.length,0)
 assert.equal((await search('Atlas',{sourceSystem:'codex'})).entities.length,1)
})

check('errors are limited after scoping and health coverage stays global',async({s,l,rows:{AD,BC},filters,sql,history})=>{
 for(let i=0;i<12;i++){
  const {sessionRefId}=l.upsertSession({system:'codex',externalId:'error-'+i,cwd:BC.cwd})
  sql('INSERT INTO history_sessions(session_ref_id,revision,published_revision,scan_complete,last_error,updated_at) VALUES(?,1,0,1,?,?)',sessionRefId,'outside error','2020-01-01T00:00:00.000Z')
 }
 sql("UPDATE history_sessions SET last_error='inside error',revision=revision+1,updated_at='2099-01-01T00:00:00.000Z' WHERE session_ref_id=?",AD.ref)
 const scoped=(await history('invoice',filters)).coverage
 assert.deepEqual(scoped.errors.map(x=>x.last_error),['inside error']);assert.equal(scoped.sessionsPending,1)
 const global=l.history.coverage()
 assert.equal(global.sessions,16);assert.equal(global.sessionsPending,13);assert.equal(global.errors.length,10)
})

check('expired relationship assertions remain unavailable in subsequent scoped details',async({s,m,rows:{AD},filters,record,quote,sql,search,get})=>{
 const atlas=AD.entity('Atlas'),tool=AD.entity('SQLite')
 const memory=record('Atlas uses SQLite.',[quote(AD,'Atlas uses SQLite.')],{entityId:atlas,predicate:'uses',object:{entityId:tool}})
 const [relation]=(await search('uses',filters)).relations
 assert.ok(relation)
 sql("UPDATE memory_records SET valid_to='2020-01-01T00:00:00.000Z' WHERE memory_id=?",memory.id)
 assert.equal((await search('uses',filters)).relations.length,0)
 await assert.rejects(get({...filters,edgeId:relation.id}),{statusCode:404})
 assert.ok(!(await s.manageMemory({action:'list',type:'relation',...filters})).records.some(x=>x.id===relation.id))
})

check('route source and task reading hints retain every requested scope field',async({op,filters})=>{
 for(const scope of [{sourceSystem:'dsh'},{projectId:filters.projectId},filters]){
  const result=await op('route',{...scope,query:'invoice',objective:'parakeet',intent:'continue',worker:'internal'})
  const hints=result.decision.next.filter(x=>x.kind==='read-source'||x.kind==='read-task')
  assert.ok(hints.length)
  for(const hint of hints)for(const [key,value] of Object.entries(scope))assert.equal(hint.request[key],value)
 }
})

for(const reverse of [false,true])check('Task filtering requires the edge evidence before limiting results, reverse='+reverse,async({s,l,m,get,search,filters,rows:{AD,AC},sql})=>{
  const entityId=AD.entity('Atlas'),scope={...filters,entityId,limit:1}
  const attach=(taskId,evidenceId,relation)=>m.addEdge({...reverse
    ? {fromKind:'entity',fromId:entityId,toKind:'task',toId:taskId}
    : {fromKind:'task',fromId:taskId,toKind:'entity',toId:entityId},relation,evidenceId})
  const foreign=attach(AD.taskId,AC.evidenceId,'involves')
  const list=type=>s.manageMemory({action:'list',type,...scope})
  await assert.rejects(get({...filters,edgeId:foreign}),{statusCode:404})
  assert.deepEqual((await search('invoice',scope)).tasks,[])
  assert.deepEqual((await list('task')).records,[])
  assert.deepEqual((await list('relation')).records,[])
  assert.deepEqual((await search('invoice',{entityId})).tasks.map(x=>x.id),[AD.taskId])
  const local=l.createTask({objective:'invoice local',projectId:AD.projectId,acceptance:['Verify']})
  l.attachTaskSession(local.taskId,AD.ref,{relation:'executor'})
  sql("UPDATE tasks SET updated_at='2099-01-01' WHERE task_id=?",AD.taskId)
  const valid=attach(local.taskId,AD.raw,'involves')
  assert.equal((await get({...filters,edgeId:valid})).evidenceId,AD.raw)
  assert.deepEqual((await search('invoice',scope)).tasks.map(x=>x.id),[local.taskId])
  for(const [type,id] of [['task',local.taskId],['relation',valid]]){
    const page=await list(type)
    assert.deepEqual(page.records.map(x=>x.id),[id])
    assert.equal(page.hasMore,false)
  }
  const graph=await s.manageMemory({action:'list',type:'all',...scope,limit:20})
  assert.ok(graph.graphRecords.some(x=>x.id===valid))
  assert.ok(!graph.graphRecords.some(x=>x.id===foreign))
  sql("UPDATE evidence SET redaction_state='hidden' WHERE evidence_id=?",AD.raw)
  assert.deepEqual((await search('invoice',scope)).tasks,[])
  assert.deepEqual((await list('task')).records,[])
})

for(const field of ['subject','object'])check('explicit '+field+' entity must be readable for direct and linked recall and management',async({s,record,quote,search,get,m,filters,rows:{AD,AC}})=>{
  const entityId=AC.entity('Atlas'),scope={...filters,entityId}
  const fields=field==='subject'?{entityId}:{object:{entityId}}
  const memory=record('Common rule.',[quote(AD)],fields)
  AD.link(memory.id)
  m.addEdge({fromKind:'task',fromId:AD.taskId,toKind:'entity',toId:entityId,relation:'involves',evidenceId:AD.evidenceId})
  const list=type=>s.manageMemory({action:'list',type,...scope})
  await assert.rejects(get(scope),{statusCode:404})
  for(const query of ['Common','invoice','Atlas']){
    const result=await search(query,scope)
    for(const lane of ['memories','tasks','entities','relations','sessionTasks','experiences'])assert.deepEqual(result[lane],[])
    assert.equal(result.memoryPage.hasMore,false)
  }
  for(const type of ['all','task','memory','entity','relation','experience','session-task']){
    const page=await list(type)
    assert.deepEqual(page.records,[])
    assert.deepEqual(page.graphRecords,[])
    assert.equal(page.hasMore,false)
  }
  assert.equal(AD.entity('Atlas'),entityId)
  for(const [query,origin] of [['Common','direct'],['invoice','task-linked']]){
    const found=await search(query,scope)
    assert.deepEqual(found.memories.map(x=>[x.id,x.match.origin]),[[memory.id,origin]])
    assert.equal((found.memories[0].object??found.memories[0]).entityId,entityId)
  }
  assert.deepEqual((await list('memory')).records.map(x=>x.id),[memory.id])
  assert.deepEqual((await list('task')).records.map(x=>x.id),[AD.taskId])
  assert.deepEqual((await list('entity')).records.map(x=>x.id),[entityId])
})

check('an invalid citation cannot borrow another valid entity mention for a history task or supplementary hit',async({s,sql,history,search,get,filters,rows:{AD,AC}})=>{
  const entityId=AD.entity('Atlas'),scope={...filters,entityId,limit:1}
  AC.entity('Atlas')
  const add=(id,quote)=>sql('INSERT INTO memory_entity_sources VALUES(?,?,?)',entityId,id,quote)
  const change=(id,quote)=>sql('UPDATE memory_entity_sources SET quote=? WHERE entity_id=? AND evidence_id=?',quote,entityId,id)
  add(AD.raw,'invoice')
  const other=AD.publish(3,'invoice additional Atlas')
  add(other,'unavailable')
  const read=()=>history('invoice',scope)
  const list=type=>s.manageMemory({action:'list',type,...scope,limit:20})
  const first=await read()
  assert.deepEqual([first.total,first.supplementaryTotal,first.supplementaryHasMore],[1,1,false])
  assert.deepEqual(first.supplementary.map(x=>x.id),['AD-2'])
  change(AD.evidenceId,'unavailable')
  assert.equal((await get(scope)).id,entityId)
  assert.deepEqual((await get({...filters,sessionTaskId:'AD'})).entities,[])
  assert.equal((await read()).total,0)
  assert.deepEqual((await list('session-task')).graphRecords,[])
  assert.deepEqual((await list('experience')).records.map(x=>x.id),[AD.raw])
  change(AD.raw,'absent')
  await assert.rejects(get(scope),{statusCode:404})
  assert.equal((await read()).supplementaryTotal,0)
  assert.deepEqual((await search('invoice',scope)).experiences,[])
  change(other,'Atlas')
  change(AD.evidenceId,'Atlas')
  const restored=await read()
  assert.deepEqual([restored.total,restored.supplementaryTotal,restored.supplementary[0].id],[1,1,'AD-3'])
  assert.ok((await list('session-task')).graphRecords.some(x=>x.toId===entityId))
})

check('experience filtering verifies the exact memory support or manual edge behind each link',async({s,m,sql,record,quote,filters,rows:{AD,AC}})=>{
  const entityId=AD.entity('Atlas')
  const source=AD.publish(3,'local quoted evidence')
  const other=AD.publish(4,'local second evidence')
  const memory=record('Shared fact.',[quote(AD,'Shared fact.'),{id:source,quote:'local'},{id:other,quote:'local',stance:'refutes'}],{entityId})
  const experiences=async()=>new Set((await s.manageMemory({action:'list',type:'experience',...filters,entityId})).records.map(x=>x.id))
  const edge=m.addEdge({fromKind:'experience',fromId:AD.raw,toKind:'entity',toId:entityId,relation:'associated-with',evidenceId:AC.evidenceId})
  assert.deepEqual(await experiences(),new Set([AD.evidenceId,source]))
  sql("UPDATE memory_sources SET quote='absent' WHERE memory_id=? AND evidence_id=?",memory.id,source)
  sql('UPDATE memory_edges SET evidence_id=? WHERE edge_id=?',AD.evidenceId,edge)
  assert.deepEqual(await experiences(),new Set([AD.evidenceId,AD.raw]))
})

check('history detail and graph require an owned supporting message for shared memory links',async({s,record,quote,get,search,filters,rows:{AD},sql})=>{
  const entityId=AD.entity('Atlas')
  const memory=record('Common rule.',[quote(AD)],{entityId})
  AD.link(memory.id)
  const detail=()=>get({...filters,sessionTaskId:AD.id})
  assert.deepEqual((await detail()).memories.map(x=>x.id),[memory.id])
  const extra=AD.publish(3,'other invoice Atlas','AD')
  sql('INSERT INTO memory_entity_sources VALUES(?,?,?)',entityId,extra,'Atlas')
  sql("DELETE FROM session_task_messages WHERE message_id='AD-1'")
  assert.deepEqual((await detail()).memories,[])
  assert.deepEqual((await get({...filters,memoryId:memory.id})).sessionTasks,[])
  assert.deepEqual((await search('invoice',{...filters,entityId})).memories,[])
  const graph=await s.manageMemory({action:'list',type:'session-task',...filters,entityId})
  assert.ok(graph.graphRecords.some(x=>x.toId===entityId))
  assert.ok(!graph.graphRecords.some(x=>x.toId===memory.id))
})

check('subject links use valid memory support and a broken citation cannot remain in the detail graph',async({s,sql,record,quote,get,search,filters,rows:{AD}})=>{
  const entityId=AD.entity('Atlas'),scope={...filters,entityId}
  const extra=AD.publish(3,'Another common note')
  const memory=record('Common rule.',[quote(AD),{id:extra,quote:'common'}],{entityId})
  const subject=(await search('Atlas',scope)).relations.find(edge=>edge.relation==='about')
  assert.equal(subject.from.id,memory.id)
  sql("UPDATE memory_sources SET quote='' WHERE evidence_id=?",extra)
  const detail=await get({...filters,memoryId:memory.id})
  assert.deepEqual(detail.sources.map(x=>x.evidenceId),[AD.evidenceId])
  assert.ok(!detail.relations.some(x=>x.evidence_id===extra))
  assert.equal((await get({...filters,edgeId:subject.id})).evidenceId,AD.evidenceId)
  assert.ok((await s.manageMemory({action:'list',type:'all',...scope})).graphRecords.some(x=>x.id===subject.id))
  sql("UPDATE memory_sources SET quote='missing' WHERE memory_id=?",memory.id)
  await assert.rejects(get({...filters,edgeId:subject.id}),{statusCode:404})
  assert.deepEqual((await search('Common',scope)).memories,[])
  assert.ok(!(await s.manageMemory({action:'list',type:'all',...scope})).graphRecords.some(x=>x.id===subject.id))
})
