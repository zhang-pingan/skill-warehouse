import assert from 'node:assert/strict'
import test from 'node:test'
import { createFixture, defaultSource } from './fixture.js'
import { entityRankingCorpus, entityRankingCase, entityRankingFixture } from './entity-ranking.js'

const source=process.env.PERSONAL_AGENT_EVALUATION_SOURCE??defaultSource

test('an exact alias supported only by another project or a hidden source never promotes the scoped entity',async t=>{
 const item=entityRankingCorpus().cases[0],data=entityRankingCase(entityRankingCorpus(),item)
 const target=data.entities.find(row=>row.id===item.expectedEntityId)
 target.name='Atlas remote Billing';target.quote=target.name
 const original=data.corpus.families[0].sessions[0].messages.find(row=>row.id===target.messageId)
 original.text=target.name+' is the registered entry.'
 data.corpus.families.push({id:'other',sessions:[{id:'other-session',title:'Alternate names',projectId:'other',sourceSystem:'codex',messages:[{id:'alias-source',text:'Atlas Billing is the alternate entry name.',role:'user',createdAt:'2026-10-01T00:00:00Z'}]}],memories:[],sessionTasks:[]})
 const f=await entityRankingFixture(data,{source});t.after(()=>f.close())
 const id=f.maps.entities.get(target.id),aliasEvidence=f.maps.messages.get('alias-source')
 f.service.memory.addAlias(id,'Atlas Billing',aliasEvidence)
 const args={action:'memory_search',query:'Atlas Billing',includeHistory:false,limit:20}
 const all=await f.service.operate(args)
 assert.equal(all.entities[0].id,id)
 const scoped=await f.service.operate({...args,projectId:f.maps.projects.get(item.projectId)})
 assert(!scoped.entities.some(row=>row.id===id))
 const complete=await f.service.operate({...args,projectId:f.maps.projects.get(item.projectId),limit:100})
 assert.equal(complete.entities.at(-1).id,id)
 f.service.database.db.prepare("UPDATE evidence SET redaction_state='hidden' WHERE evidence_id=?").run(aliasEvidence)
 assert(!(await f.service.operate(args)).entities.some(row=>row.id===id))
})

test('the exact entity remains first when the legal matching set exceeds the configured maximum batch',async t=>{
 const data=entityRankingCorpus('explore',{distractors:125}),item=data.cases[0]
 const f=await entityRankingFixture(entityRankingCase(data,item),{source});t.after(()=>f.close())
 const request={action:'memory_search',query:item.query,includeHistory:false,projectId:f.maps.projects.get(item.projectId),limit:100}
 const response=await f.service.operate(request)
 assert.equal(response.entities.length,100)
 assert.equal(response.entities[0].id,f.maps.entities.get(item.expectedEntityId))
 assert.equal(new Set(response.entities.map(row=>row.id)).size,100)
})

test('user entities follow the same name ordering without granting them execution identity',async t=>{
 const f=await createFixture({synthetic:true,datasetId:'r031-user-type',families:[{id:'family',sessions:[{id:'s',title:'People',sourceSystem:'dsh',messages:[{id:'a',role:'user',text:'Mira Chen',createdAt:'2026-08-01T00:00:00Z'},{id:'b',role:'user',text:'Mira operations Chen',createdAt:'2026-10-01T00:00:00Z'}]}],memories:[],sessionTasks:[]}]},{source})
 t.after(()=>f.close())
 const entities=[]
 for(const[id,name,at]of[['a','Mira Chen','2026-08-01T00:00:00Z'],['b','Mira operations Chen','2026-10-01T00:00:00Z']]){
  f.service.ledger.clock=()=>Date.parse(at)
  entities.push(f.service.memory.ensureEntity({name,type:'user',state:'user-stated',evidenceId:f.maps.messages.get(id),quote:name}))
 }
 const result=await f.service.operate({action:'memory_search',query:'Mira Chen',includeHistory:false,limit:1})
 assert.equal(result.entities[0].id,entities[0].id)
 for(const action of['route','execute']){
  const blocked=await f.service.operate({action,query:'Mira Chen',objective:'Continue Mira Chen',intent:'continue'})
  assert(blocked.blocked);assert.equal(blocked.code,'EXECUTION_TARGET_NOT_FOUND')
 }
 assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM executions').get().n,0)
})
