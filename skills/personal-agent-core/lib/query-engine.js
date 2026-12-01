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
      if (args.projectId != null) return readProjectDetail(memory, ledger, db, args)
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

/** Keep explicit project scope when opening a result from project-filtered search. */
function readProjectDetail(memory, ledger, db, args) {
  const project = new MemoryProjectScope(db, args.projectId)
  if (args.historyMessageId && project.has('historyMessage', args.historyMessageId)) {
    return ledger.history.message(args.historyMessageId)
  }
  if (!args.historyMessageId && args.sessionTaskId && project.has('historicalTask', args.sessionTaskId)) {
    if (args.evidenceId) {
      const source = project.has('experience', args.evidenceId)
        && memory.getExperience(args.evidenceId, { sessionTaskId: args.sessionTaskId, project, context: args.evidenceContext })
      if (source) return source
    } else {
      const detail = ledger.history.get(args.sessionTaskId, { offset: args.offset ?? 0, limit: args.limit ?? 30, version: args.version })
      return { ...detail, projectId: args.projectId,
        entities: detail.entities.filter(item => project.has('entity', item.id)),
        messages: detail.messages.filter(item => !item.evidenceId || project.has('experience', item.evidenceId))
          .map(item => ({ ...item, owners: item.owners.filter(owner => project.has('historicalTask', owner.id)) })),
        memories: detail.memories.filter(item => project.has('memory', item.id)),
      }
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
    if (args.taskId && project.has('task', args.taskId)) return { ...ledger.getTask(args.taskId), type: 'task' }
  }
  throw Object.assign(new Error('指定项目中没有该记录，请从项目检索结果中选择记录。'),
    { code: 'MEMORY_PROJECT_RECORD_NOT_FOUND', statusCode: 404 })
}
