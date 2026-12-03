/** Supported keyless Harness profile, seeded only with synthetic direct-memory sources. */
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises'
import {copyFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {memoryQueryWeightCorpus,memoryWeightFixture} from './memory-query-weight-run.js'
import {runScaleProfile} from './run-memory-recall-profile.js'
const[source,checkout,output]=process.argv.slice(2).map(value=>path.resolve(value))
await mkdir(output,{recursive:true})
const root=await mkdtemp(path.join(os.tmpdir(),'r024-registered-')),data=memoryQueryWeightCorpus('confirm')
const item=data.cases.find(row=>row.query==='付款条件 说明 发布'&&row.kind==='theme');data.corpus.families=data.corpus.families.filter(f=>f.id===item.projectId)
const f=await memoryWeightFixture(data,{source})
try{
 f.service.database.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');const seed=path.join(root,'seed.sqlite');copyFileSync(f.service.config.databasePath,seed)
 const queries=[false,true].map(includeHistory=>({action:'memory_search',query:item.query,queryWeights:item.queryWeights,projectId:f.maps.projects.get(item.projectId),limit:1,includeHistory,expectedMemoryId:f.maps.memories.get(item.target),expectedTerm:'付款条件'}))
 const result=await runScaleProfile({source,checkout,output,directory:path.join(root,'profile'),seedDatabase:seed,count:f.counts.memory_records,repetition:'r024',queries,probe:'memory-query-weight-profile-probe.js'})
 if(!result.ready?.memoryQueryWeightVerified)throw new Error('Registered direct-memory weighting check did not complete')
 await writeFile(path.join(output,'registered-tools.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'})
}finally{await f.close();await rm(root,{recursive:true,force:true})}
