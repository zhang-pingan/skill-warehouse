/** Rank eligible ledger objectives within the reader snapshot, before loading page details. */
import { compareTaskRelevance, matchesNormalizedSearchTerms, normalizeSearchText, normalizeTaskLabel } from './fts.js'
import { taskTextMatch } from './history-search-info.js'
import { RankedPage } from './ranked-page.js'

// SQLite BINARY sorts UTF-8 bytes. UTF-16 code unit order differs for supplementary characters.
function binary(a, b) {
  if (a === b) return 0
  if (/[\uD800-\uDFFF]/.test(a) || /[\uD800-\uDFFF]/.test(b)) return Buffer.compare(Buffer.from(a), Buffer.from(b))
  return a < b ? -1 : 1
}

function recent(a, b) {
  return binary(b.updatedAt, a.updatedAt) || binary(a.id, b.id)
}

function compareExecution(a, b) {
  return b.priority - a.priority || (a.priority === 1 && compareTaskRelevance(a.rank, b.rank)) || recent(a, b)
}

function expression(search, objective, normalized) {
  const local = search.localRank?.(normalized, true)
  return {
    queryExact: Number(normalizeTaskLabel(objective) === search.normalizedQuery),
    queryPhrase: Number(local?.literal ?? search.matchesQueryPhrase(normalized, true)),
    localCoverage: local?.coverage ?? 0, localWidth: local?.coverage >= 2 ? local.width : Infinity,
  }
}

/** Strict search compares the expression and locality of already eligible rows, independently of weights. */
export function memoryTaskPage(rows, search, terms, limit) {
  const page = new RankedPage(limit, (a, b) => b.queryExact - a.queryExact || b.queryPhrase - a.queryPhrase ||
    b.localCoverage - a.localCoverage || (a.localWidth === b.localWidth ? 0 : a.localWidth - b.localWidth) || recent(a, b))
  for (const [id, objective, updatedAt] of rows) {
    const normalized = normalizeSearchText(objective)
    if (!matchesNormalizedSearchTerms(normalized, terms)) continue
    page.add({ id, updatedAt, ...expression(search, objective, normalized) })
  }
  return page.page(0).map(item => item.id)
}

/** Original objective equality precedes text hits. Unmatched rows remain eligible for recent fill and page coverage. */
export function executionTaskPage(rows, search, objective, offset, limit) {
  const page = new RankedPage(offset + limit, compareExecution)
  let total = 0
  for (const [id, text, updatedAt] of rows) {
    total++
    const normalized = normalizeSearchText(text)
    const matched = search.matchNormalized(normalized)
    const terms = matched && new Set(matched)
    const rank = terms && search.rankTerms(terms)
    const hit = rank && search.accepts(rank)
    const priority = text === objective ? 2 : hit ? 1 : 0
    if (hit) {
      Object.assign(rank, expression(search, text, normalized))
      rank.queryWeight = search.queryWeight(terms)
    }
    page.add({ id, updatedAt, priority, terms: hit ? terms : null, rank })
  }
  const items = page.page(offset).map(({ id, terms, rank }) => ({
    id, textMatch: terms ? taskTextMatch(search, terms, rank) : null,
  }))
  return { items, hasMore: total > offset + limit }
}
