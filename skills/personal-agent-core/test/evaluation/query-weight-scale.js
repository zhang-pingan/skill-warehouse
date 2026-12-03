/** Alternating R-022 scale samples with private process heaps per version and repetition. */
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, appendFileSync, writeFileSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { sourceManifest } from './fixture.js'
import { quantile } from './score.js'
const requests=[
  {name:'exact',query:'scaleitem000000',objective:'Continue scaleitem000000'},
  {name:'partial',query:'scaleitem000000 reconnect 恢复队列',objective:'Continue scaleitem000000 restore'},
  {name:'broad',query:'reconnect 恢复队列',objective:'Review restore tasks'},
  {name:'absent',query:'nonexistentquasarpayload',objective:'Check unknown'},
]
const [mode,...args]=process.argv.slice(2)
if(mode==='sample') {
  const [source,directory]=args
  const {PersonalAgentService}=await import(pathToFileURL(path.join(source,'lib/service.js')))
  const {resolveConfig}=await import(pathToFileURL(path.join(source,'lib/config.js')))
  const service=new PersonalAgentService(resolveConfig({dataDir:path.join(directory,'data'),codexHome:path.join(directory,'codex'),historySyncEnabled:false,
    historyStartupSyncEnabled:false,historyPeriodicSyncEnabled:false,memoryExtractionEnabled:false,cleanupEnabled:false,backupEnabled:false},{}))
  try {
    await service.initialize()
    const rows=[]
    for(const pass of ['first','repeat'])for(const {name,...request}of requests)for(const lane of ['history','memory','memory-only','discover']){
      const queryWeights=pass==='first'?request.query.normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|[[\p{L}\p{N}_]--\p{Script=Han}]+/gv).map((term,index)=>({term,weight:index===0?3:1})):undefined
      const input={...request,queryWeights,offset:pass==='repeat'?10:0,limit:20}
      const start=performance.now()
      const response=lane==='discover'?await service.readQuery('discover',input):await service.operate({...input,action:lane==='history'?'search_history':'memory_search',includeHistory:lane!=='memory-only',memoryOffset:input.offset})
      const ms=performance.now()-start
      rows.push({name,lane,pass,weighted:!!queryWeights,ms,responseBytes:Buffer.byteLength(JSON.stringify(response)),maxRss:process.resourceUsage().maxRSS,heapUsed:process.memoryUsage().heapUsed})
    }
    console.log(JSON.stringify(rows))
  } finally {await service.dispose()}
} else {
  const control=path.resolve(mode),candidate=path.resolve(args[0]),output=path.resolve(args[1])
  const priorDirectory=args[2]?path.resolve(args[2]):null
  const prior=priorDirectory?JSON.parse(readFileSync(path.join(priorDirectory,'manifest.json'),'utf8')):null
  const repeats=24
  const initialRows=priorDirectory?readFileSync(path.join(priorDirectory,'scale.jsonl'),'utf8').trim().split('\n').map(JSON.parse):[]
  if(prior&&JSON.stringify(prior.source.map(row=>row.sha256))!==JSON.stringify([control,candidate].map(root=>sourceManifest(root).sha256)))throw new Error('Prior scale source mismatch')
  mkdirSync(output,{recursive:true})
  const manifest={sizes:[1000,10000,50000],repeats,priorDirectory,requests,source:[control,candidate].map(sourceManifest),node:process.version,
    protocol:'Fresh child, service and database copy per version/repetition; alternating AB/BA. Same original query mix; first pass carries explicit weights, repeat pass omits them. Each of 24 process pairs retains all lanes and queries. Query timer excludes setup, serialization and explicit cleanup; normal V8 GC is retained. OS cache not flushed. RSS includes setup. No inference or GUI.'}
  writeFileSync(path.join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'})
  const root=mkdtempSync(path.join(os.tmpdir(),'r023-weight-scale-')),rows=[...initialRows]
  for(const row of initialRows)appendFileSync(path.join(output,'scale.jsonl'),JSON.stringify(row)+'\n')
  try {
    for(const size of manifest.sizes){
      const seed=path.join(root,'seed-'+size)
      mkdirSync(seed)
      const build=execFileSync(process.execPath,[path.join(control,'test/evaluation/scale-worker.js'),'build',seed,control,String(size)],{encoding:'utf8',timeout:180000})
      writeFileSync(path.join(output,'build-'+size+'.jsonl'),build,{flag:'wx'})
      for(let repeat=prior?6:0;repeat<repeats;repeat++)for(const version of repeat%2?['candidate','control']:['control','candidate']){
        const source=version==='control'?control:candidate,dir=path.join(root,`${size}-${repeat}-${version}`)
        mkdirSync(path.join(dir,'data'),{recursive:true})
        copyFileSync(path.join(seed,'data/ledger.sqlite'),path.join(dir,'data/ledger.sqlite'))
        const raw=execFileSync(process.execPath,[import.meta.filename,'sample',source,dir],{encoding:'utf8',timeout:180000})
        for(const row of JSON.parse(raw)){
          const value={size,repeat,version,...row};rows.push(value);appendFileSync(path.join(output,'scale.jsonl'),JSON.stringify(value)+'\n')
        }
        rmSync(dir,{recursive:true})
      }
      console.log('completed',size)
    }
  }finally{rmSync(root,{recursive:true,force:true})}
  const summary=manifest.sizes.flatMap(size=>['history','memory','memory-only','discover'].map(lane=>{
    const data=Object.fromEntries(['control','candidate'].map(version=>{const selected=rows.filter(row=>row.size===size&&row.lane===lane&&row.version===version);return[version,{p50:quantile(selected.map(row=>row.ms),.5),p95:quantile(selected.map(row=>row.ms),.95),maxRss:Math.max(...selected.map(row=>row.maxRss)),maxResponseBytes:Math.max(...selected.map(row=>row.responseBytes))}]}))
    return{size,lane,...data,ratio:data.candidate.p95/data.control.p95}
  }))
  writeFileSync(path.join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'})
  if(sourceManifest(candidate).sha256!==manifest.source[1].sha256)throw new Error('Source changed during scale run')
  console.log(JSON.stringify(summary))
}
