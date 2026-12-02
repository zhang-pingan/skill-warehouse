/** Register R-022 in a supported, private Harness Web profile with synthetic data. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { copyFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFixture } from './fixture.js'
import { historyRelevanceCorpus } from './history-relevance-run.js'
import { runScaleProfile } from './run-memory-recall-profile.js'
const [source,checkout,output]=process.argv.slice(2).map(value=>path.resolve(value))
await mkdir(output,{recursive:true})
const root=await mkdtemp(path.join(os.tmpdir(),'r022-registered-'))
const data=historyRelevanceCorpus()
data.corpus.families=data.corpus.families.slice(0,1)
const f=await createFixture(data.corpus,{source})
try {
  f.service.database.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const seed=path.join(root,'seed.sqlite')
  copyFileSync(f.service.config.databasePath,seed)
  const item=data.cases[0]
  const args={query:item.query,projectId:f.maps.projects.get(item.id),limit:1}
  const queries=['search_history','memory_search','route','execute'].map(action=>({action,...args,...(['route','execute'].includes(action)?{objective:'Continue invoice rounding',intent:'continue'}:{}),expectedTaskId:item.target}))
  const result=await runScaleProfile({source,checkout,output,directory:path.join(root,'profile'),seedDatabase:seed,count:10,repetition:'r022',queries,probe:'history-relevance-profile-probe.js'})
  if(!result.ready?.historyRelevanceVerified)throw new Error('Registered check did not complete')
  await writeFile(path.join(output,'registered-tools.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'})
} finally {await f.close();await rm(root,{recursive:true,force:true})}
