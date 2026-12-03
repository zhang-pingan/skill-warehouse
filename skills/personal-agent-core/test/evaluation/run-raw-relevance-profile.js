/** Load raw relevance in an isolated supported Harness profile, with no daily messages or dispatch. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { copyFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFixture } from './fixture.js'
import { rawRelevanceCorpus } from './raw-relevance-run.js'
import { runScaleProfile } from './run-memory-recall-profile.js'
const[source,checkout,output]=process.argv.slice(2).map(value=>path.resolve(value))
await mkdir(output,{recursive:true})
const root=await mkdtemp(path.join(os.tmpdir(),'r026-registered-')),data=rawRelevanceCorpus('confirm')
data.corpus.families=data.corpus.families.slice(0,1)
const f=await createFixture(data.corpus,{source})
try{
  f.service.database.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const seed=path.join(root,'seed.sqlite');copyFileSync(f.service.config.databasePath,seed)
  const queries=data.cases.filter(row=>row.familyId===data.corpus.families[0].id&&['phrase','locality','snippet'].includes(row.kind)).flatMap(item=>
    ['search_history','memory_search','route','execute'].map(action=>({action,query:item.query,projectId:f.maps.projects.get(item.projectId),limit:1,
      ...(['route','execute'].includes(action)?{objective:'Continue '+item.query,intent:'continue'}:{}),expectedId:item.target,expectedToken:item.token})))
  const result=await runScaleProfile({source,checkout,output,directory:path.join(root,'profile'),seedDatabase:seed,count:12,repetition:'r026',queries,probe:'raw-relevance-profile-probe.js'})
  if(!result.ready?.rawRelevanceVerified)throw new Error('Registered raw-relevance check did not complete')
  await writeFile(path.join(output,'registered-tools.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'})
}finally{await f.close();await rm(root,{recursive:true,force:true})}
