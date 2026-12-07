/** Measure unchanged history/discovery and no-entity memory queries in fresh paired processes. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, sourceManifest, loadJson } from './fixture.js'
import { requestFor, observedIds } from './run.js'
import { quantile } from './score.js'

const [mode,...args]=process.argv.slice(2)
if(mode==='sample'){
 const[source]=args,corpus=loadJson('corpus.json'),labels=loadJson('cases.json')
 const selected=labels.cases.filter(row=>row.split==='explore'&&row.kind==='search').slice(0,12)
 const f=await createFixture({...corpus,families:corpus.families.filter(row=>row.split==='explore')},{source})
 try{
  const rows=[]
  for(const item of selected)for(const lane of['history','memory','discover']){
   const args={...requestFor(item,f),limit:20,objective:item.query},started=performance.now()
   const value=lane==='discover'?await f.service.readQuery('discover',args):await f.service.operate({...args,action:lane==='history'?'search_history':'memory_search'})
   rows.push({id:item.id,lane,ms:performance.now()-started,observed:observedIds(lane==='discover'?'discovery':lane,value,f),responseBytes:Buffer.byteLength(JSON.stringify(value))})
  }
  console.log(JSON.stringify(rows))
 }finally{await f.close()}
}else{
 const control=path.resolve(mode),candidate=path.resolve(args[0]),output=path.resolve(args[1]),rows=[],repeats=12
 mkdirSync(output,{recursive:true})
 const manifest={sources:[control,candidate].map(sourceManifest),repeats,queries:'first 12 explore search cases in frozen cases.json',lanes:['history','memory','discover'],
  clock:'read-query round trip only, excludes setup/serialization; fixed AB/BA fresh processes, all samples retained'}
 writeFileSync(path.join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'})
 for(let repeat=0;repeat<repeats;repeat++)for(const version of repeat%2?['candidate','control']:['control','candidate']){
  const raw=execFileSync(process.execPath,[import.meta.filename,'sample',version==='control'?control:candidate],{encoding:'utf8',timeout:120000})
  for(const value of JSON.parse(raw)){const row={version,repeat,...value};rows.push(row);appendFileSync(path.join(output,'runs.jsonl'),JSON.stringify(row)+'\n')}
 }
 for(const row of rows.filter(row=>row.version==='control')){
  const other=rows.find(item=>item.version==='candidate'&&item.repeat===row.repeat&&item.id===row.id&&item.lane===row.lane)
  assert.deepEqual(row.observed,other.observed)
 }
 const lanes=manifest.lanes.map(lane=>{
  const values=Object.fromEntries(['control','candidate'].map(version=>{const ms=rows.filter(row=>row.version===version&&row.lane===lane).map(row=>row.ms);return[version,{p50Ms:quantile(ms,.5),p95Ms:quantile(ms,.95)}]}))
  return{lane,...values,p95Change:values.candidate.p95Ms/values.control.p95Ms-1}
 })
 const summary={lanes,observations:rows.length,equalIdentityResults:true,passed:lanes.every(row=>row.p95Change<=.1)}
 for(const[index,source]of[control,candidate].entries())assert.equal(sourceManifest(source).sha256,manifest.sources[index].sha256)
 writeFileSync(path.join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'})
 console.log(JSON.stringify(summary))
}
