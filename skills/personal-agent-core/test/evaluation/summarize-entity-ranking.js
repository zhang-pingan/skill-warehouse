/** Combine the fixed entity-ranking quality, model, resource and registered-tool evidence. */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const root=path.resolve(process.argv[2]??'')
if(!process.argv[2])throw new Error('Usage: node test/evaluation/summarize-entity-ranking.js /result-directory')
const read=file=>JSON.parse(readFileSync(path.join(root,file),'utf8'))
const explore=read('explore/summary.json'),confirm=read('confirm/summary.json'),model=read('model/summary.json'),resources=read('resources/summary.json')
const registered=read('registered-tools/registered-tools.json'),fixedResources=read('fixed-resources/summary.json'),check=readFileSync(path.join(root,'candidate-check.log'),'utf8')
const manifests=['explore/manifest.json','confirm/manifest.json','model/manifest.json'].map(read)
const control=manifests[0].sources.control.sha256,candidate=manifests[0].sources.candidate.sha256
const sourceConsistent=manifests.every(manifest=>manifest.sources.control.sha256===control&&manifest.sources.candidate.sha256===candidate)
const gates={explore:explore.passed,confirm:confirm.passed,modelQuality:model.gates.quality,modelTokens:model.gates.tokens,
 modelUsage:model.gates.usageComplete,resourceP95:resources.passed,fixedResourceP95:fixedResources.passed,registeredTools:registered.ready?.entityRankingVerified===true&&!registered.error,
 checks:/ℹ fail 0(?:\r?\n)/u.test(check),sourceConsistent}
const result={id:'R-031',control:'R-028',controlSourceSha256:control,candidateSourceSha256:candidate,
 quality:{explore,confirm},model,resources,fixedResources,gates,passed:Object.values(gates).every(Boolean),
 checks:Number(check.match(/ℹ tests (\d+)/u)?.[1]),
 limits:['Synthetic names and distractor templates; bootstrap intervals describe this suite.',
 'The model probe selects from one actual first entity batch and may read at most three returned source objects. It does not test autonomous query reformulation.',
 'Entity pagination remains unchanged. Full main-session, worker, extraction and recovery metrics retain their prior source identities.']}
writeFileSync(path.join(root,'summary.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'})
console.log(JSON.stringify({id:result.id,passed:result.passed,gates,checks:result.checks}))
