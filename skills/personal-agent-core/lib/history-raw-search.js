/** Raw-message relevance and bounded prefix selection within one query snapshot. */
export function compileRawRelevance(search, weighted, strictOnly = false) {
  const weights = weighted && search.queryWeights ? new Map(search.queryWeights.map(({ term, weight }) => [term, weight])) : null
  const full = new Set(search.fullTerms)
  const strictTerms = strictOnly ? new Set(search.match(search.fullTerms.join(' ')) ?? []) : null
  const strictLexical = strictOnly ? search.rankTerms(strictTerms) : null
  const strictWeight = strictOnly ? search.fullTerms.reduce((sum, term) => sum + (weights?.get(term) ?? 1), 0) : 0
  return (normalized, matched) => {
    const terms = strictOnly ? strictTerms : new Set(matched)
    const lexical = strictLexical ?? search.rankTerms(terms)
    const literal = search.matchesQueryPhrase(normalized, true)
    const local = literal ? null : search.localRank?.(normalized, true)
    let queryWeight = strictWeight
    if (!strictOnly) for (const term of terms) if (full.has(term)) queryWeight += weights?.get(term) ?? 1
    return { full: lexical.explicitCount, literal, supplemental: lexical.supplementalCount, queryWeight, weak: lexical.fragmentScore,
      coverage: literal ? search.fullTerms.length : local?.coverage ?? lexical.explicitCount,
      width: !literal && local?.coverage >= 2 ? local.width : Infinity }
  }
}

/** Require all but one complete query term and disable partial recall for identifiers. */
export function rawPartialMatchMinimum(terms) {
  return terms.length >= 3 && !terms.some(term => /[\p{N}_]/u.test(term)) ? terms.length - 1 : null
}

/** Compare relevance grades, then the source iterator's deterministic time/ID order. */
export function compareRawRelevance(a, b) {
  const left = a.rank, right = b.rank
  if (a.strict !== b.strict) return a.strict ? -1 : 1
  if (a.sort === 'recent') return a.order - b.order
  return right.full - left.full || Number(right.literal) - Number(left.literal) || right.supplemental - left.supplemental ||
    right.queryWeight - left.queryWeight || right.weak - left.weak ||
    (!left.literal && (right.coverage - left.coverage || (left.width === right.width ? 0 : left.width - right.width))) || a.order - b.order
}

/** Keep the best prefix in a max-heap; count and read eligibility are owned by the caller. */
export class RawResultPage {
  constructor(end) { this.end = end; this.heap = [] }
  add(item) {
    const heap = this.heap
    if (!this.end) return
    if (heap.length < this.end) {
      heap.push(item)
      let at = heap.length - 1
      while (at) {
        const parent = (at - 1) >>> 1
        if (compareRawRelevance(heap[at], heap[parent]) <= 0) break
        ;[heap[at], heap[parent]] = [heap[parent], heap[at]]
        at = parent
      }
      return
    }
    if (compareRawRelevance(item, heap[0]) >= 0) return
    heap[0] = item
    let at = 0
    while (at * 2 + 1 < heap.length) {
      let child = at * 2 + 1
      if (child + 1 < heap.length && compareRawRelevance(heap[child + 1], heap[child]) > 0) child++
      if (compareRawRelevance(heap[child], heap[at]) <= 0) break
      ;[heap[at], heap[child]] = [heap[child], heap[at]]
      at = child
    }
  }
  page(start) { return this.heap.sort(compareRawRelevance).slice(start) }
}
