import assert from 'node:assert/strict'
import test from 'node:test'
import { TOOL } from '../../index.js'
import { resolveQueryWeights } from '../../lib/fts.js'
import { executeRead } from '../../lib/query-engine.js'
import { createFixture } from './fixture.js'
import { queryWeightCorpus } from './query-weight-run.js'

async function fixture(t) {
  const data=queryWeightCorpus()
  data.corpus.families=data.corpus.families.slice(0,1)
  const f=await createFixture(data.corpus)
  t.after(()=>f.close())
  return {...f,cases:data.cases.filter(row=>row.familyId===data.corpus.families[0].id)}
}

test('caller priorities normalize complete query terms and default omitted words to one',()=>{
  assert.deepEqual(resolveQueryWeights('保留NULL 保留', [{term:'ＮＵＬＬ',weight:3.5}]),[{term:'保留',weight:1},{term:'null',weight:3.5}])
  assert.equal(resolveQueryWeights('invoice rounding',undefined),undefined)
  assert.equal(resolveQueryWeights('invoice rounding',[]),undefined)
  assert.equal(TOOL.parameters.properties.queryWeights.items.properties.weight.maximum,5)
})

test('invalid priorities reject fragments, duplicate normalized words and nonfinite or out-of-range values',()=>{
  for(const input of [null,{},'invoice', [{term:'invoice',weight:NaN}], [{term:'invoice',weight:Infinity}], [{term:'invoice',weight:0}], [{term:'invoice',weight:6}],
    [{term:'invoice',weight:'3'}],[{term:'invoice'}],[{term:'invoice',weight:3,other:true}], [{term:'invoice rounding',weight:3}],
    [{term:'费用',weight:3}],[{term:'Invoice',weight:3},{term:'INVOICE',weight:2}]]){
    assert.throws(()=>resolveQueryWeights('invoice rounding 费用币种规则',input),error=>error.code==='INVALID_QUERY_WEIGHTS'&&error.statusCode===400)
  }
  assert.throws(()=>resolveQueryWeights('',[{term:'invoice',weight:3}]),{code:'INVALID_QUERY_WEIGHTS'})
})

test('historical ranking uses caller priority at the registered position and retains evidence and counts',async t=>{
  const f=await fixture(t),item=f.cases.find(row=>row.kind==='theme')
  const args={query:item.query,projectId:f.maps.projects.get(item.projectId),limit:1}
  const before=await f.service.operate({action:'search_history',...args})
  const after=await f.service.operate({action:'search_history',...args,queryWeights:item.queryWeights})
  assert.notEqual(before.results[0].id,item.target)
  assert.equal(after.results[0].id,item.target)
  assert.equal(after.total,before.total)
  assert.equal(after.results[0].relevance.queryWeight,3)
  assert.deepEqual(after.retrieval.weighting,{source:'caller',scope:'history-tasks',applied:true,terms:item.queryWeights})
  const all=await f.service.operate({action:'search_history',...args,queryWeights:item.queryWeights,limit:100})
  const second=await f.service.operate({action:'search_history',...args,queryWeights:item.queryWeights,offset:1})
  assert.equal(second.results[0].id,all.results[1].id)
  assert.deepEqual(second.retrieval.weighting,after.retrieval.weighting)
  for(const kind of ['common','distributed','coverage','phrase']){
    const c=f.cases.find(row=>row.kind===kind)
    const result=await f.service.operate({action:'search_history',query:c.query,queryWeights:c.queryWeights,projectId:f.maps.projects.get(c.projectId),limit:1})
    assert.equal(result.results[0].id,c.target,kind)
    if(kind==='distributed'){assert.equal(result.results[0].relevance.queryWeight,3);assert.equal(result.results[0].matchCount,2)}
  }
  const recent=await f.service.operate({action:'search_history',...args,queryWeights:item.queryWeights,sort:'recent'})
  assert.equal(recent.results[0].id,before.results[0].id)
  assert.equal(recent.retrieval.weighting.applied,false)
  assert.equal(recent.results[0].relevance.queryWeight,undefined)
  const noise=item.familyId+'-theme-noise-1'
  f.service.database.db.prepare('UPDATE session_tasks SET title=? WHERE session_task_id=?').run('Named procedure',noise)
  const named=f.service.ledger.history.list({...args,queryWeights:item.queryWeights,rawSearch:true,_executionNames:['Named procedure']})
  assert.equal(named.records[0].id,noise)
  assert.equal(named.records[0].relevance.supplemental,1)
})

test('omission and empty priorities preserve responses, and memory direct results remain unchanged',async t=>{
  const f=await fixture(t),item=f.cases[0]
  const args={query:item.query,projectId:f.maps.projects.get(item.projectId)}
  const a=await f.service.operate({action:'search_history',...args})
  assert.deepEqual(await f.service.operate({action:'search_history',...args,queryWeights:[]}),a)
  assert.deepEqual(f.service.ledger.history.list({queryWeights:[]}),f.service.ledger.history.list())
  const b=await f.service.operate({action:'memory_search',...args,includeHistory:false})
  const direct=await f.service.operate({action:'memory_search',...args,includeHistory:false,queryWeights:item.queryWeights})
  for(const lane of ['memories','entities','relations','tasks'])assert.deepEqual(direct[lane],b[lane])
  assert.equal(direct.memoryRetrieval.weighting.scope,'direct-memories')
  const memory=await f.service.operate({action:'memory_search',...args,queryWeights:item.queryWeights,limit:1})
  assert.equal(memory.sessionTasks[0].id,item.target)
  const requested={...args,queryWeights:item.queryWeights,limit:1}
  for(const kind of ['history','search','discover']){
    const request={kind,args:{...requested,objective:'Continue operations',rawSearch:true},now:Date.parse('2026-11-18T00:00:00Z'),settings:f.service.config,historyRead:true,extractionRunning:false}
    const actual=await f.service.readQuery(kind,request.args)
    assert.deepEqual(actual,structuredClone(executeRead(f.service.database.db,request)))
  }
  for(const action of ['search_history','memory_search','route','execute']) await assert.rejects(f.service.operate({action,objective:'Continue operations',...args,queryWeights:[{term:'unknown',weight:2}]}),{code:'INVALID_QUERY_WEIGHTS'})
})

test('route and execute deliver weighted candidates but preserve incomplete-page and association protection',async t=>{
  const f=await fixture(t),item=f.cases[0],inputs=[]
  f.service.config={...f.service.config,semanticRoutingEnabled:true}
  f.service.context={sessionController:{}}
  f.service.analysisRuns.run=async ({input})=>{inputs.push(input);return {sessionId:'test-association',value:{candidates:input.candidates.map(row=>({candidateId:row.candidateId,compatible:true,confidence:.99,reason:'Requested task'}))}}}
  for(const action of ['route','execute']){
    const result=await f.service.operate({action,objective:'Continue operations',intent:'continue',query:item.query,queryWeights:item.queryWeights,projectId:f.maps.projects.get(item.projectId),limit:1})
    assert.equal(result.code,'EXECUTION_DISCOVERY_INCOMPLETE')
    assert.equal(result.discovery.candidates[0].sessionTaskId,item.target)
    assert.equal(result.discovery.candidates[0].associationConfidence,.99)
    assert.equal(result.discovery.candidates[0].relevance.queryWeight,3)
  }
  assert.equal(inputs.length,2)
  assert(inputs.every(input=>input.candidates[0].relevance.expression && input.candidates[0].relevance.queryWeight===undefined))
  assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM executions').get().n,0)
})

test('shared conversations keep weighted evidence within task ownership and exclude hidden sources',async t=>{
  const messages=['subject','status','subject','subject'].map((text,i)=>({id:'m'+i,text,role:'user',createdAt:'2026-10-01T00:00:00Z'}))
  const corpus={synthetic:true,datasetId:'query-weight-ownership',families:[{id:'one',sessions:[{id:'s',title:'Journal',sourceSystem:'dsh',messages}],
    sessionTasks:[{id:'a',sessionId:'s',title:'A',objective:'A',summary:'',status:'open',sourceMessageIds:['m0']},
      {id:'b',sessionId:'s',title:'B',objective:'B',summary:'',status:'open',sourceMessageIds:['m1']},
      {id:'hidden',sessionId:'s',title:'C',objective:'C',summary:'',status:'open',sourceMessageIds:['m2']}],memories:[]}]}
  const f=await createFixture(corpus);t.after(()=>f.close())
  f.service.database.db.prepare("UPDATE evidence SET redaction_state='hidden' WHERE evidence_id=?").run(f.maps.messages.get('m2'))
  const result=await f.service.operate({action:'search_history',query:'subject status',queryWeights:[{term:'subject',weight:5}]})
  assert.deepEqual(result.results.map(row=>[row.id,row.relevance.queryWeight]),[['a',5],['b',1]])
  assert.deepEqual(result.results[0].matchedTerms,['subject'])
  assert.equal(result.results[0].matches[0].evidenceId,f.maps.messages.get('m0'))
})
