/** Evidence belongs to its recorded Task project before its session's registered directory. */
export const evidenceProject = alias => `COALESCE(
  (SELECT t.project_id FROM tasks t WHERE t.task_id=${alias}.task_id),
  (SELECT l.project_id FROM session_refs s JOIN project_locations l ON l.canonical_path=s.cwd
    WHERE s.session_ref_id=${alias}.session_ref_id))`

/** Quoted statements spanning projects cannot be split safely. */
export const containsOnlyProjectQuotes = alias => `NOT EXISTS(
  SELECT 1 FROM memory_sources linked JOIN evidence supporting USING(evidence_id)
  WHERE linked.memory_id=${alias}.memory_id AND linked.stance='supports' AND linked.quote IS NOT NULL
    AND ${evidenceProject('supporting')} IS NOT ?)`

/** Last actual executor; interaction, history and fork-source links grant no execution identity. */
export const taskExecutorRef = alias => `COALESCE(
  (SELECT link.session_ref_id FROM executions run JOIN execution_sessions link USING(execution_id)
    JOIN session_refs native USING(session_ref_id) WHERE run.task_id=${alias}.task_id
      AND link.role='executor' AND native.source_kind IS NOT 'app_server_turn' ORDER BY run.attempt_no DESC LIMIT 1),
  (SELECT link.session_ref_id FROM task_sessions link JOIN session_refs native USING(session_ref_id)
    WHERE link.task_id=${alias}.task_id AND link.relation='executor' AND native.source_kind IS NOT 'app_server_turn'
    ORDER BY link.attached_at DESC,link.rowid DESC LIMIT 1))`

/* A native pin names the only Task allowed to acquire this session. */
export const nativeBindingMatches = (taskId, ref) => `NOT EXISTS(
  SELECT 1 FROM task_sources pinned WHERE pinned.source_key='session:'||${ref}
    AND (pinned.task_id IS NOT ${taskId} OR pinned.session_ref_id IS NOT ${ref} OR pinned.session_task_id IS NOT NULL))`

/** Only execution-created successors inherit work. A normal subtask does not retire its parent. */
const currentExecutionOwner = alias => `(${alias}.task_state<>'completed' OR ${alias}.task_id NOT IN (
  SELECT child.parent_task_id FROM tasks child JOIN tasks parent ON parent.task_id=child.parent_task_id
    JOIN route_decisions admission ON child.source_key='native-request:'||admission.trigger_id
      AND admission.task_id=child.task_id
  WHERE admission.semantic_action IN ('new_task','fork_task')
    AND (parent.completed_at IS NULL OR child.created_at>=parent.completed_at)))`

/** Ledger lookup, history lookup and admission require the same current Task and compatible native keys. */
export const executionBindingMatches = (alias, ref = taskExecutorRef(alias)) => `(
  ${currentExecutionOwner(alias)} AND ${nativeBindingMatches(alias+'.task_id',ref)}
  AND NOT EXISTS(SELECT 1 FROM task_sources owned WHERE owned.task_id=${alias}.task_id
    AND owned.source_key LIKE 'history:%' AND NOT ${nativeBindingMatches('owned.task_id','owned.session_ref_id')}))`

// Require one recorded owner and at least one message assigned only to this historical job.
const historyEvidenceOwner = (alias, origin) => `(
  SELECT MIN(e.task_id) FROM session_task_messages owned
    JOIN history_messages m USING(message_id) JOIN evidence e USING(evidence_id)
  WHERE owned.session_task_id=${alias}.session_task_id AND m.session_ref_id=${origin}.session_ref_id
    AND e.session_ref_id=${origin}.session_ref_id AND e.source_system=${origin}.system AND e.redaction_state='none'
  HAVING COUNT(DISTINCT e.task_id)=1 AND COUNT(e.task_id) FILTER (WHERE NOT EXISTS(
    SELECT 1 FROM session_task_messages shared WHERE shared.message_id=owned.message_id
      AND shared.session_task_id<>owned.session_task_id))>0)`

/** Prefer the exact history key. A native pin alone needs corroboration from this history's own messages. */
export const historyBindingKey = alias => `COALESCE(
  (SELECT direct.source_key FROM task_sources direct WHERE direct.source_key='history:'||${alias}.session_task_id),
  (SELECT pin.source_key FROM task_sources pin JOIN tasks holder USING(task_id)
    JOIN session_refs origin ON origin.session_ref_id=pin.session_ref_id
    JOIN project_locations location ON location.canonical_path=origin.cwd AND location.project_id=holder.project_id
    WHERE pin.source_key='session:'||${alias}.session_ref_id AND pin.session_ref_id=${alias}.session_ref_id
      AND pin.session_task_id IS NULL AND ${taskExecutorRef('holder')}=pin.session_ref_id
      AND pin.task_id=${historyEvidenceOwner(alias,'origin')}))`

/** Direct work is verifiably DSH when no native executor exists; it never replaces an existing worker. */
export const taskSourceSystem = alias => `COALESCE(
  (SELECT system FROM session_refs WHERE session_ref_id=(${taskExecutorRef(alias)})),
  (SELECT 'dsh' FROM executions WHERE task_id=${alias}.task_id AND executor_kind='internal' LIMIT 1))`

/** Shared project/source predicates and conservative views for one reader snapshot. */
export class MemoryProjectScope {
  constructor(db, projectId = null, sourceSystem = null) {
    if (projectId !== null && !db.prepare('SELECT 1 FROM projects WHERE project_id=?').get(projectId)) {
      throw Object.assign(new Error('找不到指定项目，请核对项目 ID。'), { code: 'MEMORY_PROJECT_NOT_FOUND', statusCode: 404 })
    }
    this.db = db
    this.projectId = projectId
    this.sourceSystem = sourceSystem
    this.params = { $scopeProject: projectId, $scopeSource: sourceSystem }
    this.filters = { ...(projectId === null ? {} : { projectId }), ...(sourceSystem === null ? {} : { sourceSystem }) }
    this.reads = {
      experience: `SELECT 1 FROM evidence e WHERE e.evidence_id=? AND ${this.evidenceSql('e')}`,
      task: `SELECT 1 FROM tasks t WHERE t.task_id=? AND ${this.taskSql('t')}`,
      entity: `SELECT 1 FROM memory_entities entity WHERE entity.entity_id=? AND ${this.entitySql('entity')}`,
      historicalTask: `SELECT 1 FROM session_tasks t JOIN session_refs s USING(session_ref_id)
        WHERE t.session_task_id=? AND ${this.sessionSql('s')}`,
      historyMessage: `SELECT 1 FROM history_messages m WHERE m.message_id=? AND ${this.messageSql('m')}`,
      memory: `SELECT 1 FROM memory_records r WHERE r.memory_id=? AND ${this.memorySql('r')}`,
    }
    this.statements = new Map()
    this.cache = new Map()
  }

  sessionSql(alias) {
    return `($scopeSource IS NULL OR ${alias}.system=$scopeSource) AND ($scopeProject IS NULL OR EXISTS(
      SELECT 1 FROM project_locations location WHERE location.canonical_path=${alias}.cwd AND location.project_id=$scopeProject))`
  }

  evidenceSql(alias) {
    return `${alias}.redaction_state='none' AND EXISTS(SELECT 1 FROM source_blobs body WHERE body.content_hash=${alias}.content_hash)
      AND ($scopeProject IS NULL OR ${evidenceProject(alias)}=$scopeProject)
      AND ($scopeSource IS NULL OR ${alias}.source_system=$scopeSource)`
  }

  messageSql(alias) {
    return `((${alias}.evidence_id IS NULL AND EXISTS(SELECT 1 FROM session_refs native
      WHERE native.session_ref_id=${alias}.session_ref_id AND ${this.sessionSql('native')})) OR EXISTS(
      SELECT 1 FROM evidence original WHERE original.evidence_id=${alias}.evidence_id
        AND original.session_ref_id=${alias}.session_ref_id AND ${this.evidenceSql('original')}))`
  }

  taskSql(alias) {
    return `($scopeProject IS NULL OR ${alias}.project_id=$scopeProject)
      AND ($scopeSource IS NULL OR ${taskSourceSystem(alias)}=$scopeSource)`
  }

  /** Validate the citation on this particular message, even if another message supports the same entity. */
  entitySourceSql(link) {
    return `EXISTS(SELECT 1 FROM evidence cited JOIN source_blobs body USING(content_hash)
      WHERE cited.evidence_id=${link}.evidence_id AND ${this.evidenceSql('cited')}
        AND length(${link}.quote)>0 AND instr(source_text(body.content,body.compressed,body.content_hash),${link}.quote)>0)`
  }

  entitySql(alias) {
    return `EXISTS(SELECT 1 FROM memory_entity_sources linked
      WHERE linked.entity_id=${alias}.entity_id AND ${this.entitySourceSql('linked')})`
  }

  /** The evidence of a mention must itself carry the quoted entity name. */
  edgeEvidenceSql() {
    return `EXISTS(SELECT 1 FROM evidence cited JOIN source_blobs body USING(content_hash)
      WHERE cited.evidence_id=edge.evidence_id AND ${this.evidenceSql('cited')}
        AND source_text(body.content,body.compressed,body.content_hash) IS NOT NULL
        AND (edge.relation<>'mentions-entity' OR EXISTS(SELECT 1 FROM memory_entity_sources mention
          WHERE mention.entity_id=CASE WHEN edge.from_kind='entity' THEN edge.from_id ELSE edge.to_id END
          AND mention.evidence_id=edge.evidence_id AND ${this.entitySourceSql('mention')})))`
  }

  /** Both directions of a Task or experience link require the edge's own evidence. */
  entityEdgeSql(kind, owner) {
    return `EXISTS(SELECT 1 FROM memory_edges edge
      WHERE ((edge.from_kind='${kind}' AND edge.from_id=${owner} AND edge.to_kind='entity' AND edge.to_id=?)
        OR (edge.to_kind='${kind}' AND edge.to_id=${owner} AND edge.from_kind='entity' AND edge.from_id=?))
        AND ${this.edgeEvidenceSql()})`
  }

  memorySourceSql(link) {
    return `${link}.stance='supports' AND EXISTS(SELECT 1 FROM evidence cited JOIN source_blobs body USING(content_hash)
      WHERE cited.evidence_id=${link}.evidence_id AND ${this.evidenceSql('cited')}
        AND (length(${link}.quote)>0 AND instr(source_text(body.content,body.compressed,body.content_hash),${link}.quote)>0
          OR ${link}.quote IS NULL AND cited.author_role='user' AND source_text(body.content,body.compressed,body.content_hash) IS NOT NULL))`
  }

  memorySql(alias) {
    return `EXISTS(SELECT 1 FROM memory_sources linked WHERE linked.memory_id=${alias}.memory_id AND ${this.memorySourceSql('linked')})
      AND ($scopeProject IS NULL OR ${containsOnlyProjectQuotes(alias).replace('?', '$scopeProject')})`
  }

  /** A shared memory must be supported by a message that the referenced history task actually owns. */
  hasTaskMemory(taskId, memoryId) {
    if (!this.has('historicalTask',taskId) || !this.has('memory',memoryId)) return false
    this.taskMemory ??= this.db.prepare(`SELECT 1 FROM session_task_messages owns JOIN history_messages m USING(message_id)
      JOIN memory_sources linked USING(evidence_id) WHERE owns.session_task_id=? AND linked.memory_id=?
      AND ${this.messageSql('m')} AND ${this.memorySourceSql('linked')} LIMIT 1`)
    return !!this.taskMemory.get(this.params,taskId,memoryId)
  }

  aliasSql(alias) {
    return `EXISTS(SELECT 1 FROM evidence original JOIN source_blobs b USING(content_hash)
      WHERE original.evidence_id=${alias}.evidence_id AND ${this.evidenceSql('original')}
        AND instr(source_text(b.content,b.compressed,b.content_hash),${alias}.alias)>0)`
  }

  /** A named history/session uses its original session. Automatic and ledger lookups follow the current executor. */
  executionHistorySql(alias, original = false) {
    const ref = original ? `${alias}.session_ref_id` : `COALESCE(${taskExecutorRef('owner')},${alias}.session_ref_id)`
    return `EXISTS(SELECT 1 FROM session_refs native
      LEFT JOIN task_sources binding ON binding.source_key=${historyBindingKey(alias)}
      LEFT JOIN tasks owner ON owner.task_id=binding.task_id
      JOIN session_refs chosen ON chosen.session_ref_id=${ref}
      WHERE native.session_ref_id=${alias}.session_ref_id AND ${this.sessionSql('native')}
        AND ($scopeSource IS NULL OR chosen.system=$scopeSource)
        AND ${nativeBindingMatches('binding.task_id','native.session_ref_id')}
        AND (binding.task_id IS NULL OR (
          binding.session_ref_id=native.session_ref_id
          AND (binding.source_key='session:'||native.session_ref_id OR binding.session_task_id=${alias}.session_task_id)
          AND ($scopeProject IS NULL OR owner.project_id=$scopeProject)
          AND ${executionBindingMatches('owner',original ? taskExecutorRef('owner') : 'chosen.session_ref_id')})))`
  }

  has(kind, id) {
    if (!id) return false
    const key = `${kind}:${id}`
    if (!this.cache.has(key)) {
      if (!this.statements.has(kind)) this.statements.set(kind,this.db.prepare(this.reads[kind]))
      this.cache.set(key,!!this.statements.get(kind).get(this.params,id))
    }
    return this.cache.get(key)
  }

  aliases(entityId) {
    return this.db.prepare(`SELECT a.alias,a.evidence_id,a.recorded_at FROM memory_aliases a
      JOIN evidence e USING(evidence_id) JOIN source_blobs b USING(content_hash)
      WHERE a.entity_id=? AND ${this.evidenceSql('e')}
        AND instr(source_text(b.content,b.compressed,b.content_hash),a.alias)>0 ORDER BY a.alias`).all(this.params, entityId).map(row=>({...row}))
  }

  hasSource(source) {
    if (!this.has('experience', source.evidenceId)) return false
    this.readSource ??= this.db.prepare(`SELECT 1 FROM evidence e JOIN source_blobs b USING(content_hash)
      WHERE e.evidence_id=? AND CASE WHEN ? IS NULL
        THEN e.author_role='user' AND source_text(b.content,b.compressed,b.content_hash) IS NOT NULL
        ELSE length(?)>0 AND instr(source_text(b.content,b.compressed,b.content_hash),?)>0 END`)
    return !!this.readSource.get(source.evidenceId,source.quote,source.quote,source.quote)
  }

  hasEdge(edge) {
    if (!edge || !this.has(edge.from_kind,edge.from_id) || !this.has(edge.to_kind,edge.to_id)) return false
    if (edge.from_kind==='memory' && edge.to_kind==='entity' && edge.relation==='about' && !edge.evidence_id) {
      // Generated subject edges have no citation of their own. The memory was verified above.
      return !!this.db.prepare('SELECT 1 FROM memory_records WHERE memory_id=? AND entity_id=?').get(edge.from_id,edge.to_id)
    }
    if (edge.from_kind==='memory' && edge.to_kind==='experience' && ['supports','refutes'].includes(edge.relation)) {
      if (edge.to_id!==edge.evidence_id) return false
      const source=this.db.prepare('SELECT evidence_id AS evidenceId,quote FROM memory_sources WHERE memory_id=? AND evidence_id=? AND stance=?')
        .get(edge.from_id,edge.to_id,edge.relation)
      return !!source && this.hasSource(source)
    }
    this.readEdge ??= this.db.prepare(`SELECT 1 FROM memory_edges edge WHERE edge.edge_id=? AND ${this.edgeEvidenceSql()}`)
    return !!this.readEdge.get(this.params,edge.edge_id)
  }

  entityView({ id, type, entityType, name, state, recordedAt, updatedAt }) {
    return { id, type, entityType, name, state, recordedAt, updatedAt, attributes: {}, tags: [], aliases: this.aliases(id) }
  }

  memoryView(memory) {
    const entity = memory.entity && this.has('entity', memory.entity.id) ? this.entityView(memory.entity) : null
    return { ...memory, entity, entityId: entity?.id ?? null,
      object: memory.object?.entityId && !this.has('entity', memory.object.entityId) ? null : memory.object,
      scope: { ...this.filters },
      supersedesId: this.has('memory', memory.supersedesId) ? memory.supersedesId : null,
      sources: memory.sources.filter(source => this.hasSource(source)),
      sessionTasks: memory.sessionTasks.filter(task => this.hasTaskMemory(task.id,memory.id)),
      relations: memory.relations.filter(edge => this.hasEdge(edge)),
    }
  }
}
