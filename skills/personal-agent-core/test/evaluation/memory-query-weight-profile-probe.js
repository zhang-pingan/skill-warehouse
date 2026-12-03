/** Verify direct weighted memories through the real registered tool, including paging and source reads. */
import assert from 'node:assert/strict'
import {readFile,writeFile,rename} from 'node:fs/promises'
import path from 'node:path'
export const inject=['appReady','tools']
export function apply(ctx){
 ctx.effect(()=>{
  let pending
  const stop=ctx.appReady.onReady(()=>{
   pending=(async()=>{
    const root=process.env.DSH_SCALE_PROFILE_ROOT,tool=ctx.tools.get('personal_agent');assert(tool)
    const input=JSON.parse(await readFile(path.join(root,'profile-queries.json'),'utf8'))
    const request=args=>tool.execute(args,{signal:AbortSignal.timeout(30000),callId:'r024-registered'})
    const health=await request({action:'health'});assert(health.ok)
    const responses=[]
    for(const {expectedMemoryId,expectedTerm,...args}of input){
     const response=await request(args),first=response.memories[0]
     assert.equal(first.id,expectedMemoryId);assert.equal(first.match.origin,'direct');assert.equal(first.relevance.queryWeight,3)
     assert.equal(response.memoryRetrieval.weighting.scope,'direct-memories');assert(response.memoryPage.hasMore)
     const next=await request({...args,memoryOffset:response.memoryPage.nextOffset});assert.notEqual(next.memories[0].id,first.id)
     const detail=await request({action:'memory_get',memoryId:first.id,projectId:args.projectId});assert.equal(detail.id,first.id)
     const original=await request({action:'memory_get',evidenceId:first.sources[0].evidenceId,projectId:args.projectId,contextLimit:0});assert(original.content.includes(expectedTerm))
     responses.push({args,response,next,detail,original})
    }
    await writeFile(path.join(root,'profile-ready.tmp'),JSON.stringify({ok:true,memoryQueryWeightVerified:true,responses,healthReadyAtEpochMs:Date.now()})+'\n')
    await rename(path.join(root,'profile-ready.tmp'),path.join(root,'profile-ready.json'))
   })().catch(error=>writeFile(path.join(process.env.DSH_SCALE_PROFILE_ROOT,'profile-failure.json'),JSON.stringify({message:error.message,stack:error.stack})+'\n'))
  })
  return async()=>{stop();await pending}
 })
}
