import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
const client=readFileSync(new URL('../client.js',import.meta.url),'utf8')

function storeFixture(){
  const requests=[];const timers=new Map();const listeners=new Map();let timerId=0
  const document={hidden:false,addEventListener:(key,value)=>listeners.set(key,value),removeEventListener:(key,value)=>{assert.equal(listeners.get(key),value);listeners.delete(key)}}
  const window={setTimeout:(callback,ms)=>{timers.set(++timerId,{callback,ms});return timerId},clearTimeout:id=>timers.delete(id)}
  const start=client.indexOf('function createStore(');const end=client.indexOf('\n    function remoteValue',start)
  const make=runInNewContext(`(${client.slice(start,end)})`,{window,document,AbortController,fetch:(url,options)=>{
    const deferred=Promise.withResolvers();requests.push({url,options,...deferred});return deferred.promise
  }})
  const store=make({layout:{openRightbar(){},closeRightbar(){}}})
  const settle=()=>new Promise(resolve=>setImmediate(resolve))
  const respond=async(request,value)=>{request.resolve({ok:true,json:async()=>value});await settle()}
  return{store,requests,timers,listeners,document,settle,respond}
}

test('background status polling pauses with visibility and releases in-flight requests on unmount',async()=>{
  const f=storeFixture();const dispose=f.store.start()
  await f.respond(f.requests[0],{tasks:{active:[]}})
  assert.equal(f.requests.length,1)
  const unwatch=f.store.watchBackground()
  assert.equal(f.requests[1].url,'/api/personal-agent/background-status')
  await f.respond(f.requests[1],{extraction:{running:true}})
  assert.equal(f.store.getSnapshot().background.extraction.running,true)
  assert.equal(f.timers.size,1)
  assert.equal([...f.timers.values()][0].ms,60_000)
  f.document.hidden=true;f.listeners.get('visibilitychange')()
  assert.equal(f.timers.size,0)
  f.document.hidden=false;f.listeners.get('visibilitychange')()
  const inflight=f.requests.at(-1)
  unwatch()
  assert.equal(inflight.options.signal.aborted,true)
  await f.respond(inflight,{extraction:{running:false}})
  assert.equal(f.store.getSnapshot().background.extraction.running,true)
  assert.equal(f.timers.size,0)
  dispose()
  assert.equal(f.listeners.size,0)
})

test('an aborted refresh cannot overwrite a later run status or cancel its request',async()=>{
  const f=storeFixture();const dispose=f.store.start();const unwatch=f.store.watchBackground()
  try{
    const old=f.requests.at(-1)
    f.store.refreshBackground()
    const fresh=f.requests.at(-1)
    assert.equal(old.options.signal.aborted,true)
    await f.respond(fresh,{extraction:{running:false}})
    await f.respond(old,{extraction:{running:true}})
    assert.equal(f.store.getSnapshot().background.extraction.running,false)
    assert.equal(fresh.options.signal.aborted,false)
    assert.equal(f.timers.size,2) // dashboard timeout and the next extraction refresh
    f.store.toggleBackground()
    assert.equal(f.store.getSnapshot().sidebarPanel,'background')
    const unwatchPanel=f.store.watchBackground(true)
    assert.equal(f.requests.at(-1).url,'/api/personal-agent/background-status?details=true')
    await f.respond(f.requests.at(-1),{extraction:{running:false}})
    assert.ok([...f.timers.values()].some(timer=>timer.ms===3_000))
    f.store.toggleSidebar()
    unwatchPanel()
    assert.equal(f.requests.at(-1).url,'/api/personal-agent/background-status')
    await f.respond(f.requests.at(-1),{extraction:{running:false}})
    assert.ok([...f.timers.values()].some(timer=>timer.ms===60_000))
    assert.equal([...f.timers.values()].some(timer=>timer.ms===3_000),false)
    assert.equal(f.store.getSnapshot().sidebarPanel,'tasks')
    assert.equal(f.store.getSnapshot().sidebarOpen,true)
  }finally{unwatch();dispose()}
  for(const request of f.requests) request.resolve({ok:true,json:async()=>({})})
  await f.settle()
  assert.equal(f.timers.size,0)
})

test('run records expose native log addresses and retain queue errors without inventing past runs',()=>{
  const start=client.indexOf('function memoryExtractionState(')
  const end=client.indexOf('    function TaskSidebar(',start)
  const React={Fragment:'Fragment',useState:initial=>[initial,()=>{}],useRef:initial=>({current:initial}),useEffect(){}}
  const h=(type,props,...children)=>({type,props:props??{},children})
  const {ExtractionRecords,memoryExtractionState,BackgroundStatus,backgroundState}=runInNewContext(client.slice(start,end)+';({ExtractionRecords,memoryExtractionState,BackgroundStatus,backgroundState})',{React,h,Button:'button',Glyph:'glyph',formatDate:value=>value,DetailRow:'detail'})
  const addresses=[];const ctx={uiWorkspace:{openSession:address=>addresses.push(JSON.parse(JSON.stringify(address)))}}
  const allNodes=tree=>{const nodes=[];const walk=node=>{if(Array.isArray(node)){node.forEach(walk);return}if(node&&typeof node==='object'){nodes.push(node);walk(node.children)}};walk(tree);return nodes}
  const errorData={enabled:true,errors:[{last_error:'Source quote mismatch'}],counts:[{state:'pending',count:1}],runs:[]}
  assert.equal(memoryExtractionState(errorData,null),'extractionAttention')
  const errorTree=allNodes(ExtractionRecords({ctx,data:errorData,store:{},t:key=>key,locale:'en'}))
  assert.ok(errorTree.some(node=>node.children?.includes('Source quote mismatch')))
  assert.equal(errorTree.some(node=>node.children?.includes('extractionLog')),false)
  const data={...errorData,errors:[],runs:[{id:'record',state:'failed',logAvailable:true,parentSessionId:'parent',sessionId:'child',startedAt:'start',inputCount:1}]}
  let closed=false
  const tree=allNodes(ExtractionRecords({ctx,data,store:{closeSidebar(){closed=true}},t:key=>key,locale:'en'}))
  tree.find(node=>node.type==='button'&&node.children.includes('extractionLog')).props.onClick()
  assert.deepEqual(addresses,[{parentSessionId:'parent',childSessionId:'child',mode:'continuable'}])
  assert.equal(closed,true)
  const background={extraction:{...data, counts:[]},jobs:[{name:'memory-extraction'},{name:'backup',enabled:true}]}
  assert.equal(backgroundState(background),'extractionIdle')
  assert.equal(backgroundState({jobs:background.jobs,extraction:{enabled:true,hasPending:true}}),'extractionQueued')
  background.jobs[0].lastError='Execution failed before queue processing'
  assert.equal(backgroundState(background),'extractionAttention')
  assert.equal(backgroundState({...background,extraction:{...background.extraction,running:true}}),'extractionRunning')
  delete background.jobs[0].lastError
  background.jobs[1].lastError='Backup failed'
  assert.equal(backgroundState(background),'extractionAttention')
  const modules=allNodes(BackgroundStatus({ctx,state:{background},store:{},t:key=>key,locale:'en'})).filter(node=>node.props.className==='pac-background-job')
  assert.deepEqual(modules.map(node=>node.props.key),['memory-extraction','backup'])
  assert.equal(modules.some(node=>node.props.open),false)
  assert.ok(allNodes(modules[1]).some(node=>node.children.includes('Backup failed')))
  const history = {...background,jobs:[{name:'history',enabled:true}],history:{dsh:{imported:0},codex:{rollouts:{evidenceImported:3}}}}
  const historyRows = allNodes(BackgroundStatus({ctx,state:{background:history},store:{},t:key=>key,locale:'en'}))
  assert.deepEqual(historyRows.filter(row=>row.props.label?.endsWith('ImportedRecords')).map(row=>[row.props.label,row.props.value]), [
    ['jobDshImportedRecords','0'],
    ['jobCodexImportedRecords','3'],
  ])
})
