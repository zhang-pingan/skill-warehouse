import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {createFixture,defaultSource} from './fixture.js'
import {memoryQueryWeightCorpus,memoryWeightFixture} from './memory-query-weight-run.js'
const source=process.env.PERSONAL_AGENT_EVALUATION_SOURCE??defaultSource
const {executeRead}=await import(pathToFileURL(path.join(source,'lib/query-engine.js')))
async function fixture(t,kind='theme'){
 const data=memoryQueryWeightCorpus(),item=data.cases.find(row=>row.kind===kind&&row.query==='退款规则 进度 确认')
 data.corpus.families=data.corpus.families.filter(row=>row.id===item.projectId)
 const f=await memoryWeightFixture(data,{source});t.after(()=>f.close())
 return{...f,item,args:{action:'memory_search',query:item.query,projectId:f.maps.projects.get(item.projectId),includeHistory:false}}
}
function records(direct=0,linked=0){
 const messages=[],memories=[],sessionTasks=[]
 const add=(id,text,quote,sessionTaskId)=>{
  messages.push({id,text:quote,role:'user',createdAt:'2026-10-01T00:00:00Z'})
  memories.push({id,text,status:'user-stated',sessionTaskId,evidence:[{messageId:id,quote}]})
 }
 for(let i=0;i<direct;i++)add('direct-'+i,'topic marker '+i,'topic marker '+i)
 for(let i=0;i<linked;i++){
  const id='task-'+i;add('linked-'+i,'Use the documented convention '+i,'topic marker convention '+i,id)
  sessionTasks.push({id,sessionId:'session',title:'topic marker',objective:'Maintain defaults',summary:'',status:'open',sourceMessageIds:['linked-'+i]})
 }
 return{synthetic:true,datasetId:'r024-boundary',families:[{id:'family',sessions:[{id:'session',title:'References',messages}],memories,sessionTasks}]}
}
test('direct memory caller priorities refine tied coverage before local distance and preserve full coverage and phrases',async t=>{
 for(const kind of ['theme','qualifier','coverage','phrase','uniform','repetition']){
  const f=await fixture(t,kind),before=await f.service.operate({...f.args,limit:20}),after=await f.service.operate({...f.args,queryWeights:f.item.queryWeights,limit:20})
  if(kind!=='uniform')assert.equal(after.memories[0].id,f.maps.memories.get(f.item.target),kind)
  if(kind==='theme')assert(!before.memories.some(row=>row.id===after.memories[0].id))
  if(kind==='uniform')assert.deepEqual(after.memories.map(row=>row.id),before.memories.map(row=>row.id))
  if(kind==='repetition')assert.equal(after.memories[0].relevance.queryWeight,3)
  assert.equal(after.memoryRetrieval.weighting.scope,'direct-memories')
  assert.equal(after.retrieval.groups.memories.weighting.scope,'direct-memories')
 }
})
test('empty caller weights preserve complete responses and weighted pagination covers every direct memory once',async t=>{
 const f=await fixture(t),plain=await f.service.operate(f.args)
 assert.deepEqual(await f.service.operate({...f.args,queryWeights:[]}),plain)
 const request={...f.args,queryWeights:f.item.queryWeights,limit:10},all=await f.service.operate({...request,limit:100}),pages=[]
 for(let memoryOffset=0;;){const page=await f.service.operate({...request,memoryOffset});pages.push(...page.memories);if(!page.memoryPage.hasMore)break;memoryOffset=page.memoryPage.nextOffset}
 assert.deepEqual(pages.map(row=>row.id),all.memories.map(row=>row.id));assert.equal(new Set(pages.map(row=>row.id)).size,26)
 assert.deepEqual((await f.service.operate({...request,memoryOffset:100})).memories,[])
 await assert.rejects(f.service.operate({...request,queryWeights:[{term:'退款',weight:3}]}),{code:'INVALID_QUERY_WEIGHTS'})
})
test('direct weighting leaves associated memory scores and paths unchanged and never crosses the group boundary',async t=>{
 const f=await createFixture(records(28,15),{source});t.after(()=>f.close())
 const args={action:'memory_search',query:'topic marker',limit:20},weights=[{term:'topic',weight:5}]
 const unweighted=[],weighted=[]
 for(const memoryOffset of [0,20,40]){
  const a=await f.service.operate({...args,memoryOffset}),b=await f.service.operate({...args,queryWeights:weights,memoryOffset})
  assert.deepEqual(a.memoryPage,b.memoryPage);unweighted.push(...a.memories);weighted.push(...b.memories)
 }
 assert.deepEqual(unweighted.map(row=>row.id),weighted.map(row=>row.id))
 assert.equal(weighted.slice(0,28).every(row=>row.match.origin==='direct'),true)
 assert.deepEqual(weighted.slice(28),unweighted.slice(28));assert(weighted.slice(28).every(row=>row.relevance===undefined))
 assert.equal(new Set(weighted.map(row=>row.id)).size,43)
})
test('caller priority counts duplicate fields and source-backed aliases only once without changing alias selection',async t=>{
 const f=await fixture(t),memory=f.service.memory,db=f.service.database.db,target=f.maps.memories.get(f.item.target)
 const entity=memory.ensureEntity({name:'Canonical project',type:'project',state:'user-stated',evidenceId:f.maps.messages.get(f.item.target),quote:'退款规则',aliases:['退款规则']})
 db.prepare('UPDATE memory_records SET entity_id=?,predicate=? WHERE memory_id=?').run(entity.id,'退款规则',target)
 memory.rebuildIndex()
 const result=await f.service.operate({...f.args,queryWeights:f.item.queryWeights}),row=result.memories.find(row=>row.id===target)
 assert.equal(row.relevance.queryWeight,3);assert.deepEqual(row.matchedTerms,['退款规则'])
 assert(row.match.fields.content.includes('退款规则'));assert(row.match.fields.predicate.includes('退款规则'))
})
test('positive weights preserve the maximal-match early-stop result at shallow and deep offsets',async t=>{
 const corpus=records(28,0),family=corpus.families[0]
 family.sessions[0].messages.push({id:'old',text:'topic marker older convention',role:'user',createdAt:'2026-08-01T00:00:00Z'})
 family.memories.push({id:'old',text:'topic marker older convention',status:'user-stated',evidence:[{messageId:'old',quote:'topic marker older convention'}]})
 const f=await createFixture(corpus,{source});t.after(()=>f.close())
 const args={query:'topic marker',includeHistory:false,queryWeights:[{term:'topic',weight:5}],limit:5}
 for(const memoryOffset of [0,5,25,29]){
  const a=f.service.memory.search(args.query,{...args,memoryOffset}),b=await f.service.readQuery('search',{...args,memoryOffset})
  assert.deepEqual(b,structuredClone(a))
  assert(b.memories.every(row=>row.relevance.queryWeight===6))
 }
})
test('high priorities do not admit invalid sources or violate project, state, validity and identifier rules',async t=>{
 const f=await fixture(t),id=f.maps.memories.get(f.item.target),args={...f.args,queryWeights:f.item.queryWeights},db=f.service.database.db
 db.prepare("UPDATE evidence SET redaction_state='hidden' WHERE evidence_id=?").run(f.maps.messages.get(f.item.target))
 assert(!(await f.service.operate(args)).memories.some(row=>row.id===id))
 db.prepare("UPDATE evidence SET redaction_state='none' WHERE evidence_id=?").run(f.maps.messages.get(f.item.target))
 for(const patch of [{field:'memory_state',value:'retracted',restore:'confirmed'},{field:'valid_to',value:'2026-01-01T00:00:00Z',restore:null}]){
  db.prepare('UPDATE memory_records SET '+patch.field+'=? WHERE memory_id=?').run(patch.value,id)
  assert(!(await f.service.operate(args)).memories.some(row=>row.id===id))
  db.prepare('UPDATE memory_records SET '+patch.field+'=? WHERE memory_id=?').run(patch.restore,id)
 }
 assert.deepEqual((await f.service.operate({...args,query:args.query+' ABC_42'})).memories,[])
 const input={query:args.query,queryWeights:args.queryWeights,projectId:args.projectId,includeHistory:false}
 const request={kind:'search',args:input,now:Date.parse('2026-11-18T00:00:00Z'),settings:f.service.config,historyRead:true,extractionRunning:false}
 assert.deepEqual(await f.service.readQuery('search',input),structuredClone(executeRead(db,request)))
})
