/** Caller-weighted direct-memory probes; labels never enter source records or model requests. */
import assert from 'node:assert/strict'
import {mkdirSync,writeFileSync,readFileSync,appendFileSync} from 'node:fs'
import path from 'node:path'
import {createFixture,sourceManifest,digest} from './fixture.js'
import {familyInterval,mean} from './score.js'
const words={
  explore:[['invoice','priority','refund'],['退款规则','进度','确认'],['catalog','status','refresh'],['蓝鲸','说明','上线'],['charset','review','delivery'],['运费政策','状态','核验'],['booking','schedule','update'],['音轨设置','计划','交付'],['retention','summary','archive'],['报销币种','时间','审批'],['NULL','标记','修改'],['settlement','detail','verify']],
  confirm:[['shipping','progress','cancel'],['付款条件','说明','发布'],['rotation','deadline','amend'],['橙光','状态','复核'],['precision','note','approval'],['发票规则','计划','修订'],['renewal','review','release'],['字幕样式','进度','检查'],['pagination','summary','upload'],['结算日期','安排','核对'],['UTF','格式','升级'],['quota','report','deliver']],
}
export function memoryQueryWeightCorpus(split='explore'){
 const corpus={synthetic:true,datasetId:'r024-direct-memory-'+split,families:[]},cases=[]
 for(const [index,terms] of words[split].entries())for(const kind of ['theme','qualifier','repetition','coverage','phrase','uniform']){
  const id=`memory-weights-${split}-${index}-${kind}`,sessionId=id+'-session',messages=[],memories=[]
  const query=terms.join(' '),important=kind==='qualifier'?terms[1]:terms[0],other=kind==='qualifier'?terms[0]:terms[1]
  const queryWeights=terms.map(term=>({term,weight:kind==='uniform'?1:term===important?3:1}))
  for(let j=0;j<26;j++){
   const target=j===0,recordId=id+(target?'-target':'-noise-'+j)
   const content=target?kind==='coverage'?terms.slice(0,2).join(' '):kind==='phrase'?query:kind==='repetition'?Array(4).fill(important).join(' '):important:other
   const text=content+'. '+(target?'Use the documented rule.':'This is a separate reference '+j+'.')
   const createdAt=target&&kind!=='uniform'?'2026-08-01T00:00:00Z':'2026-10-01T00:00:00Z'
   messages.push({id:recordId,text,role:'user',createdAt})
   memories.push({id:recordId,text,status:j%7===0?'confirmed':'user-stated',recordedAt:createdAt,evidence:[{messageId:recordId,quote:text}]})
  }
  corpus.families.push({id,projectId:id,sessions:[{id:sessionId,title:'Reference notes',sourceSystem:index%2?'codex':'dsh',messages}],sessionTasks:[],memories})
  cases.push({id,familyId:`memory-weights-${split}-${index}`,kind,query,queryWeights,projectId:id,target:id+'-target'})
 }
 return{corpus,cases}
}
export async function memoryWeightFixture(data,options={}){
 const f=await createFixture(data.corpus,options)
 const update=f.service.database.db.prepare('UPDATE memory_records SET recorded_at=? WHERE memory_id=?')
 for(const family of data.corpus.families)for(const row of family.memories)if(row.recordedAt)update.run(row.recordedAt,f.maps.memories.get(row.id))
 return f
}
export function memorySignature(value,reverse){
 return value.memories.map(row=>({id:reverse.get(row.id),matched:row.matchedTerms,missing:row.missingTerms,state:row.state,
  source:row.sources.map(source=>({evidenceId:source.evidenceId,quote:source.quote})),fields:row.match.fields,origin:row.match.origin})).sort((a,b)=>a.id.localeCompare(b.id))
}
async function run(source,output,version,split){
 mkdirSync(output,{recursive:true});const data=memoryQueryWeightCorpus(split)
 const manifest={source:sourceManifest(source),version,split,corpusHash:digest(JSON.stringify(data)),cases:data.cases,repeats:3,coldBodies:[false,true],limits:[1,10,20,50],includeHistory:[false,true],primary:'Direct-memory MRR@20 for theme, qualifier and repetition cases; equal weights in control and candidate requests.'}
 writeFileSync(path.join(output,version+'-manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'})
 for(const coldBodies of [false,true])for(let repeat=0;repeat<3;repeat++){
  const f=await memoryWeightFixture(data,{source,coldBodies}),reverse=new Map([...f.maps.memories].map(([alias,id])=>[id,alias]))
  try{for(const item of data.cases){
   const args={action:'memory_search',query:item.query,queryWeights:item.queryWeights,projectId:f.maps.projects.get(item.projectId)}
   const all=await f.service.operate({...args,limit:100,includeHistory:false}),matches=memorySignature(all,reverse)
   for(const includeHistory of [false,true])for(const limit of [1,10,20,50]){
    const value=await f.service.operate({...args,limit,includeHistory}),ids=value.memories.map(row=>reverse.get(row.id)),rank=ids.indexOf(item.target)+1
    appendFileSync(path.join(output,version+'.jsonl'),JSON.stringify({id:item.id,familyId:item.familyId,kind:item.kind,coldBodies,repeat,includeHistory,limit,ids,rr:rank?1/rank:0,recall:Number(rank>0),matches})+'\n')
   }
  }}finally{await f.close()}
 }
 assert.equal(sourceManifest(source).sha256,manifest.source.sha256)
}
function compare(output){
 const read=file=>readFileSync(path.join(output,file),'utf8').trim().split('\n').map(JSON.parse),a=read('control.jsonl'),b=read('candidate.jsonl');assert.equal(a.length,b.length)
 const pairs=b.map((row,i)=>{const before=a[i];for(const key of ['id','coldBodies','repeat','includeHistory','limit'])assert.equal(before[key],row[key]);assert.deepEqual(row.matches,before.matches);if(['coverage','phrase','uniform'].includes(row.kind))assert(row.rr>=before.rr);return{...row,gain:row.rr-before.rr,before:before.rr}})
 const primary=pairs.filter(row=>['theme','qualifier','repetition'].includes(row.kind)&&row.limit===20&&!row.includeHistory),gain=familyInterval(primary,'gain')
 const summary={pairs:pairs.length,controlMrr:mean(primary.map(row=>row.before)),candidateMrr:mean(primary.map(row=>row.rr)),gain,matchSetsEqual:true,guardRegressions:0,passed:gain.value>=.05&&gain.low>0}
 writeFileSync(path.join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify(summary))
}
if(process.argv[1]===import.meta.filename){const[mode,...args]=process.argv.slice(2);if(mode==='compare')compare(args[0]);else await run(path.resolve(mode),path.resolve(args[0]),args[1],args[2]??'explore')}
