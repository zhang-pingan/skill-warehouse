/** Compare complete responses on one shared database, so random fixture paths cannot hide drift. */
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {createFixture,loadJson,sourceManifest,digest} from './fixture.js'
const[control,candidate,output]=process.argv.slice(2)
const[a,b]=await Promise.all([control,candidate].map(async root=>(await import(pathToFileURL(path.join(root,'lib/query-engine.js')))).executeRead))
const corpus=loadJson('corpus.json');corpus.families=corpus.families.filter(row=>row.split!=='holdout')
const data=loadJson('cases.json').cases.filter(row=>row.split!=='holdout'),rows=[]
for(const coldBodies of [false,true]){
 const f=await createFixture(corpus,{source:candidate,coldBodies})
 try{for(const item of data){
  const filters={...item.filters};if(filters.projectId)filters.projectId=f.maps.projects.get(filters.projectId)
  const base={query:item.searchQuery,...filters,asOf:item.asOf,limit:20}
  for(const weighted of [false,true])for(const memoryOffset of [0,20]){
   const terms=item.searchQuery.normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|[[\p{L}\p{N}_]--\p{Script=Han}]+/gv)??[]
   const args={...base,memoryOffset,...(weighted?{queryWeights:[...new Set(terms)].map((term,i)=>({term,weight:i===0?3:1}))}:{})}
   const request={kind:'search',args,settings:f.service.config,now:Date.parse('2026-11-18T00:00:00Z'),historyRead:true,extractionRunning:false}
   const before=a(f.service.database.db,request),after=b(f.service.database.db,request)
   if(!weighted)assert.deepEqual(after,before,item.id)
   else{
    for(const key of ['sessionTasks','historyRetrieval','historyPage','entities','relations','experiences','tasks'])assert.deepEqual(after[key],before[key],item.id+'/'+key)
    const linked=value=>value.memories.filter(row=>row.match.origin==='task-linked')
    assert.deepEqual(linked(after),linked(before),item.id+'/linked')
   }
   rows.push({id:item.id,coldBodies,weighted,memoryOffset,sha256:digest(JSON.stringify(after))})
  }
 }}finally{await f.close()}
}
const result={sources:[control,candidate].map(sourceManifest),comparisons:rows.length,unweightedResponsesEqual:true,weightedOtherLanesEqual:true,linkedPagesEqual:true,rows}
writeFileSync(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({...result,rows:undefined}))
