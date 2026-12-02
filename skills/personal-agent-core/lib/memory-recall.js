import { compileLexicalSearch, compileHistoryMatchRank, compileHistoryPreviewPhrase, searchTerms, normalizeSearchText } from './fts.js'
import { containsOnlyProjectQuotes, evidenceProject } from './memory-project-scope.js'

/** Strip only explicit leading requests, leaving quoted names, identifiers and business conditions intact. */
export function memoryTopicTerms(query) {
  const original = normalizeSearchText(query).trim()
  const content = original.replace(/^(?:(?:(?:请(?:你)?\s*)?帮我\s*|请(?:你)?\s*)(?:查一下|查一查|查下|找一下|找一找|找下|查询|查找|搜索|检索)|查一下|查一查|查下|找一下|找一找|找下|(?:查询|查找|搜索|检索)(?=\s|[:：,，])|(?:please\s+)?(?:find|search(?:\s+for)?|look\s+up)(?=\s|[:：,，]|$))\s*[:：,，]?\s*/u, '')
  if (content === original || !content) return []
  return [...new Set(searchTerms(content).map(normalizeSearchText))].filter(term => !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(term) || term.length === 2)
}

/** Compare lexical coverage before local proximity, independently of record state and time. */
export function compareMemoryRelevance(left, right) {
  const primary = right.full - left.full || Number(right.literal) - Number(left.literal) || right.weak - left.weak
  return primary || left.literal ? primary : right.coverage - left.coverage || (left.width === right.width ? 0 : left.width - right.width)
}

/** Compile shared strong/weak matching plus memory-local evidence explanations. */
export function compileMemoryRecall(query) {
  const topics = memoryTopicTerms(query)
  const search = compileLexicalSearch(query, [], topics)
  const minimumFullMatches = Math.max(1, Math.ceil(search.fullTerms.length / 4))
  const terms = [...search.fullTerms, ...search.fragments.keys()]
  const local = compileHistoryMatchRank(query, search.fullTerms)
  const phrase = new RegExp(compileHistoryPreviewPhrase(query).source, 'u')
  const identifiers = search.fullTerms.filter(term => /\p{L}/u.test(term) && /[\p{N}_]/u.test(term) && !/\p{Script=Han}/u.test(term))
  const rank = (body, matched) => {
    const base = search.rank({}, matched, [])
    const literal = phrase.test(normalizeSearchText(body))
    const proximity = literal ? { literal: true, coverage: search.fullTerms.length, width: normalizeSearchText(query).trim().length }
      : local?.(body) ?? { literal: false, coverage: 0, width: Infinity }
    return { full: base.explicitCount, weak: base.fragmentScore, ...proximity }
  }
  return { search, terms, identifiers, topics, rank, minimumFullMatches,
    match: text => new Set(search.match(text) ?? []),
    explain(matched, fields, score) {
      const matchedTerms = search.fullTerms.filter(term => matched.has(term))
      return { matchedTerms, missingTerms: search.fullTerms.filter(term => !matched.has(term)),
        weakTerms: [...search.fragments.keys()].filter(term => matched.has(term)),
        topicTerms: topics.filter(term => matched.has(term)), fields,
        literal: score.literal,
        extent: matchedTerms.length === search.fullTerms.length ? 'all-terms' : matchedTerms.length ? 'partial-terms' : matched.size ? 'weak-terms' : 'none' }
    },
    admits(matched) {
      const base = search.rank({}, matched, [])
      return identifiers.every(term => matched.has(term)) && (base.explicitCount >= minimumFullMatches
        || search.minimum !== null && base.weakCount >= search.minimum)
    },
  }
}

/** Select and paginate qualified memory candidates in a single caller-owned read snapshot. */
export function recallMemories(memory, query, options) {
  const { count, memoryOffset, includeCandidates, state, historical, at, project, sourceSystem, entityId, from, to } = options
  const db = memory.db
  const lexical = compileMemoryRecall(query)
  const { terms } = lexical
  const aliases = memory.matchingAliasTerms(terms, { projectId: project?.projectId ?? null, sourceSystem })
  const visible = includeCandidates ? ['candidate', 'confirmed', 'user-stated'] : ['confirmed', 'user-stated']
  const clauses = [], params = []
  if (state) { clauses.push('r.memory_state=?'); params.push(state) }
  else {
    const states = `r.memory_state IN (${visible.map(() => '?').join(',')})`
    if (historical) {
      clauses.push(`(${states} OR (r.memory_state='superseded' AND r.created_by='user' AND r.valid_to IS NOT NULL
        AND COALESCE(r.valid_from,r.recorded_at)<=? AND r.memory_id NOT IN(
          SELECT correction.supersedes_memory_id FROM memory_records correction
          WHERE correction.supersedes_memory_id IS NOT NULL AND correction.recorded_at<=?)))`)
      params.push(...visible, at, at)
    } else { clauses.push(states); params.push(...visible) }
  }
  clauses.push('(r.valid_from IS NULL OR r.valid_from<=?)', '(r.valid_to IS NULL OR r.valid_to>?)')
  params.push(at, at)
  if (historical) { clauses.push('(r.supersedes_memory_id IS NULL OR COALESCE(r.valid_from,r.recorded_at)<=?)'); params.push(at) }
  if (entityId) { clauses.push("(r.entity_id=? OR json_extract(r.object_json,'$.entityId')=?)"); params.push(entityId, entityId) }
  if (from) { clauses.push('COALESCE(r.valid_from,r.recorded_at)>=?'); params.push(from) }
  if (to) { clauses.push('COALESCE(r.valid_from,r.recorded_at)<=?'); params.push(to) }
  const sourceScope = `${project ? `AND ${evidenceProject('source')}=?` : ''} ${sourceSystem ? 'AND source.source_system=?' : ''}`
  const sourceParams = [...(project ? [project.projectId] : []), ...(sourceSystem ? [sourceSystem] : [])]
  const checkSource = db.prepare(`SELECT 1 FROM memory_records r WHERE r.memory_id=? AND EXISTS(
    SELECT 1 FROM memory_sources valid JOIN evidence source USING(evidence_id) JOIN source_blobs blob USING(content_hash)
    WHERE valid.memory_id=r.memory_id AND valid.stance='supports' AND source.redaction_state='none' ${sourceScope}
      ${historical && !state ? "AND (r.memory_state<>'superseded' OR source.author_role='user')" : ''}
      AND (valid.quote IS NOT NULL AND instr(source_text(blob.content,blob.compressed,blob.content_hash),valid.quote)>0
        OR valid.quote IS NULL AND source.author_role='user'))
    ${project ? `AND ${containsOnlyProjectQuotes('r')}` : ''}`)
  const sourceCache = new Map()
  const validSource = row => {
    if (!sourceCache.has(row.memory_id)) sourceCache.set(row.memory_id, !!checkSource.get(row.memory_id, ...sourceParams, ...(project ? [project.projectId] : [])))
    return sourceCache.get(row.memory_id)
  }
  const readName = db.prepare('SELECT canonical_name FROM memory_entities WHERE entity_id=?')
  const names = new Map()
  const checkAlias = db.prepare(`SELECT instr(source_text(b.content,b.compressed,b.content_hash),?)>0 AS supported
    FROM evidence e JOIN source_blobs b USING(content_hash) WHERE e.evidence_id=?`)
  const describe = row => {
    if (row.entity_id && !names.has(row.entity_id)) names.set(row.entity_id,
      !project || project.has('entity', row.entity_id) ? readName.get(row.entity_id)?.canonical_name : null)
    const fields = Object.fromEntries([['content', row.content], ['predicate', row.predicate], ['entityName', names.get(row.entity_id)]]
      .filter(([, text]) => text).map(([key, text]) => [key, [...lexical.match(text)]]))
    const matched = new Set(Object.values(fields).flat())
    let best = { matched, fields, score: lexical.rank(row.content, matched) }
    for (const alias of aliases.get(row.entity_id) ?? []) {
      alias.supported ??= !!checkAlias.get(alias.text, alias.evidenceId)?.supported
      if (!alias.supported) continue
      const combined = new Set([...matched, ...alias.terms])
      const score = lexical.rank(row.content, combined)
      if (compareMemoryRelevance(score, best.score) < 0) best = { matched: combined, fields: { ...fields, alias: [...alias.terms] }, score,
        alias: { text: alias.text, evidenceId: alias.evidenceId } }
    }
    return { row, ...best }
  }
  const indexed = terms.map(() => 'instr(memory_fts.text,?)>0').join(' OR ')
  const identifierSql = lexical.identifiers.map(() => 'instr(memory_fts.text,?)>0').join(' AND ')
  const lexicalSql = `((${identifierSql ? identifierSql + ' AND ' : ''}(${indexed}))${aliases.size ? ' OR r.entity_id IN (SELECT value FROM json_each(?))' : ''})`
  const rows = db.prepare(`SELECT r.memory_id,r.entity_id,r.content,r.predicate,r.memory_state,r.recorded_at
    FROM memory_fts JOIN memory_records r USING(memory_id) WHERE ${clauses.join(' AND ')} AND ${lexicalSql}
    ORDER BY r.recorded_at DESC,r.memory_id`).iterate(...params, ...lexical.identifiers, ...terms, ...(aliases.size ? [JSON.stringify([...aliases.keys()])] : []))
  const direct = []
  const fullSet = new Set(lexical.search.fullTerms)
  const boundedWeak = [...lexical.search.fragments.values()].every(parents => parents.some(parent => fullSet.has(parent.term)))
  let maximal = 0
  for (const row of rows) {
    const item = describe(row)
    if (!lexical.admits(item.matched)) continue
    direct.push(item)
    // Time-ordered rows with every full word and a literal phrase attain the ranking upper bound.
    if (boundedWeak && item.score.full === fullSet.size && item.score.literal && validSource(row)) maximal++
    if (maximal > memoryOffset + count) break
  }
  const compareTime = (a, b) => String(b.row.recorded_at).localeCompare(String(a.row.recorded_at)) || a.row.memory_id.localeCompare(b.row.memory_id)
  direct.sort((a, b) => compareMemoryRelevance(a.score, b.score) || compareTime(a, b))
  const verified = []
  for (const item of direct) {
    if (validSource(item.row)) verified.push(item)
    if (verified.length > memoryOffset + count) break
  }
  const directIds = new Set(direct.map(item => item.row.memory_id))
  const linked = new Map()
  const hasMoreDirect = verified.length > memoryOffset + count
  let linkedStatus = { status: options.includeHistory ? 'complete' : 'disabled',
    ...(options.includeHistory ? {} : { reason: 'includeHistory=false' }) }
  const comparePath = (a, b) => compareMemoryRelevance(a.score, b.score) || a.task.rank - b.task.rank
    || a.evidenceId.localeCompare(b.evidenceId) || a.task.id.localeCompare(b.task.id)
  if (options.includeHistory && hasMoreDirect) linkedStatus = { status: 'incomplete', reason: 'direct-results-remain',
    nextAction: 'Continue with memoryPage.nextOffset and the same query and filters.' }
  else if (options.includeHistory && options.history.matchedTasks.length) {
    const taskRanks = new Map(options.history.matchedTasks.map(task => [task.id, task]))
    try {
      const paths = db.prepare(`SELECT r.memory_id,r.entity_id,r.content,r.predicate,r.memory_state,r.recorded_at,
        link.session_task_id,valid.evidence_id,valid.quote,source.author_role,source.redaction_state
        FROM json_each(?) ids JOIN session_task_memories link ON link.session_task_id=ids.value
        JOIN memory_records r USING(memory_id) JOIN memory_sources valid USING(memory_id)
        JOIN evidence source USING(evidence_id) JOIN source_blobs blob USING(content_hash)
        WHERE ${clauses.join(' AND ')} AND valid.stance='supports' AND source.redaction_state='none'
        AND r.memory_id NOT IN (SELECT value FROM json_each(?)) ${sourceScope}
        ${historical && !state ? "AND (r.memory_state<>'superseded' OR source.author_role='user')" : ''}
        ${project ? `AND ${containsOnlyProjectQuotes('r')}` : ''}`)
      const checkOwner = db.prepare(`SELECT 1 FROM session_task_messages owns JOIN history_messages m USING(message_id)
        WHERE owns.session_task_id=? AND m.evidence_id=? LIMIT 1`)
      const readOriginal = db.prepare(`SELECT source_text(content,compressed,content_hash) AS text FROM source_blobs
        WHERE content_hash=(SELECT content_hash FROM evidence WHERE evidence_id=?)`)
      const originals = new Map()
      for (const row of paths.iterate(JSON.stringify([...taskRanks.keys()]), ...params, JSON.stringify([...directIds]),
        ...sourceParams, ...(project ? [project.projectId] : []))) {
        const item = linked.get(row.memory_id) ?? describe(row)
        const quoteTerms = lexical.match(row.quote ?? '')
        if (!lexical.identifiers.every(term => item.matched.has(term) || quoteTerms.has(term))) continue
        if (!checkOwner.get(row.session_task_id, row.evidence_id)) continue
        if (!originals.has(row.evidence_id)) originals.set(row.evidence_id, readOriginal.get(row.evidence_id)?.text)
        const original = originals.get(row.evidence_id)
        if (original == null || !(row.quote !== null ? original.includes(row.quote) : row.author_role === 'user')) continue
        const candidate = { evidenceId: row.evidence_id, quote: row.quote, task: taskRanks.get(row.session_task_id),
          matched: quoteTerms, score: lexical.rank(row.quote ?? '', quoteTerms) }
        if (!item.path || comparePath(candidate, item.path) < 0) item.path = candidate
        linked.set(row.memory_id, item)
      }
    } catch (error) {
      throw Object.assign(new Error('关联记忆的来源核验未完成，尚未返回合并页。请保持原查询和筛选条件，恢复来源后重试。', { cause: error }),
        { code: 'MEMORY_LINKED_RECALL_FAILED', statusCode: 503 })
    }
  }
  const associated = [...linked.values()].sort((a, b) => compareMemoryRelevance(a.score, b.score)
    || compareMemoryRelevance(a.path.score, b.path.score) || a.path.task.rank - b.path.task.rank || compareTime(a, b))
  const combined = [...verified, ...associated]
  const page = combined.slice(memoryOffset, memoryOffset + count)
  const memories = page.map(item => {
    const value = memory.get(item.row.memory_id)
    const own = lexical.explain(item.matched, item.fields, item.score)
    const match = { origin: item.path ? 'task-linked' : 'direct', ...own, ...(item.alias ? { alias: item.alias } : {}) }
    let association
    if (item.path) {
      const { path } = item
      const quote = path.quote === null ? null : path.quote.slice(0, options.explanationChars)
      association = { sessionTaskId: path.task.id, title: path.task.title, historyRank: path.task.rank,
        taskMatchedTerms: path.task.matchedTerms, evidenceId: path.evidenceId, quote,
        quoteTruncated: path.quote !== null && quote.length < path.quote.length, quoteAvailable: path.quote !== null,
        match: lexical.explain(path.matched, { quote: [...path.matched] }, path.score) }
    }
    return { ...(project ? project.memoryView(value) : value), matchedTerms: own.matchedTerms, missingTerms: own.missingTerms,
      match, ...(association ? { matchMode: 'task-linked', association } : {}) }
  })
  const rest = combined.slice(memoryOffset + count)
  const hasMore = rest.length > 0
  const linkedKnown = linkedStatus.status === 'complete' || linkedStatus.status === 'disabled'
  return { memories, memoryPage: { offset: memoryOffset, limit: count, hasMore, nextOffset: hasMore ? memoryOffset + count : null,
    returned: { direct: page.filter(item => !item.path).length, taskLinked: page.filter(item => item.path).length },
    remaining: { direct: rest.some(item => !item.path) ? 'yes' : 'no', taskLinked: rest.some(item => item.path) ? 'yes' : linkedKnown ? 'no' : 'unknown' },
    linkedRecall: linkedStatus },
    memoryRetrieval: { terms: lexical.search.fullTerms, weakTerms: [...lexical.search.fragments.keys()], topicTerms: lexical.topics, minimumFullMatches: lexical.minimumFullMatches,
      minimumWeakMatches: lexical.search.minimum, requiredIdentifiers: lexical.identifiers, order: 'direct-before-task-linked' } }
}
