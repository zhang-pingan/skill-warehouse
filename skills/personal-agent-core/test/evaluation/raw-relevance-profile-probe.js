/** Exercise sorted raw leads and safe follow-up reads through the actual registered tool. */
import assert from 'node:assert/strict'
import { readFile, writeFile, rename } from 'node:fs/promises'
import path from 'node:path'
export const inject = ['appReady','tools']
export function apply(ctx) {
  ctx.effect(() => {
    let pending
    const stop=ctx.appReady.onReady(()=>{
      pending=(async()=>{
        const root=process.env.DSH_SCALE_PROFILE_ROOT,tool=ctx.tools.get('personal_agent');assert(tool)
        const queries=JSON.parse(await readFile(path.join(root,'profile-queries.json'),'utf8'))
        let call=0
        const request=args=>tool.execute(args,{signal:AbortSignal.timeout(30000),callId:'r026-registered-'+(++call)})
        const health=await request({action:'health'});assert(health.ok)
        const responses=[]
        for(const {expectedId,expectedToken,...args}of queries){
          const response=await request(args),discovery=['route','execute'].includes(args.action)
          const rows=discovery?response.coverage.supplementary:response.supplementary??response.experiences
          const first=rows[0];assert.equal(first.historyMessageId,expectedId);assert.equal(first.relevance.rank,1)
          assert.equal(first.match.origin,'unassigned-source')
          const read=await request(first.next);assert(read.content.includes(expectedToken))
          if(discovery){assert(response.blocked);assert.equal(response.code,'EXECUTION_TARGET_NOT_FOUND')}
          responses.push({args,response,read})
        }
        await writeFile(path.join(root,'profile-ready.tmp'),JSON.stringify({ok:true,rawRelevanceVerified:true,responses,healthReadyAtEpochMs:Date.now()})+'\n')
        await rename(path.join(root,'profile-ready.tmp'),path.join(root,'profile-ready.json'))
      })().catch(error=>writeFile(path.join(process.env.DSH_SCALE_PROFILE_ROOT,'profile-failure.json'),JSON.stringify({message:error.message,stack:error.stack})+'\n'))
    })
    return async()=>{stop();await pending}
  })
}
