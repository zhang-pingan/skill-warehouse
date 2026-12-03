/** Report caller-weight benefits and every model/resource protection without hiding failed attempts. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { quantile } from './score.js'
const root=path.resolve(process.argv[2])
const json=file=>JSON.parse(readFileSync(path.join(root,file),'utf8'))
const lines=file=>readFileSync(path.join(root,file),'utf8').trim().split('\n').map(JSON.parse)
const save=(file,value)=>writeFileSync(path.join(root,file),JSON.stringify(value,null,2)+'\n')
const models={}
for(const directory of ['model-weights','model-regression']){
  const rows=lines(directory+(directory==='model-weights'?'/rescored.jsonl':'/model.jsonl'))
  models[directory]=Object.fromEntries(['control','candidate'].map(version=>{
    const selected=rows.filter(row=>row.version===version)
    const measurements=selected.flatMap(row=>directory==='model-weights'?[row.inference].filter(Boolean):row.attempts?.map(attempt=>attempt.inference??attempt.measurement).filter(Boolean)??row.measurements??[])
    const value={runs:selected.length,success:selected.reduce((n,row)=>n+row.success,0),errors:selected.filter(row=>row.error).length,
      calls:measurements.length,firstRead:selected.reduce((n,row)=>n+(row.direct??0),0),usageComplete:measurements.every(row=>row.usageComplete),
      inputTokens:measurements.reduce((n,row)=>n+(row.usage?.inputTokens??0),0),outputTokens:measurements.reduce((n,row)=>n+(row.usage?.outputTokens??0),0),
      cacheReadTokens:measurements.reduce((n,row)=>n+(row.usage?.cacheReadTokens??0),0),totalTokens:measurements.reduce((n,row)=>n+(row.usage?.totalTokens??0),0),
      p50:quantile(selected.map(row=>row.ms),.5),p95:quantile(selected.map(row=>row.ms),.95)}
    return[version,value]
  }))
  models[directory].totalTokenRatio=models[directory].candidate.totalTokens/models[directory].control.totalTokens
}
const scale=json('scale/summary.json'),registered=json('registered/registered-tools.json'),protocol=json('protocol.json')
const longRows=json('long-task/long-task.json')
const longTask=Object.fromEntries(['control','candidate'].map(version=>{const selected=longRows.filter(row=>row.version===version);return[version,{pairs:selected.length,p95:quantile(selected.map(row=>row.ms),.95),maxRss:Math.max(...selected.map(row=>row.maxRss))}]}))
longTask.p95Ratio=longTask.candidate.p95/longTask.control.p95
const result={id:'R-023',variant:'caller-query-weights',sourceSha256:protocol.sources[1].sha256,controlSha256:protocol.sources[0].sha256,
  explore:json('explore/comparison.json'),confirmation:json('confirm/comparison.json'),fixed:json('fixed-comparison.json'),natural:json('natural/summary.json'),
  threadComparisons:json('thread.json').comparisons,models,scale,longTask,registered:registered.ready.queryWeightVerified,
  limits:'Synthetic shared templates and small model samples. Model generation uses actual parameter schemas and original user requests with fixed queries, not a full autonomous main-session rollout. Manual-weight ranking probes are separate from model judgment. Provider usage/caching varies.'}
result.gates={ranking:result.explore.passed&&result.confirmation.passed,fixed:result.fixed.observedIdsEqual&&result.fixed.errors===0,
  natural:result.natural.errors===0&&result.natural.recallChanges.length===0&&result.natural.mrrChanges.length===0,
  resources:scale.every(row=>row.ratio<=1.10)&&longTask.p95Ratio<=1.10,modelBenefit:models['model-weights'].candidate.success>models['model-weights'].control.success,
  modelProtection:models['model-regression'].candidate.success>=models['model-regression'].control.success,
  tokens:Object.values(models).every(row=>row.totalTokenRatio<=1.10&&row.candidate.usageComplete&&row.control.usageComplete),
  errors:Object.values(models).every(row=>row.candidate.errors===0&&row.control.errors===0),integration:result.registered&&result.threadComparisons===620&&longRows.every(row=>row.firstEvidence===row.expectedEvidence&&row.counts.ftsScans===1&&row.counts.ftsRows===2000&&row.counts.sourceReads===0)}
result.passed=Object.values(result.gates).every(Boolean)
save('summary.json',result)
console.log(JSON.stringify({gates:result.gates,passed:result.passed,models,maxP95Ratio:Math.max(...scale.map(row=>row.ratio))}))
