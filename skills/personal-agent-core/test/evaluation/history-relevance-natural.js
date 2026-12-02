/** Paired natural-language history checks, preserving authored requests and source-family scoring. */
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, loadJson, sourceManifest } from './fixture.js'
import { observedIds } from './run.js'
import { scoreRetrieval, mean } from './score.js'
const [control,candidate,output]=process.argv.slice(2)
mkdirSync(output,{recursive:true})
const corpus=loadJson('corpus.json'),labels=loadJson('cases.json')
const visible={...corpus,families:corpus.families.filter(row=>row.split!=='holdout')}
const cases=labels.cases.filter(row=>row.split!=='holdout'&&row.kind==='search')
const manifest={sources:[control,candidate].map(root=>sourceManifest(root)),caseIds:cases.map(row=>row.id),repeats:3,archived:[false,true],limit:20,
  request:'Original authored natural-language query, no searchQuery replacement. Same source and gold as fixed corpus; no model.'}
writeFileSync(path.join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'})
const rows=[]
for(const archived of [false,true])for(let repeat=0;repeat<3;repeat++)for(const version of repeat%2?['candidate','control']:['control','candidate']){
  const source=version==='control'?control:candidate,f=await createFixture(visible,{source,coldBodies:archived})
  try{for(const item of cases)for(const lane of ['history','memory']){
    const filters={...item.filters}
    if(filters.projectId)filters.projectId=f.maps.projects.get(filters.projectId)
    let response,error
    try{response=await f.service.operate({action:lane==='history'?'search_history':'memory_search',query:item.query,...filters,asOf:item.asOf,limit:20})}
    catch(failure){error={message:failure.message,code:failure.code}}
    const scores=scoreRetrieval(item,response?observedIds(lane,response,f):{})
    const row={version,archived,repeat,id:item.id,familyId:item.familyId,lane,...scores,error,
      taskIds:response?(lane==='history'?response.results:response.sessionTasks).map(row=>row.id):[],total:response?.total??response?.historyPage?.total}
    rows.push(row);appendFileSync(path.join(output,'natural.jsonl'),JSON.stringify(row)+'\n')
  }}finally{await f.close()}
}
const map=new Map(rows.filter(row=>row.version==='control').map(row=>[[row.archived,row.repeat,row.id,row.lane].join('/'),row]))
const changes=rows.filter(row=>row.version==='candidate').map(row=>{const before=map.get([row.archived,row.repeat,row.id,row.lane].join('/'));return{id:row.id,lane:row.lane,delta:row.taskRecall===null?null:row.taskRecall-before.taskRecall,mrrDelta:row.taskMrr===null?null:row.taskMrr-before.taskMrr,totalDelta:row.total-before.total}})
const summary={observations:rows.length,errors:rows.filter(row=>row.error).length,recallChanges:changes.filter(row=>row.delta!==null&&row.delta!==0),mrrChanges:changes.filter(row=>row.mrrDelta!==null&&row.mrrDelta!==0),
  mean:Object.fromEntries(['control','candidate'].map(version=>[version,mean(rows.filter(row=>row.version===version&&row.taskRecall!==null).map(row=>row.taskRecall))])),changedSets:changes.filter(row=>row.totalDelta!==0).length}
writeFileSync(path.join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'})
console.log(JSON.stringify({observations:summary.observations,errors:summary.errors,means:summary.mean,changedSets:summary.changedSets,recallDifferences:summary.recallChanges.length,mrrDifferences:summary.mrrChanges.length}))
