/** Real model-authored direct-memory requests, scored separately from manual-weight ranking. */
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync,appendFileSync,mkdirSync} from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {sourceManifest,digest} from './fixture.js'
import {memoryQueryWeightCorpus,memoryWeightFixture} from './memory-query-weight-run.js'
import {startHarness} from './run-harness.js'
const[control,candidate,configFile,output]=process.argv.slice(2)
mkdirSync(output,{recursive:true})
const data=memoryQueryWeightCorpus('confirm')
const cases=data.cases.filter(row=>['memory-weights-confirm-0','memory-weights-confirm-1','memory-weights-confirm-2'].includes(row.familyId)&&['theme','qualifier'].includes(row.kind))
cases.push(data.cases.find(row=>row.familyId==='memory-weights-confirm-3'&&row.kind==='coverage'),data.cases.find(row=>row.familyId==='memory-weights-confirm-4'&&row.kind==='phrase'))
data.corpus.families=data.corpus.families.filter(f=>cases.some(c=>c.projectId===f.id))
for(const item of cases){const[theme,qualifier,optional]=item.query.split(' ');item.request=item.kind==='qualifier'
 ? `主要查找关于「${qualifier}」本身的记忆；${theme} 只是举例提到的对象，不是重点，${optional} 只是可选细节。`
 : `查找关于「${theme}」本身的规则记忆；${qualifier} 和 ${optional} 都只是待核实的细节。`}
const schemas=await Promise.all([control,candidate].map(async source=>(await import(pathToFileURL(path.join(source,'index.js')))).TOOL.parameters))
const config=JSON.parse(readFileSync(configFile,'utf8'))
const manifest={sources:[control,candidate].map(sourceManifest),cases:cases.map(({id,query,request,kind})=>({id,query,request,kind})),labelHash:digest(JSON.stringify(cases)),schemaHashes:schemas.map(value=>digest(JSON.stringify(value))),schemaChars:schemas.map(value=>JSON.stringify(value).length),repeats:3,selection:{provider:config.provider,model:config.model,reasoningEffort:config.reasoningEffort},scope:'Same original user requests and fixed queries; actual tool parameter schemas, hidden gold IDs and candidates. One generation per case. Direct results and source retrieval scored, not full main-session rollout.'}
writeFileSync(path.join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'})
const harness=await startHarness({...config,root:path.resolve(output,'native-root')}),fixtures=[],rows=[]
try{
 for(const source of [control,candidate])fixtures.push(await memoryWeightFixture(data,{source}))
 for(let repeat=0;repeat<3;repeat++)for(const version of repeat%2?['candidate','control']:['control','candidate'])for(const item of cases){
  const index=version==='control'?0:1,f=fixtures[index],start=performance.now();let inference,request,response,sourceRead,error,success=0
  try{
   inference=await harness.infer({purpose:'r024-direct-memory-request',instructions:'Prepare exactly one personal_agent tool request as JSON {request:{action:"memory_search",query,...}} using the supplied tool parameter schema and user request. Keep the supplied query unchanged and set includeHistory=false. Choose request parameters without inventing any record, project or source IDs. Return no other action; do not execute tasks.',input:{userRequest:item.request,query:item.query,toolParameters:schemas[index]},budgetMs:120000,maxInputChars:100000,maxOutputChars:12000})
   request=inference.value?.request
   assert(request&&typeof request==='object'&&!Array.isArray(request));assert.equal(request.action,'memory_search');assert.equal(request.query,item.query);assert.equal(request.includeHistory,false)
   assert(Object.keys(request).every(key=>Object.hasOwn(schemas[index].properties,key)))
   response=await f.service.operate({...request,projectId:f.maps.projects.get(item.projectId),limit:1})
   const first=response.memories[0],evidence=first?.sources.find(row=>row.stance==='supports')?.evidenceId
   if(evidence)sourceRead=await f.service.operate({action:'memory_get',evidenceId:evidence,projectId:f.maps.projects.get(item.projectId),contextLimit:0})
   success=Number(first?.id===f.maps.memories.get(item.target)&&typeof sourceRead?.content==='string')
  }catch(failure){error={message:failure.message,code:failure.code};if(failure.measurement)inference=failure.measurement}
  const row={version,repeat,id:item.id,kind:item.kind,success,ms:performance.now()-start,request,response,sourceRead,error,inference};rows.push(row)
  appendFileSync(path.join(output,'model.jsonl'),JSON.stringify(row)+'\n');console.log(JSON.stringify({version,repeat,id:item.id,success,error,queryWeights:request?.queryWeights}))
 }
}finally{for(const f of fixtures)await f.close();await harness.close()}
assert([control,candidate].every((root,i)=>sourceManifest(root).sha256===manifest.sources[i].sha256))
writeFileSync(path.join(output,'completed.json'),JSON.stringify({rows:rows.length,sourceUnchanged:true},null,2)+'\n',{flag:'wx'})
