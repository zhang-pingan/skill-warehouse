/** Project attribution for a single read snapshot. A recorded task project takes precedence over its session directory. */
export const evidenceProject = alias => `COALESCE(
  (SELECT t.project_id FROM tasks t WHERE t.task_id=${alias}.task_id),
  (SELECT l.project_id FROM session_refs s JOIN project_locations l ON l.canonical_path=s.cwd
    WHERE s.session_ref_id=${alias}.session_ref_id))`

/** A statement backed by quoted sources of unknown or different projects cannot be split safely. */
export const containsOnlyProjectQuotes = alias => `NOT EXISTS(
  SELECT 1 FROM memory_sources linked JOIN evidence supporting USING(evidence_id)
  WHERE linked.memory_id=${alias}.memory_id AND linked.stance='supports' AND linked.quote IS NOT NULL
    AND ${evidenceProject('supporting')} IS NOT ?)`

export class MemoryProjectScope {
  constructor(db, projectId) {
    if (!db.prepare('SELECT 1 FROM projects WHERE project_id=?').get(projectId)) {
      throw Object.assign(new Error('找不到指定项目，请核对项目 ID。'), { code: 'MEMORY_PROJECT_NOT_FOUND', statusCode: 404 })
    }
    this.projectId = projectId
    this.reads = {
      experience: db.prepare(`SELECT 1 FROM evidence e WHERE e.evidence_id=? AND e.redaction_state='none'
        AND ${evidenceProject('e')}=?`),
      task: db.prepare('SELECT 1 FROM tasks WHERE task_id=? AND project_id=?'),
      entity: db.prepare(`SELECT 1 FROM memory_entity_sources linked JOIN evidence e USING(evidence_id)
        JOIN source_blobs b USING(content_hash) WHERE linked.entity_id=? AND e.redaction_state='none'
          AND instr(source_text(b.content,b.compressed,b.content_hash),linked.quote)>0 AND ${evidenceProject('e')}=? LIMIT 1`),
      historicalTask: db.prepare(`SELECT 1 FROM session_tasks t JOIN session_refs s USING(session_ref_id)
        JOIN project_locations l ON l.canonical_path=s.cwd WHERE t.session_task_id=? AND l.project_id=?`),
      historyMessage: db.prepare(`SELECT 1 FROM history_messages m JOIN session_refs s USING(session_ref_id)
        JOIN project_locations l ON l.canonical_path=s.cwd WHERE m.message_id=? AND l.project_id=?`),
      memory: db.prepare(`SELECT 1 FROM memory_records r WHERE r.memory_id=? AND EXISTS(
        SELECT 1 FROM memory_sources linked JOIN evidence e USING(evidence_id) JOIN source_blobs b USING(content_hash)
        WHERE linked.memory_id=r.memory_id AND linked.stance='supports' AND e.redaction_state='none' AND ${evidenceProject('e')}=?
          AND (linked.quote IS NOT NULL AND instr(source_text(b.content,b.compressed,b.content_hash),linked.quote)>0
            OR linked.quote IS NULL AND e.author_role='user'))
        AND ${containsOnlyProjectQuotes('r')}`),
    }
    this.cache = new Map()
  }

  has(kind, id) {
    if (!id) return false
    const key = `${kind}:${id}`
    if (!this.cache.has(key)) this.cache.set(key, !!this.reads[kind].get(id, this.projectId, ...(kind === 'memory' ? [this.projectId] : [])))
    return this.cache.get(key)
  }

  hasEdge(edge) {
    return edge && this.has('experience', edge.evidence_id) && this.has(edge.from_kind, edge.from_id) && this.has(edge.to_kind, edge.to_id)
  }

  entityView({ id, type, entityType, name, state, recordedAt, updatedAt }) {
    return { id, type, entityType, name, state, recordedAt, updatedAt, attributes: {}, tags: [] }
  }

  memoryView(memory) {
    const entity = memory.entity && this.has('entity', memory.entity.id) ? this.entityView(memory.entity) : null
    return {
      ...memory,
      entity,
      entityId: entity?.id ?? null,
      object: memory.object?.entityId && !this.has('entity', memory.object.entityId) ? null : memory.object,
      scope: { projectId: this.projectId },
      supersedesId: this.has('memory', memory.supersedesId) ? memory.supersedesId : null,
      sources: memory.sources.filter(source => this.has('experience', source.evidenceId)),
      sessionTasks: memory.sessionTasks.filter(task => this.has('historicalTask', task.id)),
      relations: memory.relations.filter(edge => this.hasEdge(edge)),
    }
  }
}
