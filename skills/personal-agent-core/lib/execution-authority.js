/** Revalidate the selected operation independently from discovery and worker selection. */
import { assertExecutionTargetScope } from './execution-scope.js'
import { realpathSync, statSync } from 'node:fs'
import { directoryWithin } from './worker-workspace.js'
import { nowIso } from './ids.js'

export function currentSettings(service) {
  const row=service.database.db.prepare('SELECT settings_json FROM runtime_settings WHERE singleton=1').get()
  return row ? {...service.config,...JSON.parse(row.settings_json)} : service.config
}

function directory(value) {
  const resolved=realpathSync.native(value)
  if (!statSync(resolved).isDirectory()) throw new Error('workspacePath must be an existing directory')
  return resolved
}

/** Resolve actual directories outside the write transaction. Compare the permission inputs again under the writer lock. */
export function executionAuthority(service,args,{method,params,feature,signal,executionId,leaseId}={}) {
  const native=args.worker==='codex'
  const external=native || args.worker==='dsh_subagent'
  const settings=currentSettings(service)
  const roots=external ? settings.allowedWorkspaceRoots : []
  const admission=args._executionAdmission
  const caller=admission?.callerWorkspaceRoot
  // Resume obtains the authoritative cwd from the server. A stale history path cannot authorize the following turn.
  const selected=method==='thread/resume' ? null : params?.cwd ?? args.workspacePath
  if (selected) {
    const actual=directory(selected)
    if (actual!==selected) throw Object.assign(new Error('工作目录在派发前发生变化，请重新选择目录。'),{code:'EXECUTION_DIRECTORY_CHANGED'})
    if (roots.length && !roots.some(root=>directoryWithin(directory(root),actual))) {
      throw Object.assign(new Error('工作目录已不在允许范围内，请核对工作目录白名单。'),{code:'WORKER_WORKSPACE_NOT_ALLOWED'})
    }
    if (caller && !(native && admission.codexMutationAuthority) && !directoryWithin(directory(caller),actual)) {
      if (!native || !service.isAssistantSession(admission.callerId)) throw new Error('workspacePath is outside the caller workspace')
    }
  }
  return () => {
    signal?.throwIfAborted()
    service.workerLifetime.signal.throwIfAborted()
    service.assertMemoryAvailable()
    if (admission?.token) service.executionRequests.assertOwner(args)
    const target=admission?.target ?? args.association ?? args._taskAssociation?.target ?? args._executionTarget
    assertExecutionTargetScope(service,args,target)
    const latest=currentSettings(service)
    service.flags.assert('task.native')
    if (external && JSON.stringify(roots)!==JSON.stringify(latest.allowedWorkspaceRoots)) {
      throw Object.assign(new Error('工作目录权限已变化，请重新核对执行目录。'),{code:'WORKER_WORKSPACE_NOT_ALLOWED'})
    }
    if (native) {
      if (!latest.codexWorkerEnabled) throw new Error('Codex worker is disabled by plugin configuration')
      if (admission && !admission.codexMutationAuthority && !caller && !service.isAssistantSession(admission.callerId)) throw new Error('Agent-bound caller workspace context is required for execution requests')
      if (method) {
        service.flags.assert('codex.daemon.connect')
        service.flags.assert(feature ?? ({'thread/start':'codex.new_thread.execute','thread/fork':'routing.fork','turn/steer':'control.steer'})[method] ?? 'routing.resume')
        if (method==='turn/steer' && !service.activeTurnWorkspaceAuthority({taskId:args.taskId,threadId:params.threadId,turnId:params.expectedTurnId,workspacePath:selected})) throw new Error('Codex steer has lost active workspace authority')
        if (executionId && (!service.adapter.initialized || !service.ownership.current(executionId))) throw new Error('Codex connection changed before dispatch')
      }
    } else if (external) {
      if (!latest.dshWorkerEnabled) throw new Error('DSH worker is disabled by plugin configuration')
      const preset=args.agentPreset ?? 'standard'
      if (!args.continuation && !latest.dshWorkerPresets.includes(preset)) throw new Error(`DSH worker preset is not allowed: ${preset}`)
    }
    if (leaseId && !service.database.db.prepare(`SELECT 1 FROM leases WHERE lease_id=? AND execution_id=? AND owner_instance_id=?
      AND lease_state='active' AND expires_at>? AND resource_key=?`).get(leaseId,executionId,service.ledger.instanceId,nowIso(),`workspace:${selected}`)) {
      throw new Error('Active write lease is required')
    }
  }
}

/** Serialize authorization and synchronous handoff with settings changes. Await the reply only after COMMIT. */
export function startAuthorized(database,check,start) {
  let operation
  database.transaction(()=>{
    check()
    operation=start()
  })
  return operation
}
