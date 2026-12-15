import { Ledger } from './ledger.js'
import { MemorySystem } from './memory-system.js'
import { MemoryProjectScope } from './memory-project-scope.js'
import { discoverExecutionTargets, verifyExactContinuation } from './execution-discovery.js'
import { dashboardTaskDetail } from './task-detail.js'

/** Read-only business views shared by the worker and deterministic equivalence checks. */
export function executeRead(db, request) {
  const { kind, args, now, settings, extractionRunning, historyRead } = request
  const database = { db, config: settings }
  const service = { database, config: settings, ledger: new Ledger(database, { clock: () => now, instanceId: 'reader' }),
    flags: { enabled: key => key === 'history.read' && historyRead } }
  service.dashboardTaskDetail = id => dashboardTaskDetail(service, id)
  service.memory = new MemorySystem(service)
  service.memory.running = extractionRunning
  const { memory, ledger } = service
  switch (kind) {
    case 'history': return ledger.history.list(args)
    case 'search': return memory.search(args.query, args)
    case 'list': return memory.list(args)
    case 'discover': return discoverExecutionTargets(service, args)
    case 'verify-exact-continuation': return verifyExactContinuation(service, args)
    case 'get': {
      if (args.projectId != null || args.sourceSystem != null) return readScopedDetail(memory, ledger, db, args)
      if (args.historyMessageId) return ledger.history.message(args.historyMessageId)
      if (args.sessionTaskId && args.evidenceId) {
        const source = memory.getExperience(args.evidenceId, { sessionTaskId: args.sessionTaskId, context: args.evidenceContext })
        if (source) return source
        throw Object.assign(new Error('指定任务中没有这条可读取的证据，请刷新任务详情并使用其中的证据 ID。'),
          { code: 'HISTORY_TASK_EVIDENCE_NOT_FOUND', statusCode: 404 })
      }
      if (args.sessionTaskId) return ledger.history.get(args.sessionTaskId, { offset: args.offset ?? 0, limit: args.limit ?? 30, version: args.version })
      for (const [id, read] of [[args.memoryId, 'get'], [args.entityId, 'getEntity'], [args.evidenceId, 'getExperience'], [args.edgeId, 'getRelation']]) {
        const value = id ? memory[read](id, read === 'getExperience' ? { context: args.evidenceContext } : undefined) : null
        if (value) return value
      }
      if (!args.taskId) return null
      const detail = service.dashboardTaskDetail(args.taskId)
      return detail ? { type: 'task', id: detail.task.id, objective: detail.task.title, state: detail.task.state,
        createdAt: detail.task.createdAt, updatedAt: detail.task.updatedAt, task: detail.task, workers: detail.workers } : null
    }
    default: throw new TypeError('Unsupported read operation')
  }
}

/** Keep the requested project and source on every detail read and nested reference. */
function readScopedDetail(memory, ledger, db, args) {
  const project = new MemoryProjectScope(db, args.projectId ?? null, args.sourceSystem ?? null)
  if (args.historyMessageId && project.has('historyMessage', args.historyMessageId)) {
    return ledger.history.message(args.historyMessageId,project)
  }
  if (!args.historyMessageId && args.sessionTaskId && project.has('historicalTask', args.sessionTaskId)) {
    if (args.evidenceId) {
      const source = project.has('experience', args.evidenceId)
        && memory.getExperience(args.evidenceId, { sessionTaskId: args.sessionTaskId, project, context: args.evidenceContext })
      if (source) return source
    } else {
      return { ...ledger.history.get(args.sessionTaskId, { offset: args.offset ?? 0, limit: args.limit ?? 30, version: args.version, scope: project }), ...project.filters }
    }
  }
  if (!args.historyMessageId && !args.sessionTaskId) {
    if (args.memoryId && project.has('memory', args.memoryId)) return project.memoryView(memory.get(args.memoryId))
    if (args.entityId && project.has('entity', args.entityId)) return project.entityView(memory.getEntity(args.entityId))
    if (args.evidenceId && project.has('experience', args.evidenceId)) {
      return memory.getExperience(args.evidenceId, { project, context: args.evidenceContext })
    }
    if (args.edgeId) {
      const relation = memory.getProjectRelation(args.edgeId, project)
      if (relation) return relation
    }
    if (args.taskId && project.has('task', args.taskId)) {
      const task=ledger.getTask(args.taskId)
      return { ...task, type:'task', parentTaskId:project.has('task',task.parentTaskId)?task.parentTaskId:null,
        sessions:task.sessions.filter(item=>db.prepare(`SELECT 1 FROM session_refs s WHERE s.session_ref_id=? AND ${project.sessionSql('s')}`).get(project.params,item.sessionRefId)),
        executions:task.executions.filter(item=>project.sourceSystem===null || (item.executor_kind==='codex'?'codex':'dsh')===project.sourceSystem) }
    }
  }
  throw Object.assign(new Error('指定项目或来源中没有该记录，请从当前范围的检索结果中选择记录。'),
    { code: args.projectId != null ? 'MEMORY_PROJECT_RECORD_NOT_FOUND' : 'MEMORY_SCOPE_RECORD_NOT_FOUND', statusCode: 404 })
}
