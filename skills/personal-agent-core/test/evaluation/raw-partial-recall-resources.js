/** Fixed R-027 scale and long-source resource comparison in isolated processes. */
import assert from 'node:assert/strict'
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createFixture, sourceManifest } from './fixture.js'
import { quantile } from './score.js'
const [mode, ...args] = process.argv.slice(2)
const requests = [
  { name:'exact', query:'scaleitem000000', objective:'Continue scaleitem000000' },
  { name:'partial', query:'reconnect 恢复队列 routing approval', objective:'Continue the matching source rule' },
  { name:'broad', query:'reconnect 恢复队列', objective:'Continue reconnect' },
  { name:'absent', query:'nonexistentquasarpayload', objective:'Check unknown' },
]
if (mode === 'sample') {
  const [source, directory] = args
  const { PersonalAgentService } = await import(new URL(`file://${source}/lib/service.js`))
  const { resolveConfig } = await import(new URL(`file://${source}/lib/config.js`))
  const service = new PersonalAgentService(resolveConfig({ dataDir:path.join(directory,'data'), codexHome:path.join(directory,'codex'),
    historySyncEnabled:false, historyStartupSyncEnabled:false, historyPeriodicSyncEnabled:false, memoryExtractionEnabled:false, cleanupEnabled:false, backupEnabled:false }, {}))
  try {
    await service.initialize(); const rows=[]
    for (const pass of ['first','repeat']) for (const {name,...request} of requests) for (const lane of ['history','memory','discover']) {
      const queryWeights = pass === 'first' ? [...new Set(request.query.match(/\p{Script=Han}+|[[\p{L}\p{N}_]--\p{Script=Han}]+/gv))].map((term,i)=>({term,weight:i?1:3})) : undefined
      const input={...request,queryWeights,limit:20,offset:pass==='first'?0:10},started=performance.now()
      const response=lane==='discover'?await service.readQuery('discover',input):await service.operate({action:lane==='history'?'search_history':'memory_search',...input})
      const ms=performance.now()-started, raw=lane==='discover'?response.coverage.supplementary:lane==='memory'?response.experiences:response.supplementary
      rows.push({name,lane,pass,ms,responseBytes:Buffer.byteLength(JSON.stringify(response)),maxRss:process.resourceUsage().maxRSS,heapUsed:process.memoryUsage().heapUsed,
        supplementaryTotal:lane==='discover'?response.coverage.supplementaryTotal:lane==='memory'?response.historyPage.supplementaryTotal:response.supplementaryTotal,
        partialReturned:raw.filter(row=>row.match?.extent==='partial-terms').length})
    }
    console.log(JSON.stringify(rows))
  } finally { await service.dispose() }
} else if (mode === 'seed-partial') {
  const [source, directory] = args
  const { PersonalAgentService } = await import(new URL(`file://${source}/lib/service.js`))
  const { resolveConfig } = await import(new URL(`file://${source}/lib/config.js`))
  const service = new PersonalAgentService(resolveConfig({ dataDir:path.join(directory,'data'), codexHome:path.join(directory,'codex'),
    historySyncEnabled:false, historyStartupSyncEnabled:false, historyPeriodicSyncEnabled:false, memoryExtractionEnabled:false, cleanupEnabled:false, backupEnabled:false }, {}))
  try {
    await service.initialize()
    const session=service.ledger.upsertSession({system:'dsh',externalId:'r027-partial-resource-session',cwd:path.join(directory,'workspace'),
      sourceKind:'session',durability:'durable',nativeStatus:'idle'})
    const inserted=[]
    service.database.transaction(()=>{
      for(let i=0;i<200;i++){
        const text=i===0?'reconnect 恢复队列 routing rule: the adopted policy retries the request after its original timeout.':`reconnect 恢复队列 routing source note ${i}.`
        const row=service.ledger.history.stage({sessionRefId:session.sessionRefId,sourceSystem:'dsh',sourceUri:'synthetic://r027-partial-resource',
          sourceLocator:`seq:${i+1}`,sourceIdentity:'r027-partial-resource-v1',authorRole:'user',normalizedPayload:{seq:i+1},
          occurredAt:new Date(Date.UTC(2026,8,1,0,i)).toISOString(),text})
        inserted.push(row.messageId)
      }
      service.ledger.history.complete(session.sessionRefId,'R-027 synthetic sources')
    })
    assert(inserted.length===200)
    console.log(JSON.stringify({partialSources:inserted.length,sessionRefId:session.sessionRefId}))
  } finally { await service.dispose() }
} else if (mode === 'tail-sample') {
  const [source] = args
  const messages=Array.from({length:2000},(_,i)=>({id:'r027-tail-'+String(i).padStart(4,'0'),role:i%2?'assistant':'user',ownership:['unprocessed','unresolved','no-task'][i%3],
    createdAt:'2026-10-01T00:00:00Z',text:i===1999?'alpha bravo gamma: final adopted rule.':i%10===0?`alpha ${'context '.repeat(120)} bravo ${'reference '.repeat(120)} gamma.`:i%2===0?`alpha ${'context '.repeat(20)} bravo.`:`bravo ${'reference '.repeat(20)} gamma.`}))
  const f=await createFixture({synthetic:true,datasetId:'r027-raw-tail-v1',families:[{id:'raw-tail',sessions:[{id:'raw-tail-session',title:'Unassigned notes',sourceSystem:'dsh',messages}],sessionTasks:[],memories:[]}]},{source,coldBodies:true})
  try {
    const rows=[]
    for(const name of ['competition','single','deep'])for(const lane of ['history','discover']){
      const query=name==='single'?'alpha':'alpha bravo gamma missingclue'
      const input={query,objective:'Continue the original adopted rule',offset:name==='deep'?1000:0,limit:20}
      global.gc?.();const before=process.memoryUsage(),started=performance.now()
      const response=lane==='history'?f.service.ledger.history.list({...input,rawSearch:true,_matchPreviews:true}):await f.service.readQuery('discover',input)
      const ms=performance.now()-started;global.gc?.()
      const raw=lane==='history'?response.supplementary:response.coverage.supplementary,total=lane==='history'?response.supplementaryTotal:response.coverage.supplementaryTotal
      rows.push({name,lane,ms,before,after:process.memoryUsage(),maxRss:process.resourceUsage().maxRSS,responseBytes:Buffer.byteLength(JSON.stringify(response)),total,returned:raw.length,partialReturned:raw.filter(row=>row.match?.extent==='partial-terms').length})
    }
    console.log(JSON.stringify(rows))
  } finally { await f.close() }
} else {
  const [control,candidate,output]=args.map(value=>path.resolve(value)),tail=mode==='tail',repeats=tail?24:18,sizes=tail?[2000]:[1000,10000,50000]
  mkdirSync(output,{recursive:true})
  writeFileSync(path.join(output,'manifest.json'),JSON.stringify({sources:[control,candidate].map(sourceManifest),repeats,sizes,requests:tail?['competition','single','deep']:requests,
    tail,order:'AB/BA fresh process and SQLite copy; no additional owned CPU work',p95RatioLimit:1.1,
    timing:'Production query only, excluding fixture/seed setup, explicit cleanup and response serialization. Normal GC, worker transport and body reads retained; RSS includes setup.'},null,2)+'\n',{flag:'wx'})
  const root=mkdtempSync(path.join(os.tmpdir(),'r027-resources-')),rows=[]
  try {
    for(const size of sizes){
      const seed=path.join(root,'seed-'+size)
      if(!tail){
        mkdirSync(seed)
        const build=execFileSync(process.execPath,[path.join(control,'test/evaluation/scale-worker.js'),'build',seed,control,String(size)],{encoding:'utf8',timeout:240000})
        const db=new DatabaseSync(path.join(seed,'data/ledger.sqlite'))
        try{db.exec("UPDATE history_messages SET ownership=CASE source_order%3 WHEN 0 THEN 'unprocessed' WHEN 1 THEN 'unresolved' ELSE 'no-task' END WHERE (source_order-1)%5=0; DELETE FROM session_task_messages WHERE message_id IN (SELECT message_id FROM history_messages WHERE ownership<>'assigned'); PRAGMA wal_checkpoint(TRUNCATE)")}
        finally{db.close()}
        const added=execFileSync(process.execPath,[new URL(import.meta.url).pathname,'seed-partial',control,seed],{encoding:'utf8',timeout:240000})
        writeFileSync(path.join(output,'partial-seed-'+size+'.json'),added,{flag:'wx'})
        writeFileSync(path.join(output,'build-'+size+'.jsonl'),build,{flag:'wx'})
      }
      for(let repeat=0;repeat<repeats;repeat++)for(const version of repeat%2?['candidate','control']:['control','candidate']){
        const source=version==='control'?control:candidate,dir=path.join(root,`${size}-${repeat}-${version}`)
        if(!tail){mkdirSync(path.join(dir,'data'),{recursive:true});copyFileSync(path.join(seed,'data/ledger.sqlite'),path.join(dir,'data/ledger.sqlite'))}
        const raw=execFileSync(process.execPath,['--expose-gc',new URL(import.meta.url).pathname,tail?'tail-sample':'sample',source,...(tail?[]:[dir])],{encoding:'utf8',timeout:240000,maxBuffer:4*1024*1024})
        for(const row of JSON.parse(raw)){const value={size,repeat,version,...row};rows.push(value);appendFileSync(path.join(output,'samples.jsonl'),JSON.stringify(value)+'\n')}
        if(!tail)rmSync(dir,{recursive:true})
      }
      console.log('completed',size)
    }
  } finally { rmSync(root,{recursive:true,force:true}) }
  const summary=sizes.flatMap(size=>(tail?['history','discover']:['history','memory','discover']).map(lane=>{
    const data=Object.fromEntries(['control','candidate'].map(version=>{const group=rows.filter(row=>row.size===size&&row.lane===lane&&row.version===version);return[version,{observations:group.length,p50:quantile(group.map(row=>row.ms),.5),p95:quantile(group.map(row=>row.ms),.95),maxRss:Math.max(...group.map(row=>row.maxRss)),maxResponseBytes:Math.max(...group.map(row=>row.responseBytes)),partialReturned:group.reduce((n,row)=>n+row.partialReturned,0)}]}))
    return{size,lane,...data,ratio:data.candidate.p95/data.control.p95}
  }))
  writeFileSync(path.join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify(summary))
}
