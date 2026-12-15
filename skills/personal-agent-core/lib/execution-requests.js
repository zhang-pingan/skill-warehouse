/** Durable ownership of request preparation, target occupancy and multi-stage dispatch. */
import os from 'node:os'
import { newId, nowIso, parseJson } from './ids.js'

const terminal = new Set(['succeeded','failed','cancelled','interrupted'])
const targetOperation = row => row.executor_kind !== 'codex' || ['turn/start','turn/steer'].includes(row.method)
const lostOwnership = () => Object.assign(new Error('执行请求的派发所有权已变化，请回读原请求；不会继续派发。'), { code:'EXECUTION_REQUEST_OWNER_CHANGED' })

/** All identities through which the same discovered work can be selected. */
export function executionTargetResources(target) {
  return [...new Set([target?.taskId && `task:${target.taskId}`, target?.sessionRefId && `session:${target.sessionRefId}`,
    target?.sessionId && `native:${target.sourceSystem}:${target.sessionId}`, target?.sourceKey && `source:${target.sourceKey}`,
    target?.sessionTaskId && `source:history:${target.sessionTaskId}`].filter(Boolean))]
}

export class ExecutionRequests {
  constructor(service) { this.service=service; this.db=service.database.db; this.host=os.hostname() }

  executions(triggerId) {
    return this.db.prepare(`SELECT e.*,o.method,o.outbox_state,o.attempt_count,o.sent_at,o.acknowledged_at,o.external_result_json,r.trigger_id FROM executions e
      JOIN route_decisions r USING(route_decision_id) LEFT JOIN outbox o USING(execution_id)
      WHERE r.trigger_id=? ORDER BY e.attempt_no DESC,e.rowid DESC`).all(triggerId)
  }

  /** Return the objective operation, or explicit request progress; thread setup never reports task success. */
  result(triggerId) {
    const request=this.db.prepare('SELECT * FROM execution_requests WHERE trigger_id=?').get(triggerId)
    const executions=this.executions(triggerId), operation=executions.find(targetOperation)
    if (operation) {
      const codex=operation.executor_kind==='codex'
      const recovery=codex && operation.result_class==='inspected_interruption' ? this.service.codexRecovery.recovered(operation.execution_id) : null
      const taskSubmitted = codex ? operation.outbox_state==='acknowledged' && (!request || !!request.operation_accepted)
        : operation.executor_kind==='internal' || !!request?.operation_accepted || operation.execution_state==='succeeded'
      const requestState = taskSubmitted ? 'submitted' : terminal.has(operation.execution_state) ? 'closed'
        : ['reconciling','dispatch_unknown'].includes(operation.execution_state) ? 'reconciling' : 'dispatching'
      const protection=codex && !terminal.has(operation.execution_state) ? this.db.prepare(`SELECT c.instance_id AS connectionOwner,
        l.lease_state AS writeLeaseState,(SELECT count(*) FROM execution_request_claims WHERE trigger_id=?) AS targetClaims
        FROM executions e LEFT JOIN codex_execution_connections c USING(execution_id)
        LEFT JOIN leases l ON l.execution_id=e.execution_id AND l.mode='write' WHERE e.execution_id=?`).get(triggerId,operation.execution_id) : null
      if (protection && operation.execution_state==='reconciling') {
        const observed=this.service.codexRecovery.latestRunning(operation.execution_id)
        if (observed) Object.assign(protection,{lastRunningObservation:observed,subscriptionState:'unconfirmed'})
      }
      const unknown=operation.outbox_state==='uncertain' || recovery?.previousState==='uncertain'
      const needsReconciliation=['reconciling','dispatch_unknown'].includes(operation.execution_state) || operation.outbox_state==='uncertain'
      return { repeated:true,triggerId,requestState,taskSubmitted,
        ...(protection && {protection}),
        ...(codex && {dispatchState:operation.outbox_state,rpcAcknowledged:!!operation.acknowledged_at,
          receiptOrigin:operation.acknowledged_at?'rpc':taskSubmitted?'native':null,
          rpcResultRecorded:operation.external_result_json!==null,needsReconciliation,
          submissionState:taskSubmitted?'submitted':unknown?'unknown':terminal.has(operation.execution_state)?'not_submitted':'pending'}),
        ...(recovery && {recovery,retryRequiresNewRequestId:true,reason:'已按人工核验结果结束跟踪。如需重新执行，请使用新的 requestId。'}),
        ...(!taskSubmitted && !recovery && {pending:requestState==='dispatching',incomplete:true,attentionRequired:needsReconciliation}),
        routeDecisionId:operation.route_decision_id,taskId:operation.task_id,executionId:operation.execution_id,executionState:operation.execution_state,worker:operation.executor_kind,
        result:parseJson(this.db.prepare('SELECT result_json FROM execution_results WHERE execution_id=?').get(operation.execution_id)?.result_json,null) }
    }
    if (!executions.length && (!request || request.request_state==='retryable')) return null
    const pending=!!request?.owner_token && ['preparing','dispatching'].includes(request.request_state)
    const last=executions[0]
    return { repeated:true,triggerId,requestState:request?.request_state??'reconciling',taskSubmitted:false,
      pending,incomplete:true,attentionRequired:!pending,executionId:null,executionState:null,result:null,
      taskId:request?.task_id??last?.task_id??null,routeDecisionId:last?.route_decision_id??null,worker:request?.worker??last?.executor_kind??null,
      controlExecutions:executions.map(row=>({executionId:row.execution_id,method:row.method,state:row.execution_state,dispatchState:row.outbox_state})),
      reason:pending?'同一执行请求正在准备或派发，请使用相同参数和 requestId 回读。':request?.request_state==='closed'?'本次任务派发已关闭，请核对已有目标并使用新的 requestId 继续。':'请求尚未完成实际任务派发，请核对控制操作并通过 operator 恢复处理；不会自动重发。' }
  }

  /** Inspect shared claims; a correction may only pass the submitted, active Codex turn it will later be authorized to steer. */
  conflict(target,args,{reservation=args._triggerId??null}={}) {
    for (const key of executionTargetResources(target)) {
      const rows=this.db.prepare(`SELECT r.*,e.execution_state,o.method FROM execution_request_claims c JOIN execution_requests r USING(trigger_id)
        LEFT JOIN executions e ON e.execution_id=r.operation_execution_id LEFT JOIN outbox o ON o.execution_id=e.execution_id WHERE c.resource_key=? AND c.trigger_id IS NOT ?`).all(key,reservation)
      for (const row of rows) {
        const correction=(target.sourceSystem??row.worker)==='codex' && args.worker!=='internal' && args.kind==='correction' && args.sessionAction!=='new' && args.sessionAction!=='fork' && !args.forceFork
          && row.request_state==='submitted' && row.method==='turn/start' && ['running','waiting_approval','waiting_user'].includes(row.execution_state)
        if (!correction) return row
      }
    }
    return null
  }

  /** Claim in the caller's short admission transaction, before taking a workspace lease. */
  claim(args) {
    const current=this.db.prepare('SELECT * FROM execution_requests WHERE trigger_id=?').get(args._triggerId)
    if (current?.owner_token) {
      if (current.owner_token!==args._executionAdmission.token) return this.result(args._triggerId)
      this.assertOwner(args); return null
    }
    if (current && current.request_state!=='retryable') return this.result(args._triggerId)
    const token=newId('owner')
    this.db.prepare(`INSERT INTO execution_requests(trigger_id,owner_instance_id,owner_token,owner_pid,owner_host,request_state,worker,updated_at)
      VALUES(?,?,?,?,?,'preparing',?,?) ON CONFLICT(trigger_id) DO UPDATE SET owner_instance_id=excluded.owner_instance_id,owner_token=excluded.owner_token,
      owner_pid=excluded.owner_pid,owner_host=excluded.owner_host,request_state='preparing',lease_id=NULL,failure_code=NULL,updated_at=excluded.updated_at`)
      .run(args._triggerId,this.service.ledger.instanceId,token,process.pid,this.host,args.worker,nowIso())
    args._executionAdmission.token=token
    this.addClaims(args,executionTargetResources(args._taskAssociation?.target??args._executionTarget))
    return null
  }

  assertOwner(args) {
    const row=this.db.prepare('SELECT owner_instance_id,owner_token FROM execution_requests WHERE trigger_id=?').get(args._triggerId)
    if (!row || row.owner_token!==args._executionAdmission.token || row.owner_instance_id!==this.service.ledger.instanceId) throw lostOwnership()
  }

  addClaims(args,keys) {
    this.assertOwner(args)
    for (const key of keys) {
      const existing=this.db.prepare('SELECT trigger_id FROM execution_request_claims WHERE resource_key=? AND trigger_id<>?').get(key,args._triggerId)
      if (existing) {
        // Authorized steer retains the original turn's claim; it cannot transfer dispatch ownership.
        if (args.kind==='correction') continue
        throw Object.assign(new Error('目标正在被其他请求派发。'), {code:'EXECUTION_SESSION_BUSY'})
      }
      this.db.prepare('INSERT OR IGNORE INTO execution_request_claims VALUES(?,?)').run(key,args._triggerId)
    }
  }

  /** Link the objective Execution and retain target claims until its terminal state. */
  planned(args,executionId,method) {
    this.assertOwner(args)
    const operation=args.worker!=='codex'||['turn/start','turn/steer'].includes(method)
    const taskId=this.db.prepare('SELECT task_id FROM executions WHERE execution_id=?').get(executionId).task_id
    this.addClaims(args,[`task:${taskId}`])
    this.db.prepare('UPDATE execution_requests SET request_state=?,task_id=?,operation_execution_id=COALESCE(?,operation_execution_id),operation_accepted=?,updated_at=? WHERE trigger_id=?')
      .run(args.worker==='internal'?'submitted':'dispatching',taskId,operation?executionId:null,args.worker==='internal'?1:0,nowIso(),args._triggerId)
  }

  /** Record confirmed input independently of execution allocation and terminal outcome. */
  submitted(executionId) {
    this.db.prepare("UPDATE execution_requests SET operation_accepted=1,request_state='submitted',updated_at=? WHERE operation_execution_id=?").run(nowIso(),executionId)
  }

  /** Reserve a returned native session in the same transaction as the validated receipt. */
  bindSession(executionId,session) {
    const run=this.db.prepare(`SELECT q.* FROM execution_requests q JOIN route_decisions r USING(trigger_id) JOIN executions e USING(route_decision_id) WHERE e.execution_id=?`).get(executionId)
    if (!run?.owner_token) return
    const execution=this.db.prepare('SELECT e.execution_state,o.method FROM executions e LEFT JOIN outbox o USING(execution_id) WHERE execution_id=?').get(executionId)
    if (run.operation_execution_id===executionId && terminal.has(execution.execution_state)) return
    const args={_triggerId:run.trigger_id,_executionAdmission:{token:run.owner_token},kind:execution.method==='turn/steer'?'correction':null}
    this.addClaims(args,[`session:${session.sessionRefId}`,`native:${session.system}:${session.externalId}`])
  }

  /** Release request claims only when the actual operation reaches a terminal state. */
  settled(executionId,state) {
    if (['dispatch_unknown','reconciling'].includes(state)) {
      this.db.prepare("UPDATE execution_requests SET request_state='reconciling' WHERE operation_execution_id=? AND operation_accepted=0").run(executionId)
    }
    if (!terminal.has(state)) return
    this.db.prepare('DELETE FROM execution_request_claims WHERE trigger_id IN (SELECT trigger_id FROM execution_requests WHERE operation_execution_id=?)').run(executionId)
    this.db.prepare(`UPDATE execution_requests SET owner_token=NULL,owner_instance_id=NULL,
      request_state=CASE WHEN operation_accepted=1 THEN 'submitted' ELSE 'closed' END,updated_at=? WHERE operation_execution_id=?`).run(nowIso(),executionId)
  }

  releasePreparationLease(row) {
    if (!row.lease_id) return
    const lease=this.db.prepare('SELECT * FROM leases WHERE lease_id=?').get(row.lease_id)
    if (lease && lease.owner_instance_id===row.owner_instance_id && !lease.execution_id && ['active','recovery_hold'].includes(lease.lease_state)) this.service.ledger.releaseLease(lease.lease_id,'quiescent')
  }

  /** Finish only this owner's attempt; no-Execution failures are retryable, external uncertainty keeps claims. */
  finish(args,error=null) {
    if (!args._executionAdmission?.token) return
    this.service.database.transaction(()=>{
      const row=this.db.prepare('SELECT * FROM execution_requests WHERE trigger_id=?').get(args._triggerId)
      if (row?.owner_token!==args._executionAdmission.token) return
      const executions=this.executions(args._triggerId), operation=executions.find(targetOperation)
      if (operation) {
        // The transport has drained. Keep the target claims and connection, but no RPC can still submit input.
        if (operation.outbox_state==='uncertain') this.db.prepare(`UPDATE execution_requests SET owner_token=NULL,owner_instance_id=NULL,
          request_state='reconciling',updated_at=? WHERE trigger_id=?`).run(nowIso(),args._triggerId)
        return
      }
      this.releasePreparationLease(row)
      const safe=!executions.length || executions.every(item=>item.outbox_state==='failed'||item.outbox_state==='cancelled')
      const state=!executions.length?'retryable':safe?'closed':executions.some(item=>item.outbox_state==='uncertain'||item.outbox_state==='sending')?'reconciling':'interrupted'
      this.db.prepare('UPDATE execution_requests SET owner_token=NULL,owner_instance_id=NULL,request_state=?,failure_code=?,updated_at=? WHERE trigger_id=?')
        .run(state,error?.code??error?.name??null,nowIso(),args._triggerId)
      if (safe) this.db.prepare('DELETE FROM execution_request_claims WHERE trigger_id=?').run(args._triggerId)
    })
  }

  recoverDeadOwners() {
    this.service.ownership.reap()
  }

  /** Pending is proof of non-delivery only before the first claim. */
  cancelUnsent(execution, reason) {
    if (execution.execution_state!=='dispatch_pending' || execution.outbox_state!=='pending' ||
      execution.attempt_count!==0 || execution.sent_at || execution.acknowledged_at || execution.external_result_json) return false
    const changed=this.db.prepare(`UPDATE outbox SET outbox_state='cancelled',last_error=?
      WHERE execution_id=? AND outbox_state='pending' AND attempt_count=0 AND sent_at IS NULL
      AND acknowledged_at IS NULL AND external_result_json IS NULL`).run(reason,execution.execution_id)
    if (changed.changes!==1) throw lostOwnership()
    this.service.ledger.transitionExecution(execution.execution_id,'cancelled',{expectedState:'dispatch_pending',resultClass:'not_sent'})
    this.releaseBoundLease(execution.execution_id,'quiescent')
    return true
  }

  releaseBoundLease(executionId,proof) {
    for (const lease of this.db.prepare(`SELECT lease_id FROM leases WHERE execution_id=?
      AND mode='write' AND lease_state IN ('active','recovery_hold')`).all(executionId)) {
      this.service.ledger.releaseLease(lease.lease_id,proof)
    }
  }

  /** Recover schema 5 cancellations that left a bound lease after a pre-claim crash. */
  repairCancelled() {
    const rows=this.db.prepare(`SELECT e.execution_id FROM executions e JOIN route_decisions r USING(route_decision_id)
      JOIN execution_requests q ON q.trigger_id=r.trigger_id AND q.operation_execution_id=e.execution_id
      JOIN outbox o ON o.execution_id=e.execution_id JOIN leases l ON l.execution_id=e.execution_id AND l.lease_id=q.lease_id
      WHERE q.owner_token IS NULL AND e.execution_state='cancelled' AND o.outbox_state='cancelled'
      AND o.attempt_count=0 AND o.sent_at IS NULL AND o.acknowledged_at IS NULL AND o.external_result_json IS NULL
      AND l.lease_state IN ('active','recovery_hold') AND q.operation_accepted=0`).all()
    for (const row of rows) {
      this.releaseBoundLease(row.execution_id,'quiescent')
      this.settled(row.execution_id,'cancelled')
    }
  }

  /** A failed pre-send check may only cancel this instance's unclaimed row. */
  cancelPending(executionId,args,reason) {
    this.service.database.transaction(()=>{
      const row=this.db.prepare('SELECT e.execution_state,o.* FROM executions e JOIN outbox o USING(execution_id) WHERE execution_id=?').get(executionId)
      if (row?.outbox_state!=='pending') return
      if (args) this.assertOwner(args)
      this.cancelUnsent(row,reason)
    })
  }

  /** Fence a drained instance or dead process and preserve every possible external effect. */
  abandon(row) {
    this.service.database.transaction(()=>{
      const current=this.db.prepare('SELECT * FROM execution_requests WHERE trigger_id=?').get(row.trigger_id)
      if (current?.owner_token!==row.owner_token) return
      if (!this.executions(row.trigger_id).length) {
        this.releasePreparationLease(current)
        this.db.prepare("UPDATE execution_requests SET request_state='retryable',owner_token=NULL,owner_instance_id=NULL,updated_at=? WHERE trigger_id=?").run(nowIso(),row.trigger_id)
        this.db.prepare('DELETE FROM execution_request_claims WHERE trigger_id=?').run(row.trigger_id)
      } else {
        this.releasePreparationLease(current)
        for (const execution of this.executions(row.trigger_id)) {
          if (terminal.has(execution.execution_state)) continue
          if (this.cancelUnsent(execution,'Dispatch owner stopped before send')) continue
          if (execution.execution_state==='planned' && !execution.outbox_state) {
            this.service.ledger.transitionExecution(execution.execution_id,'cancelled')
            this.releaseBoundLease(execution.execution_id,'quiescent')
          } else {
            if (['pending','sending'].includes(execution.outbox_state)) this.db.prepare("UPDATE outbox SET outbox_state='uncertain',last_error='Dispatch owner stopped while sending' WHERE execution_id=?").run(execution.execution_id)
            if (execution.execution_state==='dispatch_pending') this.service.ledger.transitionExecution(execution.execution_id,'dispatch_unknown')
            if (execution.execution_state!=='reconciling') this.service.ledger.transitionExecution(execution.execution_id,'reconciling')
            const lease=this.db.prepare("SELECT lease_id FROM leases WHERE execution_id=? AND lease_state='active'").get(execution.execution_id)
            if (lease) this.service.ledger.holdLease(lease.lease_id,'dispatch_owner_stopped')
          }
        }
        this.db.prepare("UPDATE execution_requests SET request_state=CASE WHEN operation_execution_id IS NULL THEN 'reconciling' ELSE request_state END,owner_token=NULL,owner_instance_id=NULL,updated_at=? WHERE trigger_id=?").run(nowIso(),row.trigger_id)
      }
    })
  }

  /** Operator inspection closes incomplete dispatch without deleting receipts or resending any stage. */
  reconcile({triggerId,proof,acceptanceSummary}) {
    if (!['quiescent','process_dead','isolated_worktree'].includes(proof) || !String(acceptanceSummary??'').trim()) throw new Error('Recovery requires explicit quiescence proof and inspection notes')
    return this.service.database.transaction(()=>{
      const row=this.db.prepare('SELECT * FROM execution_requests WHERE trigger_id=?').get(triggerId)
      if (!row) throw new Error('Incomplete execution request does not exist')
      if (row.owner_token) throw new Error('Request still has a dispatch owner; stop and drain it before recovery')
      const controls=this.executions(triggerId)
      if (row.operation_execution_id || controls.some(targetOperation)) throw new Error('Reconcile the actual task Execution instead')
      if (!controls.length || controls.some(item=>!['thread/start','thread/fork','thread/resume'].includes(item.method))) throw new Error('No verifiable control operation to reconcile')
      if (row.request_state==='closed' && this.db.prepare("SELECT 1 FROM events WHERE aggregate_id=? AND event_type='execution.request_reconciled'").get(triggerId)) {
        return {...this.result(triggerId),reconciled:true,retryRequiresNewRequestId:true}
      }
      for (const execution of controls) {
        if (this.cancelUnsent(execution,'Operator confirmed no dispatch')) continue
        this.db.prepare("UPDATE outbox SET outbox_state='cancelled',last_error='Operator confirmed quiescence' WHERE execution_id=? AND outbox_state IN ('pending','sending','uncertain')").run(execution.execution_id)
        if (!terminal.has(execution.execution_state)) {
          if (execution.execution_state==='dispatch_pending') this.service.ledger.transitionExecution(execution.execution_id,'dispatch_unknown')
          if (execution.execution_state!=='reconciling') this.service.ledger.transitionExecution(execution.execution_id,'reconciling')
          this.service.ledger.transitionExecution(execution.execution_id,'interrupted',{resultClass:'inspected_interruption'})
        }
        this.releaseBoundLease(execution.execution_id,proof)
      }
      this.releasePreparationLease(row)
      this.db.prepare("UPDATE execution_requests SET request_state='closed',owner_token=NULL,owner_instance_id=NULL,updated_at=? WHERE trigger_id=?").run(nowIso(),triggerId)
      this.db.prepare('DELETE FROM execution_request_claims WHERE trigger_id=?').run(triggerId)
      this.service.ledger.appendEvent('execution_request',triggerId,'execution.request_reconciled',{proof,acceptanceSummary})
      return {...this.result(triggerId),reconciled:true,retryRequiresNewRequestId:true}
    })
  }

  dispose() {
    for (const row of this.db.prepare('SELECT * FROM execution_requests WHERE owner_instance_id=? AND owner_token IS NOT NULL').all(this.service.ledger.instanceId)) this.abandon(row)
  }
}
