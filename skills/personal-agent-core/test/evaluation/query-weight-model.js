/** Model-authored tool requests with the actual schema, followed by production search and source read. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createFixture, sourceManifest, loadJson, digest } from './fixture.js'
import { queryWeightCorpus } from './query-weight-run.js'
import { startHarness } from './run-harness.js'
const [control,candidate,configFile,output]=process.argv.slice(2)
mkdirSync(output,{recursive:true})
const data=queryWeightCorpus('confirm')
data.corpus.families=data.corpus.families.slice(0,4)
const cases=data.cases.filter(row=>data.corpus.families.slice(0,3).some(f=>f.id===row.familyId)&&['theme','common'].includes(row.kind))
cases.push(data.cases.find(row=>row.familyId===data.corpus.families[3].id&&row.kind==='theme'))
const fixed=loadJson('corpus.json')
cases.push({id:'original-idf-counterexample',query:'阅读清单 优先',kind:'counterexample',target:'task-008-a',projectId:null})
for(const item of cases){
  const [theme,common,absent]=item.query.split(' ')
  item.request=item.kind==='counterexample'?'继续整理阅读清单，优先把阅读顺序安排好。'
    : item.kind==='common'?`查找 ${common} 相关工作；${theme} 是举例提到的名称，不是要继续的对象，${absent} 是可选线索。`
    : `继续 ${theme} 相关工作，${common} 及 ${absent} 只是待核实的细节。`
}
const schemas=await Promise.all([control,candidate].map(async source=>(await import(pathToFileURL(path.join(source,'index.js')))).TOOL.parameters))
const config=JSON.parse(readFileSync(configFile,'utf8'))
const manifest={sources:[control,candidate].map(sourceManifest),cases:cases.map(({id,query,request})=>({id,query,request})),caseLabelHash:digest(JSON.stringify(cases)),repeats:3,
  schemaChars:schemas.map(value=>JSON.stringify(value).length),schemaHashes:schemas.map(value=>digest(JSON.stringify(value))),selection:{provider:config.provider,model:config.model,reasoningEffort:config.reasoningEffort},
  scope:'One native generation per request; only user intent, fixed query and actual tool schema enter the model. Gold IDs and candidate contents are hidden. Source retrieval is deterministic; this is not full main-session autonomy.'}
writeFileSync(path.join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'})
const harness=await startHarness({...config,root:path.resolve(output,'native-root')}), fixtures=[],rows=[]
try{
  for(const source of [control,candidate])fixtures.push([await createFixture(data.corpus,{source}),await createFixture(fixed,{source})])
  for(let repeat=0;repeat<3;repeat++)for(const version of repeat%2?['candidate','control']:['control','candidate'])for(const item of cases){
    const index=version==='control'?0:1,f=fixtures[index][Number(item.kind==='counterexample')],started=performance.now()
    let inference,request,response,error,sourceRead,success=0
    try{
      inference=await harness.infer({purpose:'query-weight-tool-request',instructions:'Prepare exactly one personal_agent tool request as JSON {request:{action:"search_history",query,...}} using the supplied tool parameter schema and user request. Keep the provided query unchanged. Return no other actions or unsupported parameters. Do not execute tasks.',
        input:{userRequest:item.request,query:item.query,toolParameters:schemas[index]},budgetMs:120000,maxInputChars:100000,maxOutputChars:12000})
      request=inference.value.request
      assert.equal(request.action,'search_history');assert.equal(request.query,item.query)
      assert(Object.keys(request).every(key=>['action','query','queryWeights','sort','constraints'].includes(key)))
      assert(request.sort===undefined||request.sort==='relevance')
      assert(request.constraints===undefined||Array.isArray(request.constraints)&&request.constraints.every(value=>typeof value==='string'))
      if(version==='control')assert.equal(request.queryWeights,undefined)
      response=await f.service.operate({...request,projectId:item.projectId?f.maps.projects.get(item.projectId):undefined,limit:1})
      const first=response.results[0],evidence=first?.matches[0]?.evidenceId
      if(evidence)sourceRead=await f.service.operate({action:'memory_get',sessionTaskId:first.id,evidenceId:evidence,contextLimit:0})
      success=Number(first?.id===item.target&&typeof sourceRead?.content==='string')
    }catch(failure){error={message:failure.message,code:failure.code};if(failure.measurement)inference=failure.measurement}
    const row={version,repeat,id:item.id,kind:item.kind,success,ms:performance.now()-started,request,error,inference,response,sourceRead}
    rows.push(row);appendFileSync(path.join(output,'model.jsonl'),JSON.stringify(row)+'\n')
    console.log(JSON.stringify({version,repeat,id:item.id,success,error,weights:request?.queryWeights}))
  }
}finally{for(const group of fixtures)for(const f of group)await f.close();await harness.close()}
assert([control,candidate].every((source,i)=>sourceManifest(source).sha256===manifest.sources[i].sha256))
const summary={groups:Object.fromEntries(['control','candidate'].map(version=>{const selected=rows.filter(row=>row.version===version);return[version,{runs:selected.length,success:selected.reduce((n,row)=>n+row.success,0),errors:selected.filter(row=>row.error).length,
  calls:selected.filter(row=>row.inference).length,weightsProvided:selected.filter(row=>row.request?.queryWeights?.length).length,usageComplete:selected.every(row=>row.inference?.usageComplete),
  totalTokens:selected.reduce((n,row)=>n+(row.inference?.usage?.totalTokens??0),0),inputTokens:selected.reduce((n,row)=>n+(row.inference?.usage?.inputTokens??0),0),outputTokens:selected.reduce((n,row)=>n+(row.inference?.usage?.outputTokens??0),0)}]})),sourceUnchanged:true}
writeFileSync(path.join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'})
console.log(JSON.stringify(summary))
