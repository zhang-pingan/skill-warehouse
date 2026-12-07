/** Verify entity ordering and source reads through the real registered personal_agent tool. */
import assert from 'node:assert/strict'
import { readFile, writeFile, rename } from 'node:fs/promises'
import path from 'node:path'

export const inject=['appReady','tools']
export function apply(ctx){
 ctx.effect(()=>{
  let pending
  const stop=ctx.appReady.onReady(()=>{
   pending=(async()=>{
    const root=process.env.DSH_SCALE_PROFILE_ROOT,tool=ctx.tools.get('personal_agent')
    assert(tool)
    const queries=JSON.parse(await readFile(path.join(root,'profile-queries.json'),'utf8')),results=[]
    let call=0
    const request=args=>tool.execute(args,{signal:AbortSignal.timeout(30000),callId:`r031-registered-${++call}`})
    assert((await request({action:'health'})).ok)
    for(const{query,projectId,expectedId,expectedEvidenceId}of queries){
     const response=await request({action:'memory_search',query,projectId,limit:20,includeHistory:false})
     assert.equal(response.entities[0].id,expectedId)
     const scoped=await request({action:'memory_get',entityId:expectedId,projectId})
     assert.equal(scoped.id,expectedId)
     const detail=await request({action:'memory_get',entityId:expectedId})
     assert(detail.sources.some(source=>source.evidenceId===expectedEvidenceId))
     for(const action of['route','execute']){
      const blocked=await request({action,query,projectId,objective:'Continue the referenced work',intent:'continue'})
      assert(blocked.blocked)
      assert.equal(blocked.code,'EXECUTION_TARGET_NOT_FOUND')
     }
     results.push({query,topId:response.entities[0].id,scopedId:scoped.id,sourceEvidenceIds:detail.sources.map(source=>source.evidenceId)})
    }
    await writeFile(path.join(root,'profile-ready.tmp'),JSON.stringify({ok:true,entityRankingVerified:true,results})+'\n')
    await rename(path.join(root,'profile-ready.tmp'),path.join(root,'profile-ready.json'))
   })().catch(error=>writeFile(path.join(process.env.DSH_SCALE_PROFILE_ROOT,'profile-failure.json'),JSON.stringify({message:error.message,stack:error.stack})+'\n'))
  })
  return async()=>{stop();await pending}
 })
}
