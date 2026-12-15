/** Additive request-state migration preserves old Executions and fails atomically. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { LedgerDatabase } from '../lib/database.js'
import { fixture } from './helpers.js'

function legacyPreparation(f) {
  const task=f.ledger.createTask({objective:'Retain old task',acceptance:['Verify']})
  const triggerId=f.ledger.recordTrigger({content:'old fingerprint',dedupeKey:'legacy-prepare'})
  const routeDecisionId=f.ledger.saveRouteDecision({semanticAction:'new_task',deliveryAction:'start_thread',snapshot:{},reasonCodes:[],inputSnapshotHash:'old',explanation:'Old route'},{triggerId,taskId:task.taskId})
  const run=f.ledger.planExecution({taskId:task.taskId,executorKind:'codex',routeDecisionId,method:'thread/start',params:{},mutatesWorkspace:false})
  f.ledger.claimOutboxById(run.outboxId)
  f.ledger.resolveOutbox(run.outboxId,'acknowledged',{result:{thread:{id:'legacy-thread'}}})
  f.ledger.transitionExecution(run.executionId,'succeeded',{resultClass:'control_acknowledged'})
  const session=f.ledger.upsertSession({system:'codex',externalId:'legacy-thread',sourceKind:'app_server_thread'})
  f.ledger.attachExecutionSession(run.executionId,session.sessionRefId,{role:'executor'})
  return {task,triggerId,run}
}
for (const version of [1,2,3,4]) test(`schema ${version} upgrades request preparation once without rewriting old records`,()=>{
  const f=fixture()
  let database
  try {
    const {task,triggerId}=legacyPreparation(f)
    const original=f.database.db.prepare('SELECT * FROM executions').all()
    f.database.db.exec(`DROP TABLE codex_execution_connections; DROP TABLE service_instances; DROP TABLE execution_request_claims; DROP TABLE execution_requests; PRAGMA user_version=${version}`)
    f.database.close()
    database=new LedgerDatabase(f.config).open()
    assert.equal(database.db.prepare('PRAGMA user_version').get().user_version,6)
    assert.deepEqual(database.db.prepare('SELECT * FROM executions').all(),original)
    assert.equal(database.db.prepare('SELECT * FROM execution_requests').get().request_state,'reconciling')
    assert.equal(database.db.prepare('SELECT trigger_id FROM execution_request_claims WHERE resource_key=?').get(`task:${task.taskId}`).trigger_id,triggerId)
    assert.equal(database.db.prepare('SELECT COUNT(*) AS n FROM triggers').get().n,1)
    assert.equal(database.integrityCheck().ok,true)
    database.close();database=new LedgerDatabase(f.config).open()
    assert.equal(database.db.prepare('SELECT COUNT(*) AS n FROM execution_requests').get().n,1)
    assert.deepEqual(database.db.prepare('SELECT * FROM executions').all(),original)
  } finally {database?.close();f.close()}
})
test('request migration failure rolls back schema, marker and original execution changes',()=>{
  const f=fixture();let database,inspect
  try {
    legacyPreparation(f)
    const original=f.database.db.prepare('SELECT * FROM executions').all()
    f.database.db.exec("DROP TABLE execution_request_claims; PRAGMA user_version=4; CREATE TRIGGER fail_request_migration BEFORE INSERT ON execution_requests BEGIN SELECT RAISE(ABORT,'Synthetic migration failure'); END")
    f.database.close()
    database=new LedgerDatabase(f.config)
    assert.throws(()=>database.open(),/Synthetic migration failure/)
    assert.equal(database.db,null)
    inspect=new DatabaseSync(f.config.databasePath)
    assert.equal(inspect.prepare('PRAGMA user_version').get().user_version,4)
    assert.deepEqual(inspect.prepare('SELECT * FROM executions').all(),original)
    assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='execution_request_claims'").get().n,0)
    inspect.exec('DROP TRIGGER fail_request_migration');inspect.close();inspect=null
    database.open()
    assert.equal(database.db.prepare('PRAGMA user_version').get().user_version,6)
    assert.equal(database.integrityCheck().ok,true)
  } finally {inspect?.close();database?.close();f.close()}
})

test('schema 5 to 6 rolls back both ownership tables on failure and opens repeatedly after repair',()=>{
  const f=fixture()
  let db,inspect
  try {
    const {run}=legacyPreparation(f)
    const before=f.database.db.prepare('SELECT * FROM executions WHERE execution_id=?').get(run.executionId)
    f.database.db.exec(`DROP TABLE codex_execution_connections; DROP TABLE service_instances;
      CREATE VIEW codex_execution_connections AS SELECT 1 AS invalid; PRAGMA user_version=5`)
    f.database.close()
    db=new LedgerDatabase(f.config)
    assert.throws(()=>db.open(),/views may not be indexed/)
    inspect=new DatabaseSync(f.config.databasePath)
    assert.equal(inspect.prepare('PRAGMA user_version').get().user_version,5)
    assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='service_instances'").get().n,0)
    assert.deepEqual(inspect.prepare('SELECT * FROM executions WHERE execution_id=?').get(run.executionId),before)
    inspect.exec('DROP VIEW codex_execution_connections');inspect.close();inspect=null
    for(let i=0;i<2;i++) {
      db=new LedgerDatabase(f.config).open()
      assert.equal(db.db.prepare('PRAGMA user_version').get().user_version,6)
      assert.deepEqual(db.db.prepare('SELECT * FROM executions WHERE execution_id=?').get(run.executionId),before)
      assert.deepEqual(db.db.prepare('PRAGMA foreign_key_check').all(),[])
      db.close()
    }
  } finally {inspect?.close();db?.close();f.close()}
})
