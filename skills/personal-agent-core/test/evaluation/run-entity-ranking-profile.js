/** Load entity selection in a supported isolated Harness profile with synthetic sources only. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { copyFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { entityRankingCorpus, entityRankingFixture } from './entity-ranking.js'
import { runScaleProfile } from './run-memory-recall-profile.js'

const[source,checkout,output]=process.argv.slice(2).map(value=>path.resolve(value))
await mkdir(output,{recursive:true})
const root=await mkdtemp(path.join(os.tmpdir(),'r031-registered-')),data=entityRankingCorpus('confirm')
data.cases=data.cases.filter(item=>item.familyId==='r031-confirm-0')
data.corpus.families=data.corpus.families.filter(family=>data.cases.some(item=>item.id===family.id))
data.entities=data.entities.filter(entity=>data.cases.some(item=>item.id===entity.caseId))
const f=await entityRankingFixture(data,{source})
try{
 f.service.database.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
 const seed=path.join(root,'seed.sqlite');copyFileSync(f.service.config.databasePath,seed)
 const queries=data.cases.map(item=>({query:item.query,projectId:f.maps.projects.get(item.projectId),expectedId:f.maps.entities.get(item.expectedEntityId),expectedEvidenceId:f.maps.messages.get(item.expectedSourceMessageId)}))
 const result=await runScaleProfile({source,checkout,output,directory:path.join(root,'profile'),seedDatabase:seed,count:78,repetition:'r031',queries,probe:'entity-ranking-profile-probe.js'})
 if(!result.ready?.entityRankingVerified)throw new Error('Registered entity verification did not complete')
 await writeFile(path.join(output,'registered-tools.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'})
}finally{await f.close();await rm(root,{recursive:true,force:true})}
