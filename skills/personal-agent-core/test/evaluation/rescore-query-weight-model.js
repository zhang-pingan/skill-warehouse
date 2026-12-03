/** Replay schema-valid search arguments rejected by the initial probe without new model calls. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, loadJson } from './fixture.js'
import { queryWeightCorpus } from './query-weight-run.js'
const directory=path.resolve(process.argv[2])
const manifest=JSON.parse(readFileSync(path.join(directory,'manifest.json'),'utf8'))
const rows=readFileSync(path.join(directory,'model.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
const data=queryWeightCorpus('confirm');data.corpus.families=data.corpus.families.slice(0,4)
const variants=await Promise.all(manifest.sources.map(async (_,i)=>{
  const source=i===0?process.argv[3]:process.argv[4]
  return[await createFixture(data.corpus,{source}),await createFixture(loadJson('corpus.json'),{source})]
}))
const corrections=[]
try{
  for(const row of rows.filter(row=>row.error?.code==='ERR_ASSERTION'&&(row.request?.sort==='relevance'||row.request?.constraints))){
    assert(Object.keys(row.request).every(key=>['action','query','queryWeights','sort','constraints'].includes(key)))
    assert(row.request.sort===undefined||row.request.sort==='relevance')
    assert(row.request.constraints===undefined||Array.isArray(row.request.constraints)&&row.request.constraints.every(value=>typeof value==='string'))
    const f=variants[row.version==='control'?0:1][Number(row.kind==='counterexample')]
    const item=data.cases.find(item=>item.id===row.id)
    const response=await f.service.operate({...row.request,projectId:item?f.maps.projects.get(item.projectId):undefined,limit:1})
    const first=response.results[0],sourceRead=first?.matches[0]?await f.service.operate({action:'memory_get',sessionTaskId:first.id,evidenceId:first.matches[0].evidenceId,contextLimit:0}):null
    corrections.push({version:row.version,repeat:row.repeat,id:row.id,originalError:row.error,reason:'sort=relevance and constraints are declared by the real tool schema; constraints do not alter search matching. Deterministic replay of original model request, no inference rerun.'})
    row.harnessCorrection=row.error;delete row.error;row.response=response;row.sourceRead=sourceRead;row.success=Number(first?.id===(item?.target??'task-008-a')&&typeof sourceRead?.content==='string')
  }
}finally{for(const group of variants)for(const f of group)await f.close()}
writeFileSync(path.join(directory,'harness-corrections.json'),JSON.stringify(corrections,null,2)+'\n')
writeFileSync(path.join(directory,'rescored.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
console.log(JSON.stringify({corrections:corrections.length,modelCallsAdded:0}))
