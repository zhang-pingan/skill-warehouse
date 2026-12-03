/** Frozen caller-priority probes; hand-authored weights measure mechanics, not model judgment. */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, sourceManifest, digest } from './fixture.js'
import { mean, familyInterval } from './score.js'

const topics = {
  explore: [['白桦','时间','检查'],['atlas','status','deployment'],['苍鹭','规则','检查'],['basalt','format','delivery'],['红杉','配置','发布'],['elm','report','review'],['玉兰','记录','核对'],['copper','policy','revision'],['杜鹃','进度','验收'],['thyme','schedule','release'],['青松','说明','维护'],['hazel','setting','migration']],
  confirm: [['山茶','时间','回滚'],['opal','status','rollout'],['青竹','规则','检查'],['agate','format','transfer'],['云杉','配置','部署'],['ash','report','approval'],['晨星','记录','清理'],['teal','policy','update'],['冬青','进度','交付'],['fir','schedule','launch'],['海桐','说明','修订'],['onyx','setting','upgrade']],
}

export function queryWeightCorpus(split = 'explore') {
  const families = [], cases = []
  for (const [i, words] of topics[split].entries()) {
    const [theme, common, absent] = words, family = { id: `weights-${split}-${i}`, sessions: [], sessionTasks: [], memories: [] }
    for (const kind of ['theme', 'common', 'distributed', 'coverage', 'phrase', 'uniform']) {
      const projectId = family.id + '-' + kind, query = words.join(' ')
      const important = kind === 'common' ? common : theme, other = kind === 'common' ? theme : common
      const queryWeights = words.map(term => ({ term, weight: kind === 'uniform' ? 1 : term === important ? 3 : 1 }))
      let target
      for (let j = 0; j < 25; j++) {
        const correct = j === 0, id = `${projectId}-${correct ? 'target' : 'noise-' + j}`
        const text = correct ? kind === 'coverage' ? `${theme} ${common}` : kind === 'phrase' ? query : important : other
        const bodies = correct && kind === 'distributed' ? [important, 'Details', important.repeat(3)] : [text]
        const messages = bodies.map((text,k) => ({ id: id + '-m' + k, text, role: 'user', createdAt: correct && kind !== 'uniform' ? '2026-08-01T00:00:00Z' : '2026-10-01T00:00:00Z' }))
        family.sessions.push({ id, title: 'Operations', projectId, sourceSystem: i % 2 ? 'codex' : 'dsh', messages })
        family.sessionTasks.push({ id, sessionId: id, title: correct && kind === 'phrase' ? query : 'Operations', objective: 'Maintain records', summary: '', status: 'open', sourceMessageIds: messages.map(row => row.id) })
        if (correct) target = id
      }
      cases.push({ id: projectId, familyId: family.id, kind, query, queryWeights, target, projectId })
    }
    families.push(family)
  }
  return { corpus: { synthetic: true, datasetId: 'query-weights-' + split, families }, cases }
}

async function run(source, output, label, split) {
  mkdirSync(output, { recursive: true })
  const data = queryWeightCorpus(split)
  const manifest = { label, split, source: sourceManifest(source), datasetSha256: digest(JSON.stringify(data)), cases: data.cases,
    repeats: 3, archived: [false, true], limits: [1,10,20,50], lanes: ['history','memory','discover'],
    primary: 'Family-paired MRR@20 for theme, common and distributed cases; manual caller weights, not autonomous model quality.' }
  writeFileSync(path.join(output,label+'-manifest.json'), JSON.stringify(manifest,null,2)+'\n', { flag:'wx' })
  for (const archived of [false,true]) for (let repeat=0;repeat<3;repeat++) {
    const f=await createFixture(data.corpus,{source,coldBodies:archived})
    try { for (const item of data.cases) {
      const request={query:item.query,objective:'Continue operations',projectId:f.maps.projects.get(item.projectId),...(label==='candidate'?{queryWeights:item.queryWeights}:{})}
      const all=await f.service.operate({action:'search_history',...request,limit:100})
      const matchSet=all.results.map(row=>({id:row.id,matchedTerms:row.matchedTerms,missingTerms:row.missingTerms,matchCount:row.matchCount,evidence:row.matches.map(hit=>hit.evidenceId)})).sort((a,b)=>a.id.localeCompare(b.id))
      for (const limit of [1,10,20,50]) for (const lane of ['history','memory','discover']) {
        const response=lane==='discover'?await f.service.readQuery('discover',{...request,limit}):await f.service.operate({action:lane==='history'?'search_history':'memory_search',...request,limit})
        const records=lane==='discover'?response.candidates:lane==='history'?response.results:response.sessionTasks
        const ids=records.map(row=>row.sessionTaskId??row.id), rank=ids.indexOf(item.target)+1
        appendFileSync(path.join(output,label+'.jsonl'),JSON.stringify({id:item.id,familyId:item.familyId,kind:item.kind,archived,repeat,lane,limit,ids,rr:rank?1/rank:0,total:all.total,matchSet})+'\n')
      }
      const recent=await f.service.operate({action:'search_history',...request,sort:'recent',limit:100})
      appendFileSync(path.join(output,label+'-recent.jsonl'),JSON.stringify({id:item.id,archived,repeat,ids:recent.results.map(row=>row.id)})+'\n')
    }} finally {await f.close()}
  }
  assert.equal(sourceManifest(source).sha256,manifest.source.sha256)
}

function compare(output) {
  const read=file=>readFileSync(path.join(output,file),'utf8').trim().split('\n').map(JSON.parse)
  const a=read('control.jsonl'),b=read('candidate.jsonl')
  assert.equal(a.length,b.length)
  const pairs=b.map((row,i)=>{
    const before=a[i]
    for(const key of ['id','archived','repeat','lane','limit','total'])assert.equal(before[key],row[key])
    assert.deepEqual(before.matchSet,row.matchSet)
    if(['coverage','phrase','uniform'].includes(row.kind))assert(row.rr>=before.rr)
    return {...row,gain:row.rr-before.rr,before:before.rr}
  })
  assert.deepEqual(read('control-recent.jsonl'),read('candidate-recent.jsonl'))
  const primary=pairs.filter(row=>['theme','common','distributed'].includes(row.kind)&&row.lane==='history'&&row.limit===20)
  const gain=familyInterval(primary,'gain')
  const result={pairs:pairs.length,controlMrr:mean(primary.map(row=>row.before)),candidateMrr:mean(primary.map(row=>row.rr)),gain,
    matchSetsEqual:true,recentEqual:true,guardRegressions:0,passed:gain.value>=.05&&gain.low>0}
  writeFileSync(path.join(output,'comparison.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'})
  console.log(JSON.stringify(result))
}
if(process.argv[1]===import.meta.filename){const [mode,...args]=process.argv.slice(2);if(mode==='compare')compare(args[0]);else await run(path.resolve(mode),path.resolve(args[0]),args[1],args[2]??'explore')}
