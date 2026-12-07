/** Fixed fresh-process pairs over source-backed entity records, excluding fixture construction. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, copyFileSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { createFixture, sourceManifest, digest } from './fixture.js'
import { quantile } from './score.js'

const [mode,...args]=process.argv.slice(2)
const requests=[{name:'exact',query:'entityitem000000',includeHistory:false},
 {name:'broad',query:'entity reference',includeHistory:false},
 {name:'phrase',query:'archive reference',includeHistory:false},
 {name:'alias',query:'alias reference',includeHistory:false},
 {name:'absent',query:'unknownquasarname',includeHistory:false},
 {name:'combined',query:'entity reference',includeHistory:true}]
if(mode==='build'){
 const[source,directory,rawSize]=args,size=Number(rawSize),f=await createFixture({synthetic:true,datasetId:'r031-scale',families:[{id:'family',sessions:[{id:'session',title:'Entity sources',sourceSystem:'dsh',messages:[{id:'seed',text:'Source-backed entity fixture.',role:'user',createdAt:'2026-10-01T00:00:00.000Z'}]}],memories:[],sessionTasks:[]}]},{source})
 try{
  const db=f.service.database.db,record=db.prepare('SELECT * FROM source_records LIMIT 1').get(),evidence=db.prepare('SELECT * FROM evidence LIMIT 1').get()
  const clone=(table,row)=>({keys:Object.keys(row),statement:db.prepare(`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(()=>'?').join(',')})`)})
  const sr=clone('source_records',record),ev=clone('evidence',evidence)
  const blob=db.prepare("INSERT OR IGNORE INTO source_blobs(content_hash,content,compressed,byte_size,mime_type,created_at) VALUES(?,?,NULL,?,'text/plain',?)")
  const entity=db.prepare('INSERT INTO memory_entities(entity_id,entity_type,entity_key,canonical_name,entity_state,recorded_at,updated_at) VALUES(?,?,?,?,?,?,?)')
  const support=db.prepare('INSERT INTO memory_entity_sources(entity_id,evidence_id,quote) VALUES(?,?,?)')
  const alias=db.prepare('INSERT INTO memory_aliases(entity_id,alias,normalized_alias,evidence_id,recorded_at) VALUES(?,?,?,?,?)')
  const at='2026-10-01T00:00:00.000Z'
  f.service.database.transaction(()=>{for(let i=0;i<size;i++){
   const key='entityitem'+String(i).padStart(6,'0'),name=i===0?key:i%4===0?`${key} archive reference`:`${key} entity status reference`
   const nickname=i%5===0?`alias reference ${i}`:null,text=`Name: ${name}.${nickname?` Alias: ${nickname}.`:''}`
   const hash=digest(text),rid='record-scale-'+i,eid='evidence-scale-'+i,id='entity-scale-'+i
   blob.run(hash,Buffer.from(text),Buffer.byteLength(text),at)
   const nextRecord={...record,source_record_id:rid,content_hash:hash,source_locator:'entity:'+i}
   sr.statement.run(...sr.keys.map(key=>nextRecord[key]))
   const nextEvidence={...evidence,evidence_id:eid,source_record_id:rid,content_hash:hash,source_offset_json:JSON.stringify({locator:'entity:'+i})}
   ev.statement.run(...ev.keys.map(key=>nextEvidence[key]))
   entity.run(id,['project','repository','tool','artifact'][i%4],'scale:'+i,name,'user-stated',at,new Date(Date.parse(at)+i*1000).toISOString())
   support.run(id,eid,name)
   if(nickname)alias.run(id,nickname,nickname,eid,at)
  }})
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_entities').get().n,size)
  const sample=db.prepare('SELECT e.canonical_name,s.quote FROM memory_entities e JOIN memory_entity_sources s USING(entity_id) WHERE e.entity_id=?').get('entity-scale-0')
  assert.equal(sample.canonical_name,'entityitem000000');assert.equal(sample.quote,sample.canonical_name)
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');mkdirSync(path.join(directory,'data'),{recursive:true});copyFileSync(f.service.config.databasePath,path.join(directory,'data/ledger.sqlite'))
  console.log(JSON.stringify({size,unit:'entities; unique source blob and supporting evidence per entity, one alias per five entities',seedSampleVerified:true}))
 }finally{await f.close()}
}else if(mode==='sample'){
 const[source,directory]=args
 const{PersonalAgentService}=await import(pathToFileURL(path.join(source,'lib/service.js'))),{resolveConfig}=await import(pathToFileURL(path.join(source,'lib/config.js')))
 const service=new PersonalAgentService(resolveConfig({dataDir:path.join(directory,'data'),codexHome:path.join(directory,'codex'),historySyncOnStart:false,memoryExtractionEnabled:false,backupEnabled:false},{}))
 try{
  await service.initialize();const rows=[]
  for(const pass of ['first','repeat'])for(const{name,...request}of requests){
   const start=performance.now(),response=await service.operate({action:'memory_search',...request,limit:20})
   const ms=performance.now()-start
   rows.push({name,pass,ms,responseBytes:Buffer.byteLength(JSON.stringify(response)),rss:process.memoryUsage().rss,heapUsed:process.memoryUsage().heapUsed,entityIds:response.entities.map(row=>row.id)})
  }
  console.log(JSON.stringify(rows))
 }finally{await service.dispose()}
}else{
 const control=path.resolve(mode),candidate=path.resolve(args[0]),output=path.resolve(args[1]),sizes=[1000,10000,50000],repeats=12,rows=[]
 mkdirSync(output,{recursive:true})
 const manifest={sources:[control,candidate].map(sourceManifest),sizes,repeats,requests,
  protocol:'12 AB/BA fresh-process pairs per size, identical seed DB, first and repeated requests; includes query-reader round trip, excludes setup and serialization. RSS includes setup. No concurrent model/check runs; no sample exclusions or extensions.'}
 writeFileSync(path.join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'})
 const root=mkdtempSync(path.join(os.tmpdir(),'r031-resources-'))
 try{for(const size of sizes){
  const seed=path.join(root,'seed-'+size)
  writeFileSync(path.join(output,'seed-'+size+'.json'),execFileSync(process.execPath,[import.meta.filename,'build',control,seed,String(size)],{encoding:'utf8',timeout:240000}),{flag:'wx'})
  for(let repeat=0;repeat<repeats;repeat++)for(const version of repeat%2?['candidate','control']:['control','candidate']){
   const directory=path.join(root,`${size}-${repeat}-${version}`);mkdirSync(path.join(directory,'data'),{recursive:true});copyFileSync(path.join(seed,'data/ledger.sqlite'),path.join(directory,'data/ledger.sqlite'))
   const raw=execFileSync(process.execPath,[import.meta.filename,'sample',version==='control'?control:candidate,directory],{encoding:'utf8',timeout:180000})
   for(const value of JSON.parse(raw)){const row={size,repeat,version,...value};rows.push(row);appendFileSync(path.join(output,'runs.jsonl'),JSON.stringify(row)+'\n')}
   rmSync(directory,{recursive:true})
  }
  console.log(JSON.stringify({completedSize:size}))
 }}finally{rmSync(root,{recursive:true,force:true})}
 const groups=sizes.map(size=>{
  const versions=Object.fromEntries(['control','candidate'].map(version=>{const values=rows.filter(row=>row.size===size&&row.version===version);return[version,{p50Ms:quantile(values.map(row=>row.ms),.5),p95Ms:quantile(values.map(row=>row.ms),.95),maxRss:Math.max(...values.map(row=>row.rss)),maxResponseBytes:Math.max(...values.map(row=>row.responseBytes))}]}))
  return{size,...versions,p95Change:versions.candidate.p95Ms/versions.control.p95Ms-1}
 })
 const summary={groups,observations:rows.length,passed:groups.every(row=>row.p95Change<=.1)}
 for(const[index,source]of[control,candidate].entries())assert.equal(sourceManifest(source).sha256,manifest.sources[index].sha256)
 writeFileSync(path.join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'})
 console.log(JSON.stringify(summary))
}
