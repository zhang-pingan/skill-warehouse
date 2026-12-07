import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { createFixture, defaultSource } from './fixture.js'
import { entityRankingCorpus, entityRankingFixture, entityRankingCase } from './entity-ranking.js'

const source = process.env.PERSONAL_AGENT_EVALUATION_SOURCE ?? defaultSource
const { executeRead } = await import(pathToFileURL(path.join(source, 'lib/query-engine.js')))
const corpus = entityRankingCorpus('explore')

for (const coldBodies of [false,true]) test(`entity names, supported aliases and phrases outrank newer scattered words in ${coldBodies ? 'archived' : 'hot'} sources`, async t => {
  const data = { ...corpus, cases: corpus.cases.filter(row => Number(row.id.split('-')[2]) < 3) }
  data.corpus = { ...data.corpus, families: data.corpus.families.filter(family => data.cases.some(row => row.id === family.id)) }
  data.entities = data.entities.filter(entity => data.cases.some(row => row.id === entity.caseId))
  const f = await entityRankingFixture(data, { source, coldBodies }); t.after(() => f.close())
  const views = []
  for (const item of data.cases) {
    const input = { query: item.query, projectId: f.maps.projects.get(item.projectId), includeHistory: false, limit: 20 }
    const response = await f.service.operate({ action: 'memory_search', ...input })
    assert.equal(response.entities[0].id, f.maps.entities.get(item.expectedEntityId), item.id)
    const detail = await f.service.operate({ action: 'memory_get', entityId: response.entities[0].id })
    assert(detail.sources.some(row => row.evidenceId === f.maps.messages.get(item.expectedSourceMessageId)))
    const all = await f.service.operate({ action: 'memory_search', ...input, limit: 100 })
    assert.equal(all.entities.length, 26)
    assert.deepEqual(response.entities, all.entities.slice(0,20))
    const read = { kind: 'search', args: input, now: Date.parse('2026-11-18T00:00:00.000Z'), settings: f.service.config,
      extractionRunning: false, historyRead: true }
    assert.deepEqual(response.entities, executeRead(f.service.database.db, read).entities)
    assert.deepEqual(await f.service.readQuery('search', input), structuredClone(executeRead(f.service.database.db, read)))
    views.push({ kind: item.kind, type: item.type, names: response.entities.slice(0,3).map(row => row.name) })
  }
  const expected = JSON.parse(readFileSync(new URL('expected/entity-ranking.json', import.meta.url)))
  assert.deepEqual(views, expected)
})

test('entity ranking uses canonical equality, supported alias equality, phrase and then original time/ID order', async t => {
  const item = corpus.cases[0], data = entityRankingCase(corpus,item)
  const family = data.corpus.families[0], session = family.sessions[0]
  for (const [kind,name,aliases] of [['alias','Registered alternate',['Atlas Billing']],['phrase','Atlas Billing notes',[]],['substring','Atlasx Billing',[]]]) {
    const id = `extra-${kind}`, text = `Name ${name}; aliases ${aliases.join(', ')}.`
    session.messages.push({ id, text, role:'user', ownership:'no-task', createdAt:'2026-11-01T00:00:00.000Z' })
    data.entities.push({id,name,aliases,type:'project',state:'user-stated',messageId:id,quote:name,date:'2026-11-01T00:00:00.000Z'})
  }
  const f = await entityRankingFixture(data,{source});t.after(()=>f.close())
  const input={action:'memory_search',query:item.query,projectId:f.maps.projects.get(item.projectId),includeHistory:false,limit:100}
  const rows=(await f.service.operate(input)).entities
  assert.deepEqual(rows.slice(0,3).map(row=>row.id),[item.expectedEntityId,'extra-alias','extra-phrase'].map(id=>f.maps.entities.get(id)))
  assert(!rows.some(row=>row.id===f.maps.entities.get('extra-substring')))
  assert.deepEqual(rows.slice(3).map(row=>row.id),data.entities.filter(row=>row.id.includes('noise-')).reverse().map(row=>f.maps.entities.get(row.id)))
  assert.deepEqual((await f.service.operate({...input,queryWeights:[]})).entities,rows)
  assert.deepEqual((await f.service.operate({...input,queryWeights:[{term:'atlas',weight:5}]})).entities,rows)
  assert.deepEqual((await f.service.operate({...input,offset:20,memoryOffset:20})).entities,rows)
})

test('exact aliases cannot bypass candidate, source, project, entity or date eligibility', async t => {
  const item=corpus.cases.find(row=>row.kind==='alias'),data=entityRankingCase(corpus,item)
  const f=await entityRankingFixture(data,{source});t.after(()=>f.close())
  const id=f.maps.entities.get(item.expectedEntityId),evidenceId=f.maps.messages.get(item.expectedSourceMessageId),db=f.service.database.db
  const input={action:'memory_search',query:item.query,projectId:f.maps.projects.get(item.projectId),includeHistory:false,limit:20}
  assert.equal((await f.service.operate(input)).entities[0].id,id)
  db.prepare("UPDATE memory_entities SET entity_state='candidate' WHERE entity_id=?").run(id)
  assert(!(await f.service.operate(input)).entities.some(row=>row.id===id))
  assert.equal((await f.service.readQuery('search',{query:item.query,projectId:input.projectId,includeHistory:false,includeCandidates:true})).entities[0].id,id)
  db.prepare("UPDATE memory_entities SET entity_state='user-stated' WHERE entity_id=?").run(id)
  db.prepare("UPDATE evidence SET redaction_state='hidden' WHERE evidence_id=?").run(evidenceId)
  assert(!(await f.service.operate(input)).entities.some(row=>row.id===id))
  db.prepare("UPDATE evidence SET redaction_state='none' WHERE evidence_id=?").run(evidenceId)
  db.prepare("UPDATE memory_aliases SET alias='Atlas Billing',normalized_alias='atlas billing' WHERE entity_id=?").run(id)
  db.prepare("UPDATE memory_entity_sources SET quote='Registered' WHERE entity_id=?").run(id)
  db.prepare("UPDATE memory_aliases SET alias='Atlas Billing nonexistent',normalized_alias='atlas billing nonexistent' WHERE entity_id=?").run(id)
  assert(!(await f.service.operate(input)).entities.some(row=>row.id===id))
  db.prepare("UPDATE memory_aliases SET alias=?,normalized_alias=? WHERE entity_id=?").run(item.query,item.query.toLowerCase(),id)
  assert(!(await f.service.operate({...input,sourceSystem:'codex'})).entities.some(row=>row.id===id))
  assert(!(await f.service.operate({...input,from:'2026-09-01T00:00:00Z'})).entities.some(row=>row.id===id))
  assert.deepEqual((await f.service.operate({...input,entityId:id})).entities.map(row=>row.id),[id])
  await assert.rejects(f.service.operate({...input,projectId:'not-this-project'}),{code:'MEMORY_PROJECT_NOT_FOUND'})
})

test('entity sorting normalizes equality whitespace and keeps whole-word and same-name type distinctions', async t => {
  const messages=[['old','ATLAS   Billing','project'],['new','Atlas Billing','tool'],['noise','Atlasx Billing','project']]
  const f=await createFixture({synthetic:true,datasetId:'r031-unicode',families:[{id:'f',sessions:[{id:'s',title:'Names',sourceSystem:'dsh',messages:messages.map(([id,name])=>({id,text:name,role:'user',createdAt:'2026-10-01T00:00:00Z'}))}],sessionTasks:[],memories:[]}]},{source})
  t.after(()=>f.close())
  for(const[id,name,type]of messages)f.service.memory.ensureEntity({name,type,state:'user-stated',evidenceId:f.maps.messages.get(id),quote:name})
  const response=await f.service.operate({action:'memory_search',query:'atlas billing',includeHistory:false})
  assert.equal(response.entities.length,2)
  assert.deepEqual(new Set(response.entities.map(row=>row.type)),new Set(['project','tool']))
  const expected=f.service.database.db.prepare("SELECT entity_id FROM memory_entities WHERE canonical_name NOT LIKE 'Atlasx%' ORDER BY updated_at DESC,entity_id").all().map(row=>row.entity_id)
  assert.deepEqual(response.entities.map(row=>row.id),expected)
  assert.deepEqual((await f.service.operate({action:'memory_search',query:'ＡＴＬＡＳ billing',includeHistory:false})).entities,response.entities)
  assert.deepEqual((await f.service.operate({action:'memory_search',query:'no such entry',includeHistory:false})).entities,[])
})
