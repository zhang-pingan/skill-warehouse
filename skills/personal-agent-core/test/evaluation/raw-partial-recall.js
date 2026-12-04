/** Fixed R-027 partial-source recall fixtures with labels kept outside searchable history. */
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, digest, sourceManifest } from './fixture.js'
import { compileHistorySearch } from '../../lib/fts.js'

const queries = {
  explore: [
    ['invoice','rounding','refund','settlement'], ['payment','currency','exchange','date'],
    ['warehouse','inventory','closing','variance'], ['archive','message','retention','policy'],
    ['shipper','package','dispatch','deadline'], ['contract','renewal','notice','period'],
    ['report','export','delimiter','encoding'], ['booking','cancellation','refund','window'],
    ['account','timezone','cutoff','invoice'], ['cache','expiry','token','retry'],
    ['purchase','approval','supplier','transfer'], ['subtitle','video','encoding','frame'],
  ],
  confirm: [
    ['billing','precision','credit','settlement'], ['expense','currency','paymentdate','refund'],
    ['warehouse','receiving','damage','claim'], ['archive','checkpoint','recovery','cursor'],
    ['carrier','parcel','handoff','deadline'], ['agreement','renewal','notice','window'],
    ['ledger','export','delimiter','checksum'], ['reservation','cancellation','refund','cutoff'],
    ['profile','timezone','invoice','statement'], ['cache','expiry','credential','retry'],
    ['purchase','approval','vendor','transfer'], ['video','subtitle','speaker','frame'],
  ],
}
const localized = {
  explore: {3:['费用','币种','支付日','退款'],5:['承运商','包裹','转交','时限'],6:['report','导出','分隔符','编码'],8:['账户','时区','截止日','发票'],10:['采购','审批','供应商','转账'],11:['subtitle','视频','编码','frame']},
  confirm: {1:['费用','币种','支付日','退款'],3:['归档','消息','保留','来源'],5:['承运商','包裹','转交','时限'],6:['ledger','导出','分隔符','校验和'],8:['账户','时区','截止日','发票'],11:['video','字幕','说话人','frame']},
}
const sampleDate = i => new Date(Date.UTC(2026, 7, 1 + i)).toISOString()

function mainFamily(split, index, words) {
  words = localized[split][index] ?? words
  const familyId = `r027-${split}-${index}`, messages = []
  const push = (id, text, day, role = 'user') => messages.push({ id, text, role, ownership: 'unresolved', createdAt: sampleDate(day) })
  const prefix = `source-${index}`
  const terms = words.slice(0,3)
  const query = words.join(' ')
  const targetToken = `ADOPTED_${split}_${index}`
  const targetLead = terms.some(term => /\p{Script=Han}/u.test(term)) ? terms.join('，') : terms.join(' ')
  push(`${prefix}-target`, `${targetLead} rule: ${targetToken} is the adopted decision and was confirmed by the user.`, 0)
  push(`${prefix}-hard-negative`, `${terms[0]}. ${'Unrelated archive notes. '.repeat(10)} ${terms[1]}. ${'General catalog text. '.repeat(10)} ${terms[2]} appears only as an index label.`, 28)
  for (let i = 0; i < 12; i++) {
    const pair = i % 3 === 0 ? [words[0], words[1]] : i % 3 === 1 ? [words[1], words[3]] : [words[0], words[3]]
    push(`${prefix}-two-term-${String(i).padStart(2,'0')}`, `Unrelated catalog mentions ${pair.join(' ')}. No rule was decided here.`, 10 + i)
  }
  if (index < 4) push(`${prefix}-strict-decoy`, `Complete ${words.join(' ')} catalogue index. It lists these terms but records no decision.`, 27)
  return { familyId, query, target: `${prefix}-target`, targetToken, messages, index, words, split }
}

export function rawPartialRecallCorpus(split = 'explore') {
  const families = [], cases = []
  for (const [index, words] of queries[split].entries()) {
    const main = mainFamily(split,index,words)
    const idFamily = `r027-${split}-${index}-id`, idQuery = main.query + ' CASE_2048'
    const idMessages = [
      { id: main.target + '-id', text: main.messages[0].text, role: 'user', ownership: 'no-task', createdAt: sampleDate(0) },
      { id: main.target + '-id-match', text: `${main.words.join(' ')} CASE_2048 verified source.`, role:'user',ownership:'no-task',createdAt:sampleDate(20) },
    ]
    families.push({ id:main.familyId, sessions:[{id:main.familyId+'-session',title:'Source notes',projectId:main.familyId,sourceSystem:index%2?'codex':'dsh',messages:main.messages}],sessionTasks:[],memories:[] })
    families.push({ id:idFamily,sessions:[{id:idFamily+'-session',title:'Identifier notes',projectId:idFamily,sourceSystem:'dsh',messages:idMessages}],sessionTasks:[],memories:[] })
    cases.push({ id:main.familyId, familyId:main.familyId, category:'partial-target', query:main.query, projectId:main.familyId,target:main.target,targetToken:main.targetToken, terms:main.words, hasStrict:index<4 })
    cases.push({ id:idFamily,familyId:idFamily,category:'identifier-guard',query:idQuery,projectId:idFamily,target:idMessages[0].id,targetToken:main.targetToken,terms:[...main.words,'CASE_2048'],hasStrict:false,strictTarget:idMessages[1].id })
    const twoFamily=`r027-${split}-${index}-two`, twoQuery=main.words.slice(0,2).join(' ')
    const twoMessages=[{id:`${twoFamily}-target`,text:`${main.words[0]} ${main.words[1]}: two-term strict source.`,role:'user',ownership:'no-task',createdAt:sampleDate(0)},
      {id:`${twoFamily}-one-term`,text:`Only ${main.words[0]} appears here.`,role:'user',ownership:'no-task',createdAt:sampleDate(25)}]
    families.push({id:twoFamily,sessions:[{id:twoFamily+'-session',title:'Two term notes',projectId:twoFamily,sourceSystem:'dsh',messages:twoMessages}],sessionTasks:[],memories:[]})
    cases.push({id:twoFamily,familyId:twoFamily,category:'two-term-guard',query:twoQuery,projectId:twoFamily,target:twoMessages[0].id,targetToken:'two-term strict source',terms:main.words.slice(0,2),hasStrict:true,excluded:twoMessages[1].id})
  }
  return { corpus:{synthetic:true,datasetId:`r027-partial-${split}`,families},cases }
}

/** Run baseline-only diagnostics before choosing the admission cutoff. */
export async function runPreflight(source, output, split='explore') {
  mkdirSync(output,{recursive:true})
  const data=rawPartialRecallCorpus(split),manifest={id:'R-027 preflight',source:sourceManifest(source),datasetSha256:digest(JSON.stringify(data)),split,caseCount:data.cases.length,
    frozenBeforeCandidate:true,thresholds:[2,'ceil(N/2)','ceil(2N/3)','N-1'],notes:'No candidate implementation or model run is used in preflight.'}
  writeFileSync(path.join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'})
  const results=[]
  for(const family of data.corpus.families){
    const f=await createFixture({synthetic:true,datasetId:family.id,families:[family]},{source})
    try{
      const cases=data.cases.filter(row=>row.familyId===family.id)
      for(const item of cases){
        const search=compileHistorySearch(item.query)
        const response=await f.service.operate({action:'search_history',query:item.query,projectId:f.maps.projects.get(item.projectId),limit:100})
        const strictIds=response.supplementary.map(row=>row.id)
        const candidates=[]
        for(const row of f.service.database.db.prepare(`SELECT m.*,s.system,s.external_id FROM history_messages m JOIN session_refs s USING(session_ref_id) WHERE m.session_ref_id=? ORDER BY m.occurred_at DESC,m.message_id`).all(f.maps.sessions.get(family.sessions[0].id))){
          const text=f.service.ledger.history.body(row),normalized=text.normalize('NFKC').toLocaleLowerCase(),matched=search.match(text)??[]
          const matchedFull=search.fullTerms.filter(term=>matched.includes(term)),n=search.fullTerms.length
          if(!matchedFull.length)continue
          const strict=search.matchesSupplementary(normalized,true)
          candidates.push({id:row.message_id,matchedFull,strict,ratio:matchedFull.length/n,fullTerms:n,target:row.message_id===item.target,hardNegative:row.message_id.endsWith('-hard-negative'),
            twoTermNoise:row.message_id.includes('-two-term-'),identifier:row.message_id.endsWith('-id')&&item.category==='identifier-guard'})
        }
        const row={id:item.id,category:item.category,query:item.query,terms:search.fullTerms,strictIds,target:item.target,targetInStrict:strictIds.includes(item.target),strictTotal:response.supplementaryTotal,
          simulated:Object.fromEntries(['2','half','twoThirds','oneMissing'].map(label=>{
            const eligible=candidates.filter(candidate=>{
              if(candidate.strict)return false
              if(label==='2')return candidate.matchedFull.length>=2
              if(label==='half')return candidate.matchedFull.length>=Math.max(2,Math.ceil(candidate.fullTerms/2))
              if(label==='twoThirds')return candidate.matchedFull.length>=Math.max(2,Math.ceil(candidate.fullTerms*2/3))
              return candidate.fullTerms>=3&&candidate.matchedFull.length>=candidate.fullTerms-1&&!candidate.identifier
            })
            return [label,{targetEligible:eligible.some(candidate=>candidate.target),hardNegativeEligible:eligible.filter(candidate=>candidate.hardNegative).length,noiseEligible:eligible.filter(candidate=>candidate.twoTermNoise).length,eligibleCount:eligible.length}]
          })),candidates}
        results.push(row);appendFileSync(path.join(output,'preflight.jsonl'),JSON.stringify(row)+'\n')
      }
    }finally{await f.close()}
  }
  const summary={source:manifest.source.sha256,cases:results.length,strictTargetMisses:results.filter(row=>row.category==='partial-target'&&!row.targetInStrict).length,
    thresholds:Object.fromEntries(['2','half','twoThirds','oneMissing'].map(label=>[label,{recovered:results.filter(row=>row.category==='partial-target'&&row.simulated[label].targetEligible).length,
      hardNegativeRows:results.reduce((n,row)=>n+row.simulated[label].hardNegativeEligible,0),twoTermNoiseRows:results.reduce((n,row)=>n+row.simulated[label].noiseEligible,0),eligibleRows:results.reduce((n,row)=>n+row.simulated[label].eligibleCount,0)}])),
    limitation:'Single synthetic exploratory fixture families select an interpretable cutoff; independent confirmation families remain untouched.'}
  writeFileSync(path.join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'})
  return summary
}

/** Evaluate actual query pages, filter isolation and original-source reads. */
export async function runQueries(source,output,split='confirm'){
  mkdirSync(output,{recursive:true});const data=rawPartialRecallCorpus(split),manifest={source:sourceManifest(source),datasetSha256:digest(JSON.stringify(data)),split,cases:data.cases.map(({id,category,query,projectId,target,targetToken,terms,hasStrict,strictTarget,excluded})=>({id,category,query,projectId,target,targetToken,terms,hasStrict,strictTarget,excluded})),limits:[1,5,20],lanes:['history','memory','discover'],repeats:3,archived:[false,true]}
  writeFileSync(path.join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});const rows=[]
  for(const archived of manifest.archived)for(let repeat=0;repeat<manifest.repeats;repeat++)for(const family of data.corpus.families){
    const f=await createFixture({synthetic:true,datasetId:family.id,families:[family]},{source,coldBodies:archived})
    try{for(const item of data.cases.filter(row=>row.familyId===family.id))for(const limit of manifest.limits)for(const lane of manifest.lanes){
      const projectId=f.maps.projects.get(item.projectId),base={query:item.query,projectId,sort:'relevance',objective:'Continue the documented source decision',limit}
      const value=lane==='discover'?await f.service.readQuery('discover',base):await f.service.operate({action:lane==='history'?'search_history':'memory_search',...base})
      const hits=lane==='discover'?value.coverage.supplementary:lane==='memory'?value.experiences:value.supplementary
      const total=lane==='discover'?value.coverage.supplementaryTotal:lane==='memory'?value.historyPage.supplementaryTotal:value.supplementaryTotal
      const ids=hits.map(row=>row.id),at=ids.indexOf(item.target),exact=hits.find(row=>row.id===item.target),read=exact?await f.service.operate({action:'memory_get',historyMessageId:item.target,projectId}):null
      const partialRows=hits.filter(row=>row.match?.extent==='partial-terms'),strictRows=hits.filter(row=>row.match?.extent!=='partial-terms')
      const strict=item.hasStrict?hits.some(row=>row.id.endsWith('-strict-decoy')||row.id===item.strictTarget):null
      const row={id:item.id,category:item.category,archived,repeat,limit,lane,ids,target:item.target,targetAt:at,recall:Number(at>=0),precision:ids.filter(id=>[item.target,item.strictTarget].includes(id)).length/(ids.length||1),
        partialIds:partialRows.map(row=>row.id),partialTierPrecision:partialRows.filter(row=>[item.target,item.strictTarget].includes(row.id)).length/(partialRows.length||1),
        strictIds:strictRows.map(row=>row.id),strictCount:strictRows.length,partialCount:partialRows.length,
        total,strictTargetIncluded:strict,excerptHasRule:!!read?.content?.includes(item.targetToken),match:exact?.match??null,missingTerms:exact?.missingTerms??null,
        page:lane==='discover'?value.coverage.lanes.supplementary:lane==='memory'?value.historyPage.supplementary:value.supplementaryPage,
        blocked:lane==='discover'?value.candidates.length===0:null,routeCandidateCount:lane==='discover'?value.candidates.length:null}
      rows.push(row);appendFileSync(path.join(output,'queries.jsonl'),JSON.stringify(row)+'\n')
    }}finally{await f.close()}
  }
  assert.equal(sourceManifest(source).sha256,manifest.source.sha256)
  return rows
}

if(process.argv[1]===new URL(import.meta.url).pathname){const[mode,source,output,split]=process.argv.slice(2);const result=mode==='preflight'?await runPreflight(path.resolve(source),path.resolve(output),split):await runQueries(path.resolve(source),path.resolve(output),split);console.log(JSON.stringify(Array.isArray(result)?{rows:result.length}:result))}
