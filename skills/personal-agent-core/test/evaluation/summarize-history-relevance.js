/** Compare recorded R-022 stages and fixed metrics without discarding errors or repeats. */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { mean, familyInterval } from './score.js'
const root=path.resolve(process.argv[2])
const read=name=>readFileSync(path.join(root,name),'utf8').trim().split('\n').map(JSON.parse)
const key=row=>[row.id,row.archived,row.repeat,row.lane,row.limit].join('/')
const control=read('control.jsonl'),controlMap=new Map(control.map(row=>[key(row),row]))
const stages=[]
for(const stage of ['expression','locality','topics','final','applied','release']) {
 const rows=read(stage+'.jsonl')
 const changedSets=[],changedCounts=[]
 for(const row of rows.filter(row=>row.limit===50&&row.kind!=='topic')) {
  const before=controlMap.get(key(row))
  if(JSON.stringify([...row.ids].sort())!==JSON.stringify([...before.ids].sort()))changedSets.push(key(row))
  const total=value=>value.response.total??value.response.historyPage?.total??value.response.coverage.lanes?.matches?.total
  if(total(row)!==total(before)&&row.lane!=='discover')changedCounts.push(key(row))
 }
 const ranking=rows.filter(row=>row.lane==='history'&&row.limit===20&&row.kind!=='topic').map(row=>({...row,delta:row.rr-controlMap.get(key(row)).rr}))
 stages.push({stage,rankingGain:familyInterval(ranking,'delta'),changedSets,changedCounts,errors:rows.filter(row=>row.error).length})
}
const confirmControl=read('confirmation-control.jsonl'),confirmFinal=read('confirmation-release.jsonl'),confirmMap=new Map(confirmControl.map(row=>[key(row),row]))
const confirmation={ranking:familyInterval(confirmFinal.filter(row=>row.lane==='history'&&row.limit===20&&row.kind!=='topic').map(row=>({...row,delta:row.rr-confirmMap.get(key(row)).rr})),'delta'),
 topicRecall:familyInterval(confirmFinal.filter(row=>row.lane==='history'&&row.limit===20&&row.kind==='topic').map(row=>({...row,delta:row.recall-confirmMap.get(key(row)).recall})),'delta')}
const fixedControl=read('fixed-control/retrieval.jsonl'),fixed=read('fixed-release/retrieval.jsonl')
const fixedMetrics={}
for(const lane of ['history','memory','discovery'])for(const metric of ['taskRecall','taskMrr','evidenceRecall','memoryRecall']){
 const pairs=fixed.map((row,i)=>[fixedControl[i],row]).filter(([before,after])=>after.lane===lane&&before[metric]!==null&&after[metric]!==null)
 if(!pairs.length)continue
 fixedMetrics[lane+'/'+metric]={control:mean(pairs.map(([row])=>row[metric])),candidate:mean(pairs.map(([,row])=>row[metric])),
  improved:pairs.filter(([a,b])=>b[metric]>a[metric]).length,decreased:pairs.filter(([a,b])=>b[metric]<a[metric]).length}
}
const subgroup = {}
for(const lane of ['history','memory','discovery'])for(const category of new Set(fixed.map(row=>row.category))){
 const pairs=fixed.map((row,i)=>[fixedControl[i],row]).filter(([,after])=>after.lane===lane&&after.category===category&&after.taskMrr!==null)
 subgroup[lane+'/'+category]={control:mean(pairs.map(([row])=>row.taskMrr)),candidate:mean(pairs.map(([,row])=>row.taskMrr)),cases:[...new Set(pairs.filter(([a,b])=>a.taskMrr!==b.taskMrr).map(([,row])=>row.caseId))]}
}
const summary={stages,confirmation,fixed:{observations:[fixedControl.length,fixed.length],errors:[fixedControl.filter(row=>row.error).length,fixed.filter(row=>row.error).length],metrics:fixedMetrics,subgroups:subgroup},
 limits:'Synthetic shared templates; family intervals are descriptive. No claim of broad end-to-end quality or lifecycle gains.'}
writeFileSync(path.join(root,'comparison.json'),JSON.stringify(summary,null,2)+'\n')
console.log(JSON.stringify(summary))
