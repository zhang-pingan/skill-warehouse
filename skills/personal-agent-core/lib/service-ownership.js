/** SQLite coordinates maintenance and connection ownership across independently loaded Hosts. */
import os from 'node:os'
import { nowIso } from './ids.js'

const host = os.hostname()
const initializing = () => Object.assign(new Error('记忆正在初始化，请等待操作完成后重试。'), {code:'MEMORY_INITIALIZING',statusCode:409})

/** A missing local process is evidence of exit. Inaccessible or remote owners stay protected. */
export function exited(row) {
  if (row.owner_host !== host || !Number.isSafeInteger(row.owner_pid) || row.owner_pid <= 0) return false
  try { process.kill(row.owner_pid,0) }
  catch (error) { return error.code === 'ESRCH' }
  return false
}

export class ServiceOwnership {
  constructor(service) {
    this.service = service
    this.db = service.database.db
    this.id = service.ledger.instanceId
  }

  register() {
    this.reap()
    this.assertAvailable()
    this.db.prepare('INSERT INTO service_instances(instance_id,owner_host,owner_pid) VALUES(?,?,?)').run(this.id,host,process.pid)
  }

  /** Reap requests and their invalidated connections together, before the instance cascade. */
  reap() {
    if (!this.db.isTransaction) return this.service.database.transaction(()=>this.reap())
    const instances = this.db.prepare('SELECT * FROM service_instances').all()
    const registered = new Set(instances.map(row=>row.instance_id))
    const dead = new Set(instances.filter(exited).map(row=>row.instance_id))
    for (const request of this.db.prepare('SELECT * FROM execution_requests WHERE owner_token IS NOT NULL').all()) {
      if (dead.has(request.owner_instance_id) || (!registered.has(request.owner_instance_id) && exited(request))) {
        this.service.executionRequests.abandon(request)
      }
    }
    for (const row of instances) {
      if (!dead.has(row.instance_id)) continue
      const handles=this.db.prepare(`SELECT DISTINCT adapter_instance_id,connection_epoch FROM codex_execution_connections WHERE instance_id=?
        UNION SELECT adapter_instance_id,connection_epoch FROM service_instances WHERE instance_id=? AND adapter_instance_id IS NOT NULL`)
        .all(row.instance_id,row.instance_id)
      for (const handle of handles) this.service.handleCodexDisconnect({
        adapterInstanceId:handle.adapter_instance_id,connectionEpoch:handle.connection_epoch,
      },row.instance_id)
      this.db.prepare('DELETE FROM service_instances WHERE instance_id=?').run(row.instance_id)
      if (row.resetting) this.db.prepare(`UPDATE background_job_status SET status_json=json_set(status_json,
        '$.state','failed','$.running',json('false'),'$.finishedAt',?,'$.lastError','初始化进程已退出，请核对清理状态后重试。')
        WHERE job_name='memory-initialization' AND json_extract(status_json,'$.running')=1`).run(nowIso())
    }
  }

  assertAvailable() {
    const owner = this.db.prepare('SELECT * FROM service_instances WHERE resetting=1').get()
    if (!owner || owner.instance_id===this.id) return
    if (!exited(owner)) throw initializing()
    this.service.database.transaction(()=>this.reap())
    if (this.db.prepare('SELECT 1 FROM service_instances WHERE resetting=1').get()) throw initializing()
  }

  /** Only the entry and exit counters are serialized. Concurrent operations run outside SQLite. */
  begin() {
    const changed = this.db.prepare(`UPDATE service_instances SET active_operations=active_operations+1 WHERE instance_id=?
      AND NOT EXISTS (SELECT 1 FROM service_instances WHERE resetting=1 AND instance_id<>?)`).run(this.id,this.id)
    if (!changed.changes) throw initializing()
    return () => this.db.prepare('UPDATE service_instances SET active_operations=active_operations-1 WHERE instance_id=?').run(this.id)
  }

  acquireReset() {
    this.assertAvailable()
    this.service.assertMemoryWorkersIdle()
    if (this.db.prepare('SELECT 1 FROM service_instances WHERE instance_id<>? AND active_operations>0').get(this.id)) {
      throw Object.assign(new Error('其他服务实例仍在读写记忆，请等待完成后重试。'),{code:'MEMORY_INSTANCE_BUSY',statusCode:409})
    }
    if (!this.db.prepare('UPDATE service_instances SET resetting=1 WHERE instance_id=? AND resetting=0').run(this.id).changes) throw initializing()
  }

  assertReset() {
    if (this.service.disposed) throw new Error('Host 已停止，记忆初始化已取消。')
    if (!this.db.prepare('SELECT 1 FROM service_instances WHERE instance_id=? AND resetting=1').get(this.id)) throw initializing()
    this.service.assertMemoryWorkersIdle()
  }

  releaseReset() {
    this.db.prepare('UPDATE service_instances SET resetting=0 WHERE instance_id=?').run(this.id)
  }

  connection(adapter=this.service.adapter) {
    return { adapterInstanceId:adapter.adapterInstanceId ?? this.id, connectionEpoch:adapter.connectionEpoch ?? 0 }
  }

  connected({adapterInstanceId,connectionEpoch}=this.connection()) {
    this.db.prepare('UPDATE service_instances SET adapter_instance_id=?,connection_epoch=? WHERE instance_id=?')
      .run(adapterInstanceId,connectionEpoch,this.id)
  }

  /** Bind before sending, including the interval before the first native turn id is known. */
  bind(executionId, connection=this.connection()) {
    if (this.foreign(executionId)) throw new Error('Execution is owned by another service instance')
    this.connected(connection)
    this.db.prepare(`INSERT INTO codex_execution_connections VALUES(?,?,?,?)
      ON CONFLICT(execution_id) DO UPDATE SET instance_id=excluded.instance_id,
      adapter_instance_id=excluded.adapter_instance_id,connection_epoch=excluded.connection_epoch`)
      .run(executionId,this.id,connection.adapterInstanceId,connection.connectionEpoch)
  }

  foreign(executionId) {
    return !!this.db.prepare(`SELECT 1 FROM executions e LEFT JOIN route_decisions r USING(route_decision_id)
      LEFT JOIN execution_requests q USING(trigger_id) LEFT JOIN codex_execution_connections c ON c.execution_id=e.execution_id
      WHERE e.execution_id=? AND ((q.owner_token IS NOT NULL AND q.owner_instance_id IS NOT ?) OR c.instance_id<>?)`)
      .get(executionId,this.id,this.id)
  }

  current(executionId, connection=this.connection()) {
    if (this.foreign(executionId)) return false
    const row = this.db.prepare('SELECT * FROM codex_execution_connections WHERE execution_id=?').get(executionId)
    if (!row) return !this.db.prepare(`SELECT 1 FROM execution_requests q JOIN executions e ON q.operation_execution_id=e.execution_id
      WHERE e.execution_id=? AND e.executor_kind='codex' AND e.execution_state NOT IN ('succeeded','failed','interrupted','cancelled')`).get(executionId)
    return row.adapter_instance_id===connection.adapterInstanceId && row.connection_epoch===connection.connectionEpoch &&
      !!this.db.prepare('SELECT 1 FROM service_instances WHERE instance_id=? AND adapter_instance_id=? AND connection_epoch=?')
        .get(this.id,connection.adapterInstanceId,connection.connectionEpoch)
  }

  unregister() {
    this.db.prepare('DELETE FROM service_instances WHERE instance_id=?').run(this.id)
  }
}
