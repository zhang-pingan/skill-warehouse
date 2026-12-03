/** Fresh-process resource and scan counts for a single long task with distributed evidence. */
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, sourceManifest } from './fixture.js'
const [mode,source,output]=process.argv.slice(2)
if(mode==='child') {
  const messages=Array.from({length:2000},(_,i)=>({id:'long-m'+String(i).padStart(4,'0'),text:i===1999?'alpha bravo is the final rule.':`alpha ${'context '.repeat(i%10===0?250:20)}${i%2?'bravo':'entry'}`,role:'user',createdAt:'2026-10-01T00:00:00Z'}))
  const corpus={datasetId:'r023-weights-long-task-v1',synthetic:true,families:[{id:'long',sessions:[{id:'long-session',title:'Records',sourceSystem:'dsh',messages}],sessionTasks:[{id:'long-task',sessionId:'long-session',title:'Records',objective:'Maintain records',summary:'',status:'open',sourceMessageIds:messages.map(row=>row.id)}],memories:[]}]}
  const f=await createFixture(corpus,{source,coldBodies:true})
  try {
    global.gc?.()
    const before=process.memoryUsage()
    const counts={ftsScans:0,ftsRows:0,sourceReads:0,statements:0}
    const h=f.service.ledger.history,db=h.db
    h.db={prepare(sql){
      counts.statements++
      const statement=db.prepare(sql)
      if(sql==='SELECT rowid,evidence_id,text FROM evidence_fts')return { *iterate(){counts.ftsScans++;for(const row of statement.iterate()){counts.ftsRows++;yield row}} }
      if(sql.startsWith('SELECT source_text('))return {get(...args){counts.sourceReads++;return statement.get(...args)}}
      return statement
    }}
    const started=performance.now()
    const response=h.list({query:'alpha bravo',queryWeights:[{term:'alpha',weight:3}],rawSearch:true,_matchPreviews:true})
    const ms=performance.now()-started
    global.gc?.()
    const result={source:sourceManifest(source).sha256,messages:messages.length,ms,counts,before,after:process.memoryUsage(),maxRss:process.resourceUsage().maxRSS,responseBytes:Buffer.byteLength(JSON.stringify(response)),total:response.total,
      firstEvidence:response.records[0].matches[0].evidenceId,expectedEvidence:f.maps.messages.get('long-m1999'),relevance:response.records[0].relevance??null}
    console.log(JSON.stringify(result))
  }finally{await f.close()}
} else {
  // Parent args are control, candidate, output; children own fresh SQLite files and heaps.
  const control=mode,candidate=source,directory=output
  mkdirSync(directory,{recursive:true})
  const rows=[]
  for(let repeat=0;repeat<24;repeat++)for(const [version,root] of repeat%2?[['candidate',candidate],['control',control]]:[['control',control],['candidate',candidate]]){
    const child=spawnSync(process.execPath,['--expose-gc',import.meta.filename,'child',root],{encoding:'utf8',timeout:120000})
    if(child.status!==0)throw new Error(child.stderr||'Long task child failed')
    rows.push({version,repeat,...JSON.parse(child.stdout)})
  }
  writeFileSync(path.join(directory,'long-task.json'),JSON.stringify(rows,null,2)+'\n',{flag:'wx'})
  console.log(JSON.stringify(rows.map(({version,repeat,ms,counts,maxRss,responseBytes})=>({version,repeat,ms,counts,maxRss,responseBytes}))))
}
