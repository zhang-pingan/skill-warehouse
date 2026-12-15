/** Add request-level holds for historical Codex setup that never reached an objective operation. */
export function migrateExecutionRequests(db) {
  db.exec(`INSERT INTO execution_requests(trigger_id,request_state,worker,task_id,updated_at)
    SELECT r.trigger_id,
      CASE WHEN MAX(CASE WHEN o.outbox_state IN ('failed','cancelled') THEN 0 ELSE 1 END)=0 THEN 'closed' ELSE 'reconciling' END,
      'codex',e.task_id,MAX(r.decided_at)
    FROM executions e JOIN route_decisions r USING(route_decision_id) JOIN outbox o USING(execution_id)
    WHERE r.trigger_id IS NOT NULL AND e.executor_kind='codex' AND o.method IN ('thread/start','thread/resume','thread/fork')
    AND NOT EXISTS (SELECT 1 FROM executions goal JOIN route_decisions gr ON gr.route_decision_id=goal.route_decision_id
      LEFT JOIN outbox go ON go.execution_id=goal.execution_id WHERE gr.trigger_id=r.trigger_id
      AND (goal.executor_kind<>'codex' OR go.method IN ('turn/start','turn/steer')))
    GROUP BY r.trigger_id`)
  const claims=db.prepare('INSERT OR IGNORE INTO execution_request_claims VALUES(?,?)')
  for (const run of db.prepare("SELECT * FROM execution_requests WHERE request_state='reconciling'").all()) {
    const tasks=db.prepare(`SELECT DISTINCT e.task_id,t.parent_task_id FROM executions e JOIN route_decisions r USING(route_decision_id)
      JOIN tasks t ON t.task_id=e.task_id WHERE r.trigger_id=?`).all(run.trigger_id)
    for (const task of tasks) for (const id of [task.task_id,task.parent_task_id].filter(Boolean)) claims.run(`task:${id}`,run.trigger_id)
    const sessions=db.prepare(`SELECT DISTINCT s.* FROM session_refs s JOIN execution_sessions x USING(session_ref_id)
      JOIN executions e USING(execution_id) JOIN route_decisions r USING(route_decision_id)
      WHERE r.trigger_id=? AND x.role IN ('executor','fork_source') AND s.source_kind IS NOT 'app_server_turn'`).all(run.trigger_id)
    for (const session of sessions) {
      claims.run(`session:${session.session_ref_id}`,run.trigger_id)
      claims.run(`native:${session.system}:${session.external_id}`,run.trigger_id)
    }
    for (const source of db.prepare('SELECT source_key FROM task_sources WHERE task_id=?').all(run.task_id)) claims.run(`source:${source.source_key}`,run.trigger_id)
  }
}
