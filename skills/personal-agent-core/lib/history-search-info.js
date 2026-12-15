/** Bounded lexical explanations and independent paging for published history and raw leads. */
export function historySearchInfo(search, query, filters, sort) {
  return { query, mode: search ? 'lexical' : 'browse', sort: search && sort !== 'recent' ? 'relevance' : 'recent',
    terms: search?.fullTerms ?? [], supplementalNames: search?.supplemental ?? [], weakTerms: search ? [...search.fragments.keys()] : [],
    topicTerms: search?.topics ?? [], fallbackTerms: search?.topics ?? [], minimumWeakMatches: search?.minimum ?? null, filters,
    ...(search?.queryWeights ? { weighting: { source: 'caller', scope: 'history-tasks', applied: sort !== 'recent', terms: search.queryWeights } } : {}),
    guidance: 'Task coverage combines eligible task fields and owned messages. Previews are bounded source excerpts. Read memory_get with sessionTaskId to list task messages, or sessionTaskId and evidenceId to read a cited message. Unassigned raw leads use historyMessageId. Keep projectId and sourceSystem on every detail/context read, and keep query and filters when paging; processing coverage is separate from page completion.' }
}

/** Explain task-wide coverage without counting weak terms as complete query words. */
export function historyTaskMatch(search, candidate, rank) {
  const { row, terms } = candidate
  const full = values => search.fullTerms.filter(term => values.has(term))
  const fields = {}
  for (const [field, text] of [['title', row.title], ['goal', row.goal], ['summary', row.summary]]) {
    const hits = full(new Set(search.match(text) ?? []))
    if (hits.length) fields[field] = hits
  }
  const raw = full(candidate.rawTerms)
  if (raw.length) fields.messages = raw
  const matchedTerms = full(terms)
  return { matchedTerms, missingTerms: search.fullTerms.filter(term => !terms.has(term)),
    match: { extent: matchedTerms.length === search.fullTerms.length ? 'all-terms' : matchedTerms.length ? 'partial-terms' : search.supplemental.some(term => terms.has(term)) ? 'supplemental-name' : 'weak-terms',
      supplementalNames: search.supplemental.filter(term => terms.has(term)),
      weakTerms: [...search.fragments.keys()].filter(term => terms.has(term)), topicTerms: search.topics.filter(term => terms.has(term)), fields },
    relevance: { full: rank.explicitCount, expression: rank.queryExact ? 'equal-query' : rank.queryPhrase ? 'query-phrase' : 'terms',
      supplemental: rank.supplementalCount, ...(rank.queryWeight === undefined ? {} : { queryWeight: Number(rank.queryWeight.toPrecision(6)) }), metadata: rank.metadataCount, weak: rank.fragmentScore,
      local: candidate.local ? { coverage: rank.localCoverage, width: Number.isFinite(rank.localWidth) ? rank.localWidth : null, evidenceId: candidate.local.evidenceId } : null } }
}

/** Paginate a lane without implying that processing or another lane has completed. */
export function historyLanePage(total, returned, offset, limit) {
  const hasMore = total > offset + limit
  return { total, returned, offset, limit, hasMore, nextOffset: hasMore ? offset + limit : null }
}
