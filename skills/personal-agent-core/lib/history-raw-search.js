import { RankedPage } from './ranked-page.js'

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

/** Apply the raw-message ordering to a bounded prefix. */
export class RawResultPage extends RankedPage {
  constructor(end) { super(end, compareRawRelevance) }
}
