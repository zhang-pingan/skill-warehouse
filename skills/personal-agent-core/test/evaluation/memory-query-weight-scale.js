/** Isolated-process resource comparison at actual memory-record counts, with all fixed samples retained. */
import {execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,rmSync,copyFileSync,writeFileSync,appendFileSync,readFileSync,statSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {createFixture,sourceManifest,digest} from './fixture.js'
import {quantile} from './score.js'
const requests=[{name:'exact',query:'scaleitem000000',objective:'Continue scaleitem000000'},
 {name:'partial',query:'scaleitem000000 reconnect 恢复队列',objective:'Continue scaleitem000000'},
 {name:'broad',query:'reconnect 恢复队列',objective:'Review reconnect'},
 {name:'weighted-rank',query:'coretheme status optional',objective:'Continue coretheme'},
 {name:'absent',query:'nonexistentquasarpayload',objective:'Check unknown'}]
const[mode,...args]=process.argv.slice(2)
if(mode==='build'){
 const[source,directory,rawSize]=args,size=Number(rawSize),families=[]
 for(let start=0;start<size;start+=20){
  const id='scale-'+start,messages=[],memories=[],sessionTasks=[]
  for(let i=start;i<Math.min(size,start+20);i++){
   const key='scaleitem'+String(i).padStart(6,'0'),text=`${key} ${i%4===0?'coretheme':'status'} ${i%3===0?'reconnect 恢复队列':'note'} reference.`,messageId='m'+i
   messages.push({id:messageId,text,role:'user',createdAt:'2026-10-01T00:00:00Z'})
   memories.push({id:key,text,status:'user-stated',sessionTaskId:'task-'+Math.floor(i/10),evidence:[{messageId,quote:text}]})
  }
  for(let i=start;i<Math.min(size,start+20);i+=10)sessionTasks.push({id:'task-'+Math.floor(i/10),sessionId:id,title:'Reference defaults',objective:'Maintain conventions',summary:'',status:'open',sourceMessageIds:messages.slice(i-start,i-start+10).map(m=>m.id)})
  families.push({id,projectId:'project-'+start%8,sessions:[{id,title:'Reference records',sourceSystem:start%40?'codex':'dsh',messages}],memories,sessionTasks})
 }
 const corpus={synthetic:true,datasetId:'r024-scale-'+size,families}
 const f=await createFixture({...corpus,families:families.map(family=>({...family,memories:[]}))},{source})
 const {stableId}=await import(pathToFileURL(path.join(source,'lib/ids.js')))
 const db=f.service.database.db,at='2026-11-18T00:00:00.000Z'
 const record=db.prepare('INSERT INTO memory_records(memory_id,memory_kind,content,scope_json,memory_state,confidence,recorded_at,created_by) VALUES(?,?,?,?,?,?,?,?)')
 const support=db.prepare('INSERT INTO memory_sources(memory_id,evidence_id,stance,quote) VALUES(?,?,?,?)')
 const edge=db.prepare('INSERT INTO memory_edges(edge_id,from_kind,from_id,relation,to_kind,to_id,evidence_id,recorded_at) VALUES(?,?,?,?,?,?,?,?)')
 const link=db.prepare('INSERT INTO session_task_memories(session_task_id,memory_id) VALUES(?,?)')
 f.service.database.transaction(()=>{
  for(const family of families)for(const memory of family.memories){
   const scope=JSON.stringify({project:family.projectId}),id=stableId('memory','fact','','',memory.text,'null',scope,'','','')
   const evidenceId=f.maps.messages.get(memory.evidence[0].messageId)
   record.run(id,'fact',memory.text,scope,'user-stated',.5,at,'user')
   support.run(id,evidenceId,'supports',memory.text)
   edge.run(stableId('edge','memory',id,'supports','experience',evidenceId),'memory',id,'supports','experience',evidenceId,evidenceId,at)
   link.run(memory.sessionTaskId,id)
  }
  f.service.memory.rebuildIndex()
 })
 f.counts=Object.fromEntries(['history_sessions','session_tasks','history_messages','memory_records','evidence_fts','memory_fts','source_blobs'].map(table=>[table,db.prepare('SELECT COUNT(*) AS n FROM '+table).get().n]))
 try{f.service.database.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');mkdirSync(path.join(directory,'data'),{recursive:true});copyFileSync(f.service.config.databasePath,path.join(directory,'data/ledger.sqlite'));console.log(JSON.stringify({size,counts:f.counts,corpusSha256:digest(JSON.stringify(corpus)),bytes:statSync(f.service.config.databasePath).size,indexBytes:Object.fromEntries(['evidence_fts','memory_fts'].map(prefix=>[prefix,db.prepare('SELECT COALESCE(SUM(pgsize),0) AS bytes FROM dbstat WHERE name LIKE ?').get(prefix+'%').bytes]))}))}finally{await f.close()}
}else if(mode==='sample'){
 const[source,directory]=args
 const{PersonalAgentService}=await import(pathToFileURL(path.join(source,'lib/service.js'))),{resolveConfig}=await import(pathToFileURL(path.join(source,'lib/config.js')))
 const service=new PersonalAgentService(resolveConfig({dataDir:path.join(directory,'data'),codexHome:path.join(directory,'codex'),historySyncEnabled:false,historyStartupSyncEnabled:false,historyPeriodicSyncEnabled:false,memoryExtractionEnabled:false,cleanupEnabled:false,backupEnabled:false},{}))
 try{
  await service.initialize();const rows=[]
  for(const pass of ['first','repeat'])for(const{name,...request}of requests)for(const lane of ['history','memory','memory-only','discover']){
   const queryWeights=pass==='first'?request.query.normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|[[\p{L}\p{N}_]--\p{Script=Han}]+/gv).map((term,index)=>({term,weight:index===0?3:1})):undefined
   const input={...request,queryWeights,limit:20,offset:pass==='repeat'?10:0,memoryOffset:pass==='repeat'?10:0}
   const start=performance.now(),response=lane==='discover'?await service.readQuery('discover',input):await service.operate({...input,action:lane==='history'?'search_history':'memory_search',includeHistory:lane!=='memory-only'})
   const ms=performance.now()-start
   rows.push({pass,name,lane,weighted:!!queryWeights,ms,responseBytes:Buffer.byteLength(JSON.stringify(response)),maxRss:process.resourceUsage().maxRSS,heapUsed:process.memoryUsage().heapUsed})
  }
  console.log(JSON.stringify(rows))
 }finally{await service.dispose()}
}else{
 const control=path.resolve(mode),candidate=path.resolve(args[0]),output=path.resolve(args[1]),sizes=[1000,10000,50000],repeats=18,prior=args[2]?path.resolve(args[2]):null
 mkdirSync(output,{recursive:true})
 const manifest={source:[control,candidate].map(sourceManifest),sizes,unit:'memory_records; one source message per memory, one historical task per ten messages',repeats,requests,node:process.version,protocol:'18 AB/BA fresh-process pairs per size, same seed DB per pair, first pass weighted and repeat pass unweighted. Four lanes. No concurrent model or check runs. Timer excludes setup and serialization, includes reader round-trip; RSS includes setup. OS caches not flushed, no extension or exclusions.'}
 writeFileSync(path.join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'})
 const root=mkdtempSync(path.join(os.tmpdir(),'r024-memory-scale-')),rows=prior?readFileSync(path.join(prior,'scale.jsonl'),'utf8').trim().split('\n').map(JSON.parse):[]
 if(prior){
  const original=JSON.parse(readFileSync(path.join(prior,'manifest.json'),'utf8'))
  if(JSON.stringify(original.source.map(row=>row.sha256))!==JSON.stringify(manifest.source.map(row=>row.sha256)))throw new Error('Continuation source mismatch')
  for(const row of rows)appendFileSync(path.join(output,'scale.jsonl'),JSON.stringify(row)+'\n')
  writeFileSync(path.join(output,'continuation.json'),JSON.stringify({prior,retainedRows:rows.length,change:'Seed construction only; all prior query samples retained unchanged. No new 1k/10k observations, remaining 50k pairs fixed at 18.'},null,2)+'\n',{flag:'wx'})
 }
 try{for(const size of sizes){
  if(rows.filter(row=>row.size===size).length===repeats*2*2*requests.length*4)continue
  const seed=path.join(root,'seed-'+size)
  const build=execFileSync(process.execPath,[import.meta.filename,'build',control,seed,String(size)],{encoding:'utf8',timeout:240000})
  writeFileSync(path.join(output,'build-'+size+'.json'),build,{flag:'wx'})
  for(let repeat=0;repeat<repeats;repeat++)for(const version of repeat%2?['candidate','control']:['control','candidate']){
   const directory=path.join(root,size+'-'+repeat+'-'+version);mkdirSync(path.join(directory,'data'),{recursive:true});copyFileSync(path.join(seed,'data/ledger.sqlite'),path.join(directory,'data/ledger.sqlite'))
   const raw=execFileSync(process.execPath,[import.meta.filename,'sample',version==='control'?control:candidate,directory],{encoding:'utf8',timeout:180000})
   for(const row of JSON.parse(raw)){const value={size,repeat,version,...row};rows.push(value);appendFileSync(path.join(output,'scale.jsonl'),JSON.stringify(value)+'\n')}
   rmSync(directory,{recursive:true})
  }
  console.log('completed',size)
 }}finally{rmSync(root,{recursive:true,force:true})}
 const summary=sizes.flatMap(size=>['history','memory','memory-only','discover'].map(lane=>{
  const result=Object.fromEntries(['control','candidate'].map(version=>{const values=rows.filter(row=>row.size===size&&row.lane===lane&&row.version===version);return[version,{p50:quantile(values.map(r=>r.ms),.5),p95:quantile(values.map(r=>r.ms),.95),maxRss:Math.max(...values.map(r=>r.maxRss)),maxResponseBytes:Math.max(...values.map(r=>r.responseBytes))}]}))
  return{size,lane,...result,ratio:result.candidate.p95/result.control.p95}
 }))
 writeFileSync(path.join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'})
 if(sourceManifest(candidate).sha256!==manifest.source[1].sha256)throw new Error('Candidate changed during resource run')
 console.log(JSON.stringify(summary))
}
