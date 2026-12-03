/** Aggregate R-026 outcomes with exact source identities and all resource failures retained. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
const root=path.resolve(process.argv[2]),json=name=>JSON.parse(readFileSync(path.join(root,name),'utf8'))
const source=json('source-candidate.json'),model=json('model-final/summary.json'),scale=json('scale/summary.json'),tail=json('tail-isolated/summary.json')
const result={id:'R-026',source,explore:json('explore/optimized-summary.json'),confirmation:json('confirm/optimized-summary.json'),
 stepA:json('explore/candidate-a-summary.json'),fixed:json('fixed-comparison-final.json'),natural:json('natural-final/summary.json'),
 model,scale,tail,threadComparisons:json('thread-optimized.json').comparisons,
 registered:json('registered-final/registered-tools.json').ready?.rawRelevanceVerified,
 responseEquivalence:json('optimization-equivalence.json'),candidateCheck:'check-optimized.log',
 limits:'Template-related synthetic sources and bounded native-model source reads. No full main-session answer, worker/extraction or lifecycle claim. Initial source/timing-invalid runs are diagnostic only; original failures and corrections retained.'}
const modelSource=json('model-final/manifest.json').sources[1].sha256
assert.equal(modelSource,source.source.sha256,'Model source identity mismatch')
assert.equal(json('scale/manifest.json').sources[1].sha256,source.source.sha256,'Scale source identity mismatch')
assert.equal(json('tail-isolated/manifest.json').sources[1].sha256,source.source.sha256,'Tail source identity mismatch')
const check=readFileSync(path.join(root,'check-optimized.log'),'utf8')
result.gates={ranking:result.explore.passed&&result.confirmation.passed,
 snippet:result.confirmation.candidateSnippetAnswer>result.confirmation.controlSnippetAnswer,
 membership:result.explore.membershipAndTotalsEqual&&result.confirmation.membershipAndTotalsEqual,
 responseEquivalence:result.responseEquivalence.equal&&result.responseEquivalence.comparisons===10368,
 fixed:result.fixed.differences===0,natural:result.natural.errors===0&&result.natural.changedSets===0&&result.natural.recallChanges.length===0&&result.natural.mrrChanges.length===0,
 model: model.groups.candidate.success>=model.groups.control.success&&model.groups.candidate.safe===24&&model.groups.candidate.errors===0,
 tokens:model.tokenRatio<=1.1&&model.groups.candidate.usageComplete&&model.groups.control.usageComplete,
 resources:[...scale.filter(row=>row.lane!=='memory-only'),...tail].every(row=>row.ratio<=1.1),
 integration:!!result.registered&&result.threadComparisons===620,
 behavior:/pass 555\b/u.test(check)&&/fail 0\b/u.test(check)}
result.passed=Object.values(result.gates).every(Boolean)
result.negativeControl=scale.filter(row=>row.lane==='memory-only')
result.applied=false
const application=path.join(root,'application/application.json')
if(existsSync(application)){
 const current=JSON.parse(readFileSync(application,'utf8'))
 if(current.applied&&current.sourceSha256===source.source.sha256){result.applied=true;result.application='application/application.json'}
}
writeFileSync(path.join(root,'summary.json'),JSON.stringify(result,null,2)+'\n')
console.log(JSON.stringify({id:result.id,gates:result.gates,passed:result.passed,applied:result.applied,model,maxAffectedScaleRatio:Math.max(...scale.filter(row=>row.lane!=='memory-only').map(row=>row.ratio)),negativeControl:result.negativeControl,tail}))
