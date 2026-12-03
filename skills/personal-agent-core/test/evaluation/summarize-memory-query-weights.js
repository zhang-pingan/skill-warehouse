/** Aggregate all registered R-024 outcomes, including costs, failures and unchanged query paths. */
import {readFileSync,writeFileSync} from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import {quantile} from './score.js'
const root=path.resolve(process.argv[2]),json=file=>JSON.parse(readFileSync(path.join(root,file),'utf8'))
const rows=readFileSync(path.join(root,'model-weights/model.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
const model=Object.fromEntries(['control','candidate'].map(version=>{
 const group=rows.filter(row=>row.version===version),measurements=group.map(row=>row.inference).filter(Boolean)
 return[version,{runs:group.length,success:group.reduce((n,row)=>n+row.success,0),errors:group.filter(row=>row.error).length,calls:measurements.length,
  usageComplete:group.every(row=>row.inference?.usageComplete),weightsProvided:group.filter(row=>row.request?.queryWeights?.length).length,
  inputTokens:measurements.reduce((n,row)=>n+(row.usage?.inputTokens??0),0),outputTokens:measurements.reduce((n,row)=>n+(row.usage?.outputTokens??0),0),cacheReadTokens:measurements.reduce((n,row)=>n+(row.usage?.cacheReadTokens??0),0),totalTokens:measurements.reduce((n,row)=>n+(row.usage?.totalTokens??0),0),p50:quantile(group.map(row=>row.ms),.5),p95:quantile(group.map(row=>row.ms),.95),guardSuccess:group.filter(row=>['coverage','phrase'].includes(row.kind)).reduce((n,row)=>n+row.success,0)}]
}))
model.totalTokenRatio=model.candidate.totalTokens/model.control.totalTokens
const scale=json('scale-complete/summary.json'),registered=json('registered/registered-tools.json'),compat=json('compatibility.json'),source=json('source-candidate.json')
const result={id:'R-024',sourceSha256:source.source.sha256,controlSha256:source.control.sha256,explore:json('explore/summary.json'),confirmation:json('confirm/summary.json'),fixed:json('fixed-comparison.json'),natural:json('natural/summary.json'),compatibility:{comparisons:compat.comparisons,unweightedResponsesEqual:compat.unweightedResponsesEqual,weightedOtherLanesEqual:compat.weightedOtherLanesEqual,linkedPagesEqual:compat.linkedPagesEqual},threadComparisons:json('thread.json').comparisons,model,scale,registered:registered.ready?.memoryQueryWeightVerified,limits:'Small synthetic sources with shared templates and 24 model attempts per version. Manual-weight ranking and actual model-authored requests are separate. No full main-session QA, extraction, dispatch or lifecycle claim; shared desktop resource environment and provider/cache variability.'}
const check=readFileSync(path.join(root,'candidate-check-final.log'),'utf8')
result.gates={ranking:result.explore.passed&&result.confirmation.passed,fixed:result.fixed.observedIdsEqual&&result.fixed.recallEqual&&result.fixed.mrrEqual&&result.fixed.errors===0,
 natural:result.natural.errors===0&&result.natural.recallChanges.length===0&&result.natural.mrrChanges.length===0&&result.natural.changedSets===0,
 compatibility:compat.unweightedResponsesEqual&&compat.weightedOtherLanesEqual&&compat.linkedPagesEqual,
 modelBenefit:model.candidate.success>model.control.success,modelProtection:model.candidate.guardSuccess>=model.control.guardSuccess&&model.candidate.errors===0&&model.control.errors===0,
 tokens:model.totalTokenRatio<=1.10&&model.control.usageComplete&&model.candidate.usageComplete,resources:scale.every(row=>row.ratio<=1.10),integration:!!result.registered&&result.threadComparisons===620,checks:/pass 535\b/u.test(check)&&/fail 0\b/u.test(check)}
result.passed=Object.values(result.gates).every(Boolean)
writeFileSync(path.join(root,'summary.json'),JSON.stringify(result,null,2)+'\n')
console.log(JSON.stringify({...result,scale:undefined,explore:undefined,confirmation:undefined,natural:undefined,fixed:undefined,maxP95Ratio:Math.max(...scale.map(row=>row.ratio))}))
