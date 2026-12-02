import {execFileSync} from 'node:child_process'
import {copyFileSync,mkdirSync,mkdtempSync,rmSync,appendFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
const [control,candidate,output]=process.argv.slice(2)
const fixture = await import(pathToFileURL(path.join(control,'test/evaluation/fixture.js')))
const {quantile}=await import(pathToFileURL(path.join(control,'test/evaluation/score.js')))
const sizes=[1000,10000,50000]
const repetitions=6
const requests=[
 {name:'exact',query:'scaleitem000000',objective:'Continue scaleitem000000'},
 {name:'partial',query:'scaleitem000000 reconnect 恢复队列',objective:'Continue scaleitem000000 restore'},
 {name:'broad',query:'reconnect 恢复队列',objective:'Review restore tasks'},
 {name:'absent',query:'nonexistentquasarpayload',objective:'Check unknown'},
]
const manifest={size:sizes,repeat:repetitions,requests,source:[control,candidate].map(root=>fixture.sourceManifest(root).sha256),runtime:process.version}
writeFileSync(path.join(output,'scale-manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'})
const root=mkdtempSync(path.join(tmpdir(),'execution-search-scale-'))
const rows=[]
try {
 for(const size of sizes){
  const seed=path.join(root,'seed-'+size)
  mkdirSync(seed)
  const log=execFileSync(process.execPath,[path.join(control,'test/evaluation/scale-worker.js'),'build',seed,control,String(size)],{encoding:'utf8'})
  writeFileSync(path.join(output,'scale-build-'+size+'.jsonl'),log,{flag:'wx'})
  for(let repeat=0;repeat<repetitions;repeat++) for(const version of repeat%2?['candidate','control']:['control','candidate']){
   const source=version==='control'?control:candidate
   const forVersion=path.join(root,size+'-'+repeat+'-'+version)
   mkdirSync(path.join(forVersion,'data'),{recursive:true})
   copyFileSync(path.join(seed,'data','ledger.sqlite'),path.join(forVersion,'data','ledger.sqlite'))
   const {PersonalAgentService}=await import(pathToFileURL(path.join(source,'lib/service.js')))
   const {resolveConfig}=await import(pathToFileURL(path.join(source,'lib/config.js')))
   const service=new PersonalAgentService(resolveConfig({dataDir:path.join(forVersion,'data'),codexHome:path.join(forVersion,'codex'),historySyncEnabled:false,
     historyStartupSyncEnabled:false,historyPeriodicSyncEnabled:false,memoryExtractionEnabled:false,cleanupEnabled:false,backupEnabled:false},{}))
   try{
    await service.initialize()
    for(const pass of ['first','repeat']) for(const {name,...request} of requests) for (const lane of ['history','memory','memory-only','discover']) {
     const start=performance.now()
     const args = { ...request, offset: pass === 'repeat' ? 10 : 0, limit: 20 }
     const value = lane === 'discover' ? await service.readQuery('discover',args) : await service.operate({ ...args, action:lane === 'history' ? 'search_history' : 'memory_search', includeHistory:lane !== 'memory-only', memoryOffset:args.offset })
     const row={size,repeat,version,name,lane,pass,ms:performance.now()-start,first:value.candidates?.[0]?.sessionTaskId ?? value.sessionTasks?.[0]?.id ?? value.results?.[0]?.id,maxRss:process.resourceUsage().maxRSS}
     rows.push(row)
     appendFileSync(path.join(output,'scale.jsonl'),JSON.stringify(row)+'\n')
    }
   } finally {await service.dispose();rmSync(forVersion,{recursive:true})}
  }
  console.log('completed',size)
 }
} finally {rmSync(root,{recursive:true,force:true})}
const summary=sizes.flatMap(size=>['history','memory','memory-only','discover'].map(lane=>({size,lane,...Object.fromEntries(['control','candidate'].map(version=>[version,quantile(rows.filter(r=>r.size===size&&r.lane===lane&&r.version===version).map(r=>r.ms),.95)]))})))
writeFileSync(path.join(output,'scale-summary.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'})
if (fixture.sourceManifest(candidate).sha256 !== manifest.source[1]) throw new Error('Candidate source changed during performance measurement')
console.log(JSON.stringify(summary))
