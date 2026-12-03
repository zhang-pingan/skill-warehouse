/** Check identical measured raw-source model inputs and read results after local resource changes. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, sourceManifest } from './fixture.js'
import { rawRelevanceCorpus } from './raw-relevance-run.js'
const[source,modelDirectory,output]=process.argv.slice(2)
const manifest=JSON.parse(readFileSync(path.join(modelDirectory,'manifest.json'),'utf8'))
const rows=readFileSync(path.join(modelDirectory,'model.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(row=>row.version==='candidate')
const data=rawRelevanceCorpus('confirm');data.corpus.families=data.corpus.families.slice(0,4)
const f=await createFixture(data.corpus,{source}),results=[]
const canonical=value=>JSON.parse(JSON.stringify(value,(key,item)=>key==='routeDecisionId'?'<route-decision>':item).replace(/project_[a-f0-9]+/gu,'<project>'))
try{
 for(const row of rows){
  const item=data.cases.find(item=>item.id===row.id),args={action:row.action,query:item.query,projectId:f.maps.projects.get(item.projectId),limit:1,
   ...(['route','execute'].includes(row.action)?{objective:'Continue '+item.query,intent:'continue'}:{})}
  const response=await f.service.operate(args)
  assert.deepEqual(canonical(response),canonical(row.toolResult))
  let reads=0
  for(const attempt of row.attempts){if(!attempt.read)continue;const read=await f.service.operate({...attempt.request,projectId:args.projectId});assert.deepEqual(canonical(read),canonical(attempt.read));reads++}
  results.push({id:row.id,repeat:row.repeat,action:row.action,reads})
 }
}finally{await f.close()}
writeFileSync(output,JSON.stringify({source:sourceManifest(source),modelSource:manifest.sources[1].sha256,comparisons:results.length,reads:results.reduce((n,row)=>n+row.reads,0),modelInputsAndSourceResponsesEqual:true,results,
 normalization:'Fixture-generated project IDs and per-request routeDecisionId only; all source IDs, ordering, explanations, decisions and read contents compared.',
 scope:'No new model calls; original model measurements keep their measured source identity. Final-source inputs and actual follow-up responses match.'},null,2)+'\n',{flag:'wx'})
