import { startAuthorized } from './execution-authority.js'

/** Validate native identities before an accepted reply can select the next execution target. */
function receiptFor(item,result) {
  const returned=result?.thread?.id ?? result?.threadId
  const expected=item.params?.threadId
  const id=value=>typeof value==='string' && value.trim().length>0
  const invalid=message=>{throw Object.assign(new Error(message),{deliveryUnknown:true})}
  if (result?.thread?.id!==undefined && result?.threadId!==undefined && result.thread.id!==result.threadId) invalid('Codex returned conflicting thread identities')
  if (['thread/start','thread/fork','thread/resume'].includes(item.method) && !id(returned)) invalid('Codex thread reply has no usable thread identity')
  if (returned!==undefined && !id(returned)) invalid('Codex returned an invalid thread identity')
  if (expected && returned && item.method!=='thread/fork' && returned!==expected) invalid('Codex reply does not match the requested thread')
  if (item.method==='thread/fork' && returned===expected) invalid('Codex fork returned the source thread instead of a new thread')
  if (item.method==='thread/fork' && Object.hasOwn(result?.thread ?? {},'forkedFromId') && result.thread.forkedFromId!==expected) invalid('Codex fork returned a different source thread')
  const turnId=item.method==='turn/start' ? result?.turn?.id : null
  if (turnId && result?.turnId!==undefined && turnId!==result.turnId) invalid('Codex returned conflicting turn identities')
  if (item.method==='turn/start' && !id(turnId)) invalid('Codex turn reply has no usable turn identity')
  return {threadId:returned ?? expected,turnId}
}

export class OutboxDispatcher {
  constructor(ledger, adapter, { logger = console } = {}) {
    this.ledger = ledger
    this.adapter = adapter
    this.logger = logger
  }

  async dispatchOnce(limit = 10, { outboxId = null, authorize = null } = {}) {
    if (!this.adapter.initialized) return { claimed: 0, acknowledged: 0, uncertain: 0, failed: 0, outcomes: [] }
    const check = authorize?.()
    const items = this.ledger.database.transaction(()=>{
      check?.()
      return outboxId ? this.ledger.claimOutboxById(outboxId,!!authorize) : this.ledger.claimOutbox(limit)
    })
    const summary = { claimed: items.length, acknowledged: 0, uncertain: 0, failed: 0, outcomes: [] }
    for (const item of items) {
      const service=this.ledger.executionRequests?.service
      const adapter=this.adapter
      const dispatch=service && item.method==='turn/start'
        ? {executionId:item.execution_id,outboxId:item.outbox_id,inboxIds:new Set()} : null
      let handedOff=false,received=false,result=null
      try {
        const start=()=>{
          handedOff=true
          return adapter.request(item.method,item.params,{dispatch})
        }
        result = await (authorize ? startAuthorized(this.ledger.database,authorize(),start) : start())
        received=true
        const {threadId,turnId}=receiptFor(item,result)
        const thread=threadId ? this.ledger.resolveSession({system:'codex',externalId:threadId,sourceKind:['thread/start','thread/fork','thread/resume'].includes(item.method)?'app_server_thread':null,cwd:result?.cwd??result?.thread?.cwd??item.params?.cwd??null,durability:'durable'}) : null
        const turn=turnId ? this.ledger.resolveSession({system:'codex',externalId:turnId,sourceKind:'app_server_turn',cwd:result?.cwd??result?.thread?.cwd??item.params?.cwd??null,durability:'durable'}) : null
        this.ledger.database.transaction(()=>{
          if (turnId && service) {
            if (!service.ownership.current(item.execution_id)) throw new Error('Codex connection changed during dispatch')
            const recovery=service.codexRecovery
            if (recovery.refs(item.execution_id).some(r=>r.source_kind==='app_server_turn' && r.external_id!==turnId)
              || recovery.turnOwners(turnId).some(e=>e.execution_id!==item.execution_id)) throw new Error('Conflicting Codex turn identity')
          }
          this.ledger.resolveOutbox(item.outbox_id, 'acknowledged', { result })
          if (threadId) {
            const session = this.ledger.commitSession(thread)
            this.ledger.executionRequests?.bindSession(item.execution_id,session)
            this.ledger.attachExecutionSession(item.execution_id, session.sessionRefId, { role: 'executor' })
          }
          if (turnId) {
            const session = this.ledger.commitSession(turn)
            this.ledger.attachExecutionSession(item.execution_id, session.sessionRefId, { role: 'executor' })
          }
        })
        summary.acknowledged += 1
        summary.outcomes.push({ outboxId: item.outbox_id, executionId: item.execution_id, state: 'acknowledged', result })
      } catch (error) {
        const uncertain=received || error.deliveryUnknown ||
          item.method==='turn/start' && service?.codexRecovery.refs(item.execution_id).some(r=>r.source_kind==='app_server_turn')
        this.ledger.database.transaction(()=>{
          this.ledger.resolveOutbox(item.outbox_id,uncertain?'uncertain':'failed',{result,error:error.message})
          const execution=this.ledger.db.prepare('SELECT execution_state FROM executions WHERE execution_id=?').get(item.execution_id)
          const lease=this.ledger.db.prepare("SELECT * FROM leases WHERE execution_id=? AND lease_state IN ('active','recovery_hold')").get(item.execution_id)
          if (lease && uncertain && lease.lease_state==='active') this.ledger.holdLease(lease.lease_id,'dispatch_unknown')
          if (lease && !uncertain && execution.execution_state==='failed') this.ledger.releaseLease(lease.lease_id,'quiescent')
          if (uncertain && ['running','waiting_approval','waiting_user'].includes(execution.execution_state)) this.ledger.transitionExecution(item.execution_id,'reconciling',{expectedState:execution.execution_state})
        })
        if (!handedOff && !uncertain && ['EXECUTION_TARGET_CHANGED','EXECUTION_SCOPE_CONFLICT'].includes(error.code)) throw error
        const state=uncertain?'uncertain':'failed'
        summary[state] += 1
        summary.outcomes.push({ outboxId: item.outbox_id, executionId: item.execution_id, state, error: error.message })
      } finally {
        if (dispatch) adapter.endTurnDispatch?.(dispatch)
      }
      if (dispatch?.inboxIds.size) service.projectDispatchInbox(dispatch)
    }
    return summary
  }
}
