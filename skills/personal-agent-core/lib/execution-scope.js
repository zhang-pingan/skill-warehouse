import { sha256, stableId } from './ids.js'
import { executionBindingMatches, historyBindingKey, nativeBindingMatches } from './memory-project-scope.js'

/** Keep explicit bindings, missing keys and executor links independent across reader and writer snapshots. */
function bindingStamp(db, target, triggerId = null) {
  const ref = target.sessionRefId ?? (target.sessionId ? stableId('session',target.sourceSystem,target.sessionId) : null)
  const taskId = target.taskId ?? null
  const historyId = target.sessionTaskId ?? null
  const native = ref && db.prepare('SELECT system,external_id FROM session_refs WHERE session_ref_id=?').get(ref)
  const origin = target.historySessionRefId ?? ref
  const sources = db.prepare(`SELECT rowid,source_key,task_id,session_ref_id,session_task_id,context_version,updated_at
    FROM task_sources WHERE task_id=? OR source_key IN ('session:'||?,'session:'||?,'history:'||?)
      ${historyId ? '' : "OR (session_ref_id=? AND source_key LIKE 'history:%')"}
      OR source_key IN (SELECT 'session:'||session_ref_id FROM task_sources WHERE task_id=?)
    ORDER BY source_key`).all(taskId,ref,origin,historyId,...(historyId ? [] : [ref]),taskId)
  const history = ref && db.prepare(`SELECT session_task_id,session_ref_id,context_version FROM session_tasks
    WHERE ${historyId ? 'session_task_id' : 'session_ref_id'}=? ORDER BY session_task_id`).all(historyId ?? ref)
  const executors = db.prepare(`SELECT rowid,task_id,session_ref_id,attached_at FROM task_sessions
    WHERE relation='executor' AND (task_id=? OR session_ref_id=?) ORDER BY rowid`).all(taskId,ref)
  // This request's own control receipts can add execution sessions between two authorized calls.
  const latest = taskId && db.prepare(`SELECT x.session_ref_id FROM executions e JOIN execution_sessions x USING(execution_id)
    JOIN session_refs s USING(session_ref_id) LEFT JOIN route_decisions d USING(route_decision_id)
    WHERE e.task_id=? AND x.role='executor' AND s.source_kind IS NOT 'app_server_turn'
      AND (? IS NULL OR d.trigger_id IS NOT ?) ORDER BY e.attempt_no DESC LIMIT 1`).get(taskId,triggerId,triggerId)
  const child = target.childRef && bindingStamp(db,{sessionRefId:target.childRef})
  return sha256(JSON.stringify([native,sources,history,executors,latest,child]))
}

/** Capture before any asynchronous preflight, including for an as yet unregistered native id. */
export function observeExecutionTarget(db, target, triggerId = null) {
  return { ...target, bindingStamp: bindingStamp(db,target,triggerId) }
}

/** Advance the expected identity only inside the transaction that made the planned association. */
export function acceptExecutionTarget(service, args, target) {
  const accepted = observeExecutionTarget(service.database.db,target,args._triggerId)
  assertExecutionTargetScope(service,args,accepted)
  args._executionAdmission.target = accepted
}

/* A new thread must not silently take over a different Task's native or historical session. */
export function checkNewThread(db, taskId, ref) {
  if (db.prepare(`SELECT 1 FROM task_sources WHERE session_ref_id=? AND task_id<>?
    UNION ALL SELECT 1 FROM task_sessions WHERE session_ref_id=? AND relation='executor' AND task_id<>? LIMIT 1`)
    .get(ref,taskId,ref,taskId)) {
    throw Object.assign(new Error('返回的新会话已绑定其他任务，未提交正文。'),{code:'EXECUTION_SCOPE_CONFLICT',statusCode:409})
  }
}

/** Read current durable ownership without using a worker directory as Task project identity. */
export function executionTargetConflict(service, args, target) {
  if (!target) return null
  const db = service.database.db
  const requested = args._executionScope ?? args
  const conflict = (code, reason) => ({ blocked: true, code, reason, target })
  const task = target.taskId ? service.ledger.getTask(target.taskId) : null
  const linked = target.sessionTaskId
    ? db.prepare(`SELECT l.task_id FROM session_tasks h JOIN task_sources l ON l.source_key=${historyBindingKey('h')}
        WHERE h.session_task_id=? AND h.session_ref_id=? AND l.session_ref_id=h.session_ref_id
          AND (l.session_task_id=h.session_task_id OR l.source_key='session:'||h.session_ref_id)`)
      .get(target.sessionTaskId,target.historySessionRefId ?? target.sessionRefId)
    : target.sourceKey && db.prepare('SELECT task_id FROM task_sources WHERE source_key=?').get(target.sourceKey)
  if (target.bindingStamp && bindingStamp(db,target,args._triggerId) !== target.bindingStamp
    || linked && linked.task_id !== target.taskId
    || target.sourceKey?.startsWith('history:') && !linked && target.taskId
    || target.taskId && !task) {
    return conflict('EXECUTION_TARGET_CHANGED', '任务、原生会话或来源绑定已变化，请重新查询；不会改绑或创建替代任务。')
  }
  // Check the selected source and the actual executor separately when a fork keeps its original history.
  const valid = db.prepare(`WITH selected(task_id,ref,origin) AS (VALUES(?,?,?))
    SELECT 1 FROM selected x LEFT JOIN tasks t USING(task_id)
    WHERE ${nativeBindingMatches('x.task_id','x.ref')} AND ${nativeBindingMatches('x.task_id','x.origin')}
      AND (x.task_id IS NULL OR ${executionBindingMatches('t')})`)
    .get(target.taskId ?? null,target.sessionRefId ?? null,target.historySessionRefId ?? null)
  if (!valid) return conflict('EXECUTION_SCOPE_CONFLICT', '目标已交接或与原生会话绑定冲突，请重新选择当前任务。')
  if (requested.projectId != null) {
    const projectId = task ? task.projectId : db.prepare(`SELECT p.project_id FROM session_refs s
      JOIN project_locations p ON p.canonical_path=s.cwd WHERE s.session_ref_id=?`).get(target.sessionRefId ?? null)?.project_id
    if (projectId !== requested.projectId) return conflict('EXECUTION_SCOPE_CONFLICT', '目标任务不属于指定项目，已停止执行；请核对项目与任务身份。')
  }
  if (requested.sourceSystem != null && target.sourceSystem !== requested.sourceSystem) {
    return conflict('EXECUTION_SCOPE_CONFLICT', '目标执行会话不属于指定来源，已停止执行。')
  }
  return null
}

/** Stop before native operations or durable association writes on an identity conflict. */
export function assertExecutionTargetScope(service, args, target) {
  const conflict = executionTargetConflict(service, args, target)
  if (conflict) throw Object.assign(new Error(conflict.reason), { ...conflict, statusCode: 409 })
}
