import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { createFixture } from './fixture.js'

export const scenarios = [
  { id: 'retry', query: '重试队列配额', a: '20 条', b: '50 条' },
  { id: 'video', query: '视频发布规格', a: '1080p', b: '2160p' },
  { id: 'menu', query: '菜单显示顺序', a: '按类别', b: '按名称' },
  { id: 'manual', query: '交付手册语言', a: '简体中文', b: '英文' },
  { id: 'flag', query: 'retry_quota', a: '15', b: '35' },
  { id: 'receipt', query: '票据归档周期', a: '30 天', b: '90 天' },
  { id: 'clock', query: '签到时间窗口', a: '9 点', b: '11 点' },
  { id: 'fonts', query: '标题字体规格', a: '思源黑体', b: '思源宋体' },
]

const times = {
  a: '2026-01-03T09:00:00.000Z', b: '2026-01-04T09:00:00.000Z',
  mixed: '2026-01-05T09:00:00.000Z',
}

function makeFamily(scenario, index, side) {
  const key = `${scenario.id}-${side}`
  const sessionId = `r008-session-${key}`
  const projectKey = `r008-project-${key}`
  const sourceSystem = (index % 2 === 0) === (side === 'a') ? 'dsh' : 'codex'
  const text = `${scenario.query} 采用 ${scenario[side]}。`
  return { id: key, projectId: projectKey,
    sessions: [{ id: sessionId, title: scenario.query, sourceSystem, messages: [
      { id: `r008-message-${key}`, createdAt: times[side], text, role: 'user' },
      { id: `r008-raw-${key}`, createdAt: times[side], text: `${scenario.query} 补充说明 ${scenario[side]}。`, role: 'user', ownership: 'unresolved' },
    ] }],
    sessionTasks: [{ id: `r008-history-${key}`, sessionId, title: scenario.query,
      objective: `核对 ${scenario.query}`, summary: text, status: 'completed', sourceMessageIds: [`r008-message-${key}`] }],
    memories: [],
  }
}

export async function createProjectSearchFixture({ source, archived = false, entries = scenarios } = {}) {
  const families = entries.flatMap((entry, index) => ['a', 'b'].map(side => makeFamily(entry, index, side)))
  const fixture = await createFixture({ datasetId: 'r008-project-scope-v1', families }, { source })
  const { service, maps, root } = fixture
  const { ledger, database, memory } = service
  const { db } = database
  const expected = new Map()
  try {
    database.transaction(() => {
      for (const scenario of entries) {
        const pair = {}
        for (const side of ['b', 'a']) {
          const key = `${scenario.id}-${side}`
          const projectId = maps.projects.get(`r008-project-${key}`)
          const evidenceId = maps.messages.get(`r008-message-${key}`)
          const sessionRefId = maps.sessions.get(`r008-session-${key}`)
          const text = `${scenario.query} 采用 ${scenario[side]}。`
          const sessionTaskId = `r008-history-${key}`
          const rawId = `r008-raw-${key}`
          ledger.clock = () => Date.parse(times[side])
          const task = ledger.createTask({ objective: text, projectId, sourceKey: `native:r008-${key}` })
          db.prepare('UPDATE evidence SET task_id=? WHERE evidence_id=?').run(task.taskId, evidenceId)
          const shared = memory.ensureEntity({ name: scenario.query, type: 'tool', evidenceId, quote: text,
            attributes: { projectOnly: `metadata-${side}` }, tags: [`tag-${side}`], state: 'user-stated' })
          const target = memory.ensureEntity({ name: `${scenario[side]} 方案`, type: 'other', evidenceId, quote: text, state: 'user-stated' })
          if (scenario.id === 'retry' && side === 'b') memory.addAlias(shared.id, scenario.b, evidenceId)
          const record = memory.createRecord({ kind: 'decision', content: text, entityId: shared.id, predicate: '采用',
            object: { entityId: target.id }, state: 'user-stated', createdBy: 'user', evidence: [{ id: evidenceId, quote: text }] })
          db.prepare('INSERT INTO session_task_memories VALUES(?,?)').run(sessionTaskId, record.id)
          db.prepare('INSERT INTO task_sessions(task_id,session_ref_id,relation,attached_at) VALUES(?,?,?,?)')
            .run(task.taskId, sessionRefId, 'executor', times[side])
          pair[side] = { projectId, taskId: task.taskId, sessionTaskId, sessionRefId, rawId, evidenceId, text, targetId: target.id,
            rawEvidenceId: maps.messages.get(rawId), memoryId: record.id, entityId: shared.id }
        }
        ledger.clock = () => Date.parse(times.mixed)
        memory.createRecord({ kind: 'summary', content: `${scenario.query} 跨项目汇总`, state: 'confirmed', createdBy: 'host',
          evidence: [pair.a, pair.b].map(item => ({ id: item.evidenceId, quote: item.text })) })
        const global = ledger.ingestSource({ sourceSystem: 'dsh', sourceKind: 'message', sourceIdentity: scenario.id,
          sourceLocator: 'global', sourceUri: 'synthetic://r008-global', occurredAt: times.mixed, queueExtraction: false,
          authorRole: 'user', text: `${scenario.query} 全局偏好` })
        memory.createRecord({ kind: 'decision', content: `${scenario.query} 全局偏好`, state: 'user-stated', createdBy: 'user',
          evidence: [{ id: global.evidenceId, quote: `${scenario.query} 全局偏好` }] })
        db.prepare('INSERT INTO session_task_memories VALUES(?,?)').run(pair.b.sessionTaskId, pair.a.memoryId)
        memory.addEdge({ fromKind: 'memory', fromId: pair.a.memoryId, toKind: 'task', toId: pair.b.taskId,
          relation: '跨项目关联', evidenceId: pair.a.evidenceId })
        memory.addEdge({ fromKind: 'entity', fromId: pair.a.entityId, toKind: 'task', toId: pair.a.taskId,
          relation: '跨项目来源', evidenceId: pair.b.evidenceId })
        db.prepare('UPDATE history_sessions SET last_error=?,revision=2 WHERE session_ref_id=?').run('B synthetic import error', pair.b.sessionRefId)
        expected.set(scenario.id, pair)
      }
      if (archived) {
        const archive = db.prepare('UPDATE source_blobs SET compressed=?,content=NULL WHERE content_hash=?')
        for (const row of db.prepare('SELECT content_hash,content FROM source_blobs WHERE content IS NOT NULL').all()) {
          archive.run(gzipSync(row.content), row.content_hash)
        }
      }
    })
    const aliasPath = path.join(root, 'project-a-secondary')
    if (entries.some(entry => entry.id === 'retry')) {
      const item = expected.get('retry').a
      ledger.linkProjectLocation(item.projectId, aliasPath)
      db.prepare('UPDATE session_refs SET cwd=? WHERE session_ref_id=?').run(aliasPath, item.sessionRefId)
    }
    ledger.clock = () => Date.parse('2026-11-18T00:00:00.000Z')
    return { ...fixture, expected }
  } catch (error) {
    await fixture.close()
    throw error
  }
}
