/** Native evidence belongs to one executor pair. A thread alone cannot identify a dispatch. */
import { nowIso, parseJson, sha256 } from './ids.js'
import { captureWorkspaceBaseline } from './workspace-baseline.js'

const terminal = { completed:'succeeded', failed:'failed', interrupted:'interrupted' }
const validId = value => typeof value==='string' && !!value.trim()
const unsafe = message => Object.assign(new Error(message),{code:'CODEX_RECOVERY_UNSAFE',statusCode:409})

export class CodexRecovery {
  constructor(service) {
    this.service=service
    this.db=service.database.db
    this.active=new Map()
  }

  refs(id) {
    return this.db.prepare(`SELECT s.source_kind,s.external_id FROM execution_sessions x JOIN session_refs s USING(session_ref_id)
      WHERE x.execution_id=? AND x.role='executor' AND s.system='codex' ORDER BY s.session_ref_id`).all(id)
  }

  turnOwners(turnId) {
    return this.db.prepare(`SELECT e.* FROM execution_sessions x JOIN session_refs s USING(session_ref_id) JOIN executions e USING(execution_id)
      WHERE x.role='executor' AND s.system='codex' AND s.source_kind='app_server_turn' AND s.external_id=? AND e.executor_kind='codex'`).all(turnId)
  }

  /** Conflicting broadcasts before the reply invalidate the provisional identity across restarts. */
  conflictingNotification({dispatch,params,inboxId}) {
    if (!dispatch || !validId(params?.turn?.id)) return false
    const id=dispatch.executionId
    const prior=this.refs(id).find(ref=>ref.source_kind==='app_server_turn')
    if (!prior || prior.external_id===params.turn.id || !this.service.ownership.current(id)) return false
    if (!this.db.prepare("SELECT 1 FROM events WHERE aggregate_id=? AND event_type='execution.turn_conflict'").get(id)) {
      this.service.ledger.appendEvent('execution',id,'execution.turn_conflict',{
        threadId:params.threadId,prior:prior.external_id,conflicting:params.turn.id,inboxId,
      })
    }
    return true
  }

  /** Check the original intent and reject contradictory replies, including an early notification followed by another Turn. */
  identity(id) {
    const refs=this.refs(id)
    const threads=refs.filter(r=>r.source_kind==='app_server_thread'), turns=refs.filter(r=>r.source_kind==='app_server_turn')
    if (threads.length!==1 || turns.length!==1) return null
    const threadId=threads[0].external_id, turnId=turns[0].external_id
    if (!validId(threadId) || !validId(turnId) || this.turnOwners(turnId).length!==1) return null
    const rows=this.db.prepare('SELECT * FROM outbox WHERE execution_id=?').all(id)
    if (rows.length>1) return null
    const item=rows[0]
    if (item) {
      const reply=parseJson(item.external_result_json)
      if (item.method!=='turn/start' || parseJson(item.params_json)?.threadId!==threadId || sha256(item.params_json)!==item.params_hash ||
        (item.external_result_json && !reply) || [reply?.threadId,reply?.thread?.id].some(value=>value!==undefined && value!==threadId) ||
        [reply?.turnId,reply?.turn?.id].some(value=>value!==undefined && value!==turnId)) return null
      if (item.outbox_state==='uncertain' && (!item.sent_at || !item.attempt_count ||
        this.db.prepare("SELECT 1 FROM events WHERE aggregate_id=? AND event_type='execution.turn_conflict'").get(id))) return null
      if (item.outbox_state==='pending' && this.db.prepare('SELECT 1 FROM execution_requests WHERE operation_execution_id=?').get(id)) return null
    }
    return {threadId,turnId}
  }

  /** A live pending RPC is local-only. Uncorrelated broadcasts on reused threads must wait for the reply. */
  attachEarly(params,dispatch) {
    if (!dispatch || !validId(params.threadId) || !validId(params.turn?.id)) return null
    const id=dispatch.executionId
    const row=this.db.prepare(`SELECT e.*,o.params_json,o.params_hash FROM executions e JOIN outbox o USING(execution_id)
      JOIN execution_requests q ON q.operation_execution_id=e.execution_id JOIN codex_execution_connections c USING(execution_id)
      WHERE e.execution_id=? AND e.execution_state='dispatch_pending' AND o.outbox_state='sending' AND o.method='turn/start'
      AND q.owner_token IS NOT NULL AND q.owner_instance_id=? AND c.instance_id=q.owner_instance_id AND o.outbox_id=?`)
      .get(id,this.service.ownership.id,dispatch.outboxId)
    if (!row || !this.service.ownership.current(id)) return null
    const refs=this.refs(id), intent=parseJson(row.params_json)
    if (sha256(row.params_json)!==row.params_hash || intent?.responsesapiClientMetadata?.personalAgentTaskId!==row.task_id ||
      intent.responsesapiClientMetadata.personalAgentRouteDecisionId!==row.route_decision_id || intent.threadId!==params.threadId || refs.length!==1 || refs[0].source_kind!=='app_server_thread' || refs[0].external_id!==params.threadId) return null
    const metadata=params.turn.responsesapiClientMetadata ?? params.responsesapiClientMetadata
    if (metadata) {
      if (metadata.personalAgentTaskId!==row.task_id || metadata.personalAgentRouteDecisionId!==row.route_decision_id) return null
    } else {
      const created=this.db.prepare(`SELECT 1 FROM executions e JOIN outbox o USING(execution_id)
        WHERE e.route_decision_id=? AND e.task_id=? AND e.result_class='control_acknowledged' AND o.method='thread/start'
        AND o.outbox_state='acknowledged' AND json_extract(o.external_result_json,'$.thread.id')=?`).get(row.route_decision_id,row.task_id,params.threadId)
      if (!created || this.db.prepare(`SELECT 1 FROM session_refs s JOIN execution_sessions x USING(session_ref_id)
        JOIN outbox o USING(execution_id) WHERE s.system='codex' AND s.external_id=? AND s.source_kind='app_server_thread'
        AND x.role='executor' AND o.method='turn/start' AND x.execution_id<>?`).get(params.threadId,id)) return null
    }
    const turn=this.service.ledger.upsertSession({system:'codex',externalId:params.turn.id,sourceKind:'app_server_turn',durability:'durable'})
    this.service.ledger.attachExecutionSession(id,turn.sessionRefId,{role:'executor'})
    return row
  }

  /** Record each exact running observation even when submission was already acknowledged. */
  observeRunning(id,pair,source) {
    const {ownership,ledger}=this.service
    const connection=ownership.connection()
    if (!ownership.current(id,connection)) throw unsafe('Codex connection changed before recording the running Turn')
    return ledger.appendEvent('execution',id,'execution.native_running_observed',{
      ...pair,status:'inProgress',source,instanceId:ownership.id,...connection,
    })
  }

  /** Compare immutable event IDs. Insertion order is local to the ledger and does not depend on clock precision. */
  latestRunning(id) {
    const row=this.db.prepare(`SELECT event_id,payload_json FROM events WHERE aggregate_type='execution'
      AND aggregate_id=? AND event_type='execution.native_running_observed' ORDER BY rowid DESC LIMIT 1`).get(id)
    return row ? {...parseJson(row.payload_json),eventId:row.event_id} : null
  }

  /** Native confirmation clears uncertainty without fabricating an RPC result or acknowledgement time. */
  confirm(id,pair,status,source) {
    const item=this.db.prepare("SELECT * FROM outbox WHERE execution_id=? AND outbox_state='uncertain' AND method='turn/start'").get(id)
    if (!item) return
    this.db.prepare("UPDATE outbox SET outbox_state='acknowledged' WHERE outbox_id=?").run(item.outbox_id)
    this.service.executionRequests.submitted(id)
    this.service.ledger.appendEvent('execution',id,'execution.native_confirmed',{
      ...pair,status,source,outboxId:item.outbox_id,previousState:item.outbox_state,dispatchError:item.last_error,
    })
  }

  finish(id,proof) {
    const timer=this.service.workerTimers.get(id)
    if (timer) queueMicrotask(()=>{
      if (this.service.workerTimers.get(id)!==timer || this.service.database.closed) return
      if (this.db.prepare("SELECT 1 FROM executions WHERE execution_id=? AND execution_state IN ('succeeded','failed','interrupted')").get(id)) {
        clearTimeout(timer)
        this.service.workerTimers.delete(id)
      }
    })
    const at=nowIso()
    this.db.prepare("UPDATE approvals SET approval_state='invalidated',decided_at=? WHERE execution_id=? AND approval_state='pending'").run(at,id)
    this.db.prepare(`UPDATE attention_items SET state='resolved',updated_at=? WHERE execution_id=? AND state='open'
      AND kind IN ('reconciliation_failed','approval_required','projection_failed')`).run(at,id)
    this.service.executionRequests.releaseBoundLease(id,proof)
    this.db.prepare('DELETE FROM codex_execution_connections WHERE execution_id=?').run(id)
  }

  /** Only repair terminal rows backed by the same intent, native evidence and saved result. */
  repairTerminal() {
    const rows=this.db.prepare(`SELECT e.*,x.result_json,o.params_json FROM executions e JOIN outbox o USING(execution_id)
      JOIN execution_results x USING(execution_id) JOIN route_decisions r USING(route_decision_id)
      JOIN execution_requests q ON q.trigger_id=r.trigger_id AND q.operation_execution_id=e.execution_id AND q.task_id=e.task_id
      WHERE e.executor_kind='codex' AND e.execution_state IN ('succeeded','failed','interrupted') AND q.owner_token IS NULL
      AND o.method='turn/start' AND o.outbox_state='uncertain'`).all()
    for (const row of rows) {
      const id=row.execution_id, result=parseJson(row.result_json), turn=parseJson(result?.output), pair=this.identity(id)
      const meta=parseJson(row.params_json)?.responsesapiClientMetadata
      if (!pair || this.service.ownership.foreign(id) || meta?.personalAgentTaskId!==row.task_id || meta.personalAgentRouteDecisionId!==row.route_decision_id ||
        result?.executionId!==id || result.taskId!==row.task_id || result.state!==row.execution_state || result.threadId!==pair.threadId ||
        result.turnId!==pair.turnId || turn?.id!==pair.turnId || terminal[turn.status]!==row.execution_state || row.result_class!==turn.status) continue
      if (typeof result.output!=='string') continue
      const hash=sha256(result.output)
      if (!validId(result.evidenceId) || !this.db.prepare(`SELECT 1 FROM evidence v JOIN source_records r USING(source_record_id)
        WHERE v.evidence_id=? AND v.execution_id=? AND v.task_id=? AND v.source_system='codex' AND v.source_type='worker_terminal'
        AND r.source_kind='worker_terminal' AND r.external_id=? AND r.source_locator=? AND r.source_identity=? AND v.content_hash=? AND r.content_hash=?`)
        .get(result.evidenceId,id,row.task_id,pair.threadId,`turn:${pair.turnId}:terminal`,hash,hash,hash)) continue
      this.confirm(id,pair,turn.status,'stored_terminal')
      this.service.executionRequests.settled(id,row.execution_state)
      this.finish(id,'terminal')
    }
  }

  /** Claim each execution in SQLite. Revalidate after every await, including a second exact read on resume. */
  async resume() {
    const {ownership,database,adapter,ledger}=this.service
    const connection=ownership.connection(adapter)
    const rows=database.transaction(()=>{
      ownership.assertAvailable()
      ownership.reap()
      this.repairTerminal()
      return this.db.prepare(`SELECT e.* FROM executions e LEFT JOIN outbox o USING(execution_id) WHERE e.executor_kind='codex'
        AND e.execution_state IN ('dispatch_unknown','reconciling') AND (o.method IS NULL OR o.method='turn/start')
        AND o.outbox_state IS NOT 'sending'`).all()
    })
    const summary={examined:0,running:0,terminal:0,unresolved:0}
    const sameConnection=()=>adapter.initialized!==false && !this.service.disposed && adapter===this.service.adapter &&
      ownership.connection().adapterInstanceId===connection.adapterInstanceId && ownership.connection().connectionEpoch===connection.connectionEpoch
    for (const row of rows) {
      const id=row.execution_id
      const pair=database.transaction(()=>{
        const active=this.active.get(id)
        if (!sameConnection() || ownership.foreign(id) || active && active.adapterInstanceId===connection.adapterInstanceId && active.connectionEpoch===connection.connectionEpoch) return
        const actual=this.db.prepare('SELECT execution_state FROM executions WHERE execution_id=?').get(id)
        if (actual?.execution_state!==row.execution_state) return
        if (actual.execution_state==='dispatch_unknown') ledger.transitionExecution(id,'reconciling',{expectedState:actual.execution_state})
        const identity=this.identity(id)
        if (identity) ownership.bind(id,connection)
        return identity
      })
      if (pair===undefined) continue
      summary.examined++
      if (!pair) { summary.unresolved++; continue }
      this.active.set(id,connection)
      const {threadId,turnId}=pair
      const current=()=>{
        if (!sameConnection() || !ownership.current(id,connection) || !this.db.prepare(`SELECT 1 FROM executions JOIN codex_execution_connections USING(execution_id)
          WHERE execution_id=? AND execution_state='reconciling' AND instance_id=?`).get(id,ownership.id)) return false
        const check=this.identity(id)
        return check?.threadId===threadId && check.turnId===turnId
      }
      const exact=result=>{
        if (result?.thread?.id!==threadId) throw unsafe('Codex reconciliation returned a different thread identity')
        const matches=result.thread.turns?.filter(t=>t.id===turnId)
        return matches?.length===1 ? matches[0] : null
      }
      let observationId
      try {
        let turn=exact(await adapter.request('thread/read',{threadId,includeTurns:true}))
        if (turn?.status==='inProgress') {
          const live=database.transaction(()=>{
            if (!current()) return false
            observationId=this.observeRunning(id,pair,'thread/read')
            this.confirm(id,pair,'inProgress','thread/read')
            return true
          })
          if (!live) { summary.unresolved++; continue }
          turn=exact(await adapter.request('thread/resume',{threadId,excludeTurns:false}))
          if (!['inProgress','completed','interrupted','failed'].includes(turn?.status)) throw unsafe('Subscription did not confirm the original Turn')
        }
        const accepted=database.transaction(()=>{
          if (!current() || !['inProgress','completed','interrupted','failed'].includes(turn?.status)) return false
          const projected=this.service.projectCodexNotification({method:turn.status==='inProgress'?'turn/started':'turn/completed',
            params:{threadId,turn},source:'reconciliation'})
          if (projected && turn.status==='inProgress') {
            this.service.threadEpochs.set(threadId,connection.connectionEpoch)
            this.db.prepare("UPDATE attention_items SET state='resolved',updated_at=? WHERE execution_id=? AND kind='reconciliation_failed' AND state='open'").run(nowIso(),id)
          }
          return projected
        })
        if (!accepted) summary.unresolved++
        else if (turn.status==='inProgress') summary.running++
        else summary.terminal++
      } catch (error) {
        summary.unresolved++
        database.transaction(()=>{
          if (current()) this.service.openAttention({taskId:row.task_id,executionId:id,kind:'reconciliation_failed',severity:'high',
            summary:observationId?'已观测到原生任务仍在运行，重新订阅未确认。请重新检查原生状态。':`Could not reconcile Codex execution ${id}`,
            detail:{threadId,turnId,observationId,error:String(error?.message??error).slice(0,1000)}})
        })
      } finally {
        if (this.active.get(id)===connection) this.active.delete(id)
      }
    }
    return summary
  }

  inspection(id,before=null) {
    const row=this.db.prepare(`SELECT e.execution_state,e.task_id,e.workspace_location_id,p.canonical_path,o.*,q.owner_token,q.operation_accepted,
      q.request_state,q.lease_id AS request_lease,q.task_id AS request_task,
      q.trigger_id,c.instance_id,c.adapter_instance_id,c.connection_epoch,l.lease_id,l.lease_state,l.fencing_token,l.owner_instance_id,l.resource_key,
      host.adapter_instance_id AS current_adapter,host.connection_epoch AS current_epoch
      FROM executions e JOIN outbox o USING(execution_id) JOIN execution_requests q ON q.operation_execution_id=e.execution_id
      LEFT JOIN project_locations p ON p.location_id=e.workspace_location_id LEFT JOIN leases l ON l.execution_id=e.execution_id
      LEFT JOIN codex_execution_connections c ON c.execution_id=e.execution_id
      LEFT JOIN service_instances host ON host.instance_id=?
      WHERE e.execution_id=? AND e.executor_kind='codex' AND o.method IN ('turn/start','turn/steer')`).get(this.service.ownership.id,id)
    if (!row) throw unsafe('No actual Codex task is awaiting inspection')
    const recovery=this.recovered(id)
    if (recovery) return {recovery}
    const observationId=this.latestRunning(id)?.eventId ?? null
    if (before && before.observationId!==observationId) throw unsafe('核验期间已观测到原生任务仍在运行。请重新检查最新原生状态和工作区后再核验。')
    if (row.owner_token || this.service.ownership.foreign(id) || this.active.has(id)) throw unsafe('Execution has a live dispatch or recovery owner')
    if (row.task_id!==row.request_task || row.request_lease && row.request_lease!==row.lease_id ||
      !['dispatch_unknown','reconciling'].includes(row.execution_state) || !['uncertain','acknowledged'].includes(row.outbox_state)
      || row.lease_state && row.lease_state!=='recovery_hold' || this.db.prepare('SELECT 1 FROM execution_results WHERE execution_id=?').get(id)) {
      throw unsafe('Execution is not awaiting safe recovery')
    }
    const claims=this.db.prepare('SELECT resource_key FROM execution_request_claims WHERE trigger_id=? ORDER BY resource_key').all(row.trigger_id)
    return {row,refs:this.refs(id),claims,observationId}
  }

  recovered(id) {
    const record=this.db.prepare(`SELECT payload_json FROM events JOIN executions ON aggregate_id=execution_id
      WHERE execution_id=? AND execution_state='interrupted' AND result_class='inspected_interruption' AND event_type='execution.reconciled'`).get(id)
    return parseJson(record?.payload_json)
  }

  /** Operator proof ends local tracking. It makes no assertion about remote success or acceptance. */
  async reconcile({executionId:id,proof,acceptanceSummary}) {
    if (!['quiescent','isolated_worktree'].includes(proof) || typeof acceptanceSummary!=='string' || !acceptanceSummary.trim()) {
      throw unsafe('Codex recovery requires quiescence or verified workspace isolation and inspection notes')
    }
    const response=recovery=>({executionId:id,...recovery,reconciled:true,retryRequiresNewRequestId:true,retryRequiresNewExecution:true})
    const before=this.service.database.transaction(()=>this.inspection(id))
    if (before.recovery) return response(before.recovery)
    const {row}=before
    const baseline=row.canonical_path ? await captureWorkspaceBaseline(row.canonical_path) : null
    if (row.workspace_location_id && !baseline?.captureComplete) throw unsafe('Cannot reconcile an incomplete workspace inspection')
    return this.service.database.transaction(()=>{
      this.service.assertMemoryAvailable()
      const current=this.inspection(id,before)
      if (current.recovery) return response(current.recovery)
      if (JSON.stringify(current)!==JSON.stringify(before)) throw unsafe('Execution changed during inspection. Inspect it again before recovery')
      const {evidenceId}=this.service.ledger.ingestSource({sourceSystem:'operator',sourceKind:'recovery_inspection',sourceUri:`personal-agent://execution/${id}`,
        sourceLocator:'codex-recovery',sourceIdentity:id,text:acceptanceSummary,normalizedPayload:{proof,baseline,refs:before.refs,observationId:before.observationId},
        trustLevel:'user',authorRole:'user',taskId:row.task_id,executionId:id})
      this.db.prepare("UPDATE outbox SET outbox_state='cancelled' WHERE execution_id=? AND outbox_state='uncertain'").run(id)
      if (row.execution_state==='dispatch_unknown') this.service.ledger.transitionExecution(id,'reconciling',{expectedState:row.execution_state})
      this.service.ledger.transitionExecution(id,'interrupted',{expectedState:'reconciling',resultClass:'inspected_interruption'})
      this.finish(id,proof)
      const recovery={proof,evidenceId,previousState:row.outbox_state}
      this.service.ledger.appendEvent('execution',id,'execution.reconciled',recovery)
      return response(recovery)
    })
  }
}
