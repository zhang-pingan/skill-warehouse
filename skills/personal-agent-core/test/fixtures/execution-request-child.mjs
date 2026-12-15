/** Crash fixture: synthetic ledger, real discovery thread and inert adapters, coordinated over IPC. */
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { PersonalAgentService } from '../../lib/service.js'
import { resolveConfig } from '../../lib/config.js'

const [root,stage,requestText]=process.argv.slice(2)
const service=new PersonalAgentService(resolveConfig({dataDir:path.join(root,'data'),codexHome:path.join(root,'codex'),wechatLockDir:path.join(root,'locks'),allowedWorkspaceRoots:[root],historySyncOnStart:false,memoryExtractionEnabled:false,inboxRetryEnabled:false,semanticRoutingEnabled:false,routeCandidateLimit:50,codexWorkerEnabled:true,defaultWorkerPriority:'codex'},{}))
await service.initialize()
const pause=async()=>{process.send({stage,pid:process.pid});await new Promise(()=>{})}
const calls=[]
const adapter={initialized:true,connectionEpoch:1,adapterInstanceId:'crash-fixture',close:async()=>{},request:async(method,params)=>{
  calls.push(method)
  if(method==='thread/start')return {cwd:args.workspacePath,runtimeWorkspaceRoots:[args.workspacePath],thread:{id:'crash-thread',cwd:args.workspacePath}}
  if(method==='turn/start'&&stage==='sending')await pause()
  if(method==='turn/start'&&['approval','running','waiting_user'].includes(stage))return {thread:{id:'crash-thread'},turn:{id:'crash-turn',status:'inProgress'}}
  if(method==='turn/start')throw new Error('Crash fixture must stop before submitting task')
  throw new Error('Unexpected '+method)
}}
service.adapter=service.dispatcher.adapter=service.approvals.adapter=adapter
service.context={subagents:{startActivation:async()=>{throw new Error('Crash fixture must not start a worker')}}}
service.flags.set('codex.daemon.connect',true);service.flags.set('codex.new_thread.execute',true)
if(stage==='reset') {
  adapter.close=pause
  service.initializeMemory({confirmed:true})
  await service.memoryInitializationOperation
} else if(stage==='pre-send') {
  const dispatch=service.dispatcher.dispatchOnce.bind(service.dispatcher)
  service.dispatcher.dispatchOnce=async (limit,opts)=>{
    const item=service.database.db.prepare('SELECT * FROM outbox WHERE outbox_id=?').get(opts.outboxId)
    if(item.method==='turn/start'&&item.outbox_state==='pending')await pause()
    return dispatch(limit,opts)
  }
} else if(stage==='baseline') {
  const realpath=fs.realpath
  fs.realpath=async(...args)=>{if(args[0]===root&&service.database.db.prepare("SELECT 1 FROM leases WHERE lease_state='active'").get())await pause();return realpath(...args)}
  syncBuiltinESMExports()
} else if(stage==='control') {
  const canonical=service.canonicalWorkspacePath.bind(service)
  service.canonicalWorkspacePath=async(...args)=>{
    if(calls.includes('thread/start')&&service.database.db.prepare("SELECT 1 FROM executions WHERE result_class='control_acknowledged'").get())await pause()
    return canonical(...args)
  }
}
const args=JSON.parse(requestText)
await service.operate(args,{agent:{session:{id:'request-owner',seq:0,header:{cwd:root}}},callerWorkspaceRoot:root,codexMutationAuthority:args.worker===undefined})
if (stage==='running' || stage==='waiting_user') {
  const {execution_id:id}=service.database.db.prepare("SELECT execution_id FROM outbox WHERE method='turn/start'").get()
  if (stage==='waiting_user') service.ledger.transitionExecution(id,'waiting_user',{expectedState:'running'})
  await pause()
}
if (stage==='approval') {
  await service.onServerRequest({handle:{adapterInstanceId:adapter.adapterInstanceId,connectionEpoch:1,externalRequestId:7},
    method:'item/fileChange/requestApproval',params:{threadId:'crash-thread',turnId:'crash-turn'}})
  await pause()
}
throw new Error('Crash fixture unexpectedly completed')
