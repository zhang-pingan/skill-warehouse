/** Allocate a single task-association request. All lengths include JSON escaping and truncation metadata. */
import { associationTerms, compareWindowScores, historyTermSpans } from './fts.js'

const size = value => JSON.stringify(value).length

// Keep history hits inline for evidence allocation. Only the four model-visible match fields can be shared.
function shareLedgerMatches(input) {
  const groups = new Map()
  for (const [index, row] of input.candidates.entries()) {
    if (row.matchedEvidence || !['ledger-text-match', 'objective-equality'].includes(row.entry?.reason)) continue
    const { matchedTerms, missingTerms, match, relevance, ...identity } = row
    const key = JSON.stringify({ matchedTerms, missingTerms, match, relevance })
    const group = groups.get(key) ?? []
    group.push({ index, identity })
    groups.set(key, group)
  }
  const matchSets = []
  const candidates = input.candidates.slice()
  for (const [key, group] of groups) {
    if (group.length === 1) continue
    const matchRef = matchSets.length
    // Each row keeps its identity, so the surrounding commas cancel. Check the matchSets field cost on the full input.
    if (group.length * (key.length - size({ matchRef })) <= key.length + 1) continue
    matchSets.push(JSON.parse(key))
    for (const { index, identity } of group) candidates[index] = { ...identity, matchRef }
  }
  return matchSets.length ? { ...input, candidates, matchSets } : input
}

function excerpt(row, parts) {
  const { summary, matchedEvidence, ...view } = row
  const budget = {}
  if (summary) {
    if (parts[0]) view.summary = parts[0]
    if (parts[0] !== summary) budget.summary = true
  }
  if (matchedEvidence) view.matchedEvidence = matchedEvidence.map(({ snippet, ...reference }, i) => {
    const length = parts[i + 1].length
    if (length === snippet.length) return { ...reference, snippet }
    if (length) {
      budget.shortened ??= []
      budget.shortened.push(i)
      reference.snippet = parts[i + 1]
    } else budget.omitted = (budget.omitted ?? 0) + 1
    return reference
  })
  if (Object.keys(budget).length) view.budget = budget
  return view
}

function prefixEnd(text, end) {
  return end && /[\uD800-\uDBFF]/u.test(text[end - 1]) && /[\uDC00-\uDFFF]/u.test(text[end]) ? end - 1 : end
}

// The bounded preview is indexed once. Each window has a known JSON cost even for escaped text.
function evidenceIndex(text, terms, policy) {
  const spans = historyTermSpans(text, terms, true).sort((a, b) => a.end - b.end)
  // In a plain preview with one match the optimal window needs no cost table.
  const plain = !/["\\\u0000-\u001f\uD800-\uDFFF]/.test(text)
  if (spans.length <= 1 && plain) {
    return { spans, window(space) {
      if (space <= 0) return ''
      const hit = spans[0]
      const start = hit ? Math.max(0, hit.end - space, Math.min(hit.start - Math.floor(space / 2), text.length - space)) : 0
      return text.slice(start, start + space)
    } }
  }
  const offsets = [0], costs = [0]
  if (!plain) for (const scalar of text) {
    offsets.push(offsets.at(-1) + scalar.length)
    costs.push(costs.at(-1) + (/["\\\u0000-\u001f\uD800-\uDFFF]/u.test(scalar) ? size(scalar) - 2 : scalar.length))
  }
  function window(space, covered) {
    if (space <= 0) return ''
    let best, score, width = 0, start = 0, end = 0
    let right = 0, next = 0
    const latest = new Map()
    const last = plain ? text.length : offsets.length - 1
    for (let left = 0; left <= last; left++) {
      if (plain) right = Math.min(left + space, last)
      else {
        right = Math.max(right, left)
        while (right < last && costs[right + 1] - costs[left] <= space) right++
      }
      const from = plain ? left : offsets[left], to = plain ? right : offsets[right]
      while (next < spans.length && spans[next].end <= to) {
        const hit = spans[next++]
        latest.set(hit.term, Math.max(latest.get(hit.term) ?? 0, hit.start))
        score = null
      }
      for (const [term, at] of latest) if (at < from) {
        latest.delete(term)
        score = null
      }
      score ??= policy.rank(latest.keys(), covered)
      const diff = compareWindowScores(score, best)
      const length = plain ? to - from : costs[right] - costs[left]
      if (diff > 0 || !diff && length > width) {
        best = score
        width = length
        start = from
        end = to
      }
      if (right === last) break
    }
    return text.slice(start, end)
  }
  return { spans, window }
}

function allocation(row, evidenceTerms, weights) {
  const texts = [row.summary ?? '', ...(row.matchedEvidence ?? []).map(hit => hit.snippet)]
  const policy = row.matchedEvidence && associationTerms(row.matchedTerms, row.match?.supplementalNames, row.match?.topicTerms, row.match?.weakTerms, weights)
  const indexes = []
  const terms = i => evidenceTerms?.get(row.matchedEvidence[i - 1].evidenceId) ?? [...policy.terms]
  const index = i => indexes[i] ??= evidenceIndex(texts[i], terms(i), policy)
  const parts = texts.map(() => '')
  let view = excerpt(row, parts)
  let cost = size(view)
  const remaining = () => texts.flatMap((text, i) => parts[i] !== text ? [i] : [])
  const covered = []
  const visibleTerms = except => {
    const seen = new Set()
    for (let i = 1; i < parts.length; i++) {
      if (i === except || !parts[i]) continue
      covered[i] ??= new Set(historyTermSpans(parts[i], terms(i), true).map(span => span.term))
      for (const term of covered[i]) seen.add(term)
    }
    return seen
  }
  // Completing a field can cost less than describing its truncation. Try that endpoint separately.
  function grow(i, allowance, seed = false) {
    const text = texts[i], old = parts[i]
    const limit = cost + allowance
    const first = text.codePointAt(0) > 0xffff ? 2 : 1
    parts[i] = seed ? text.slice(0, first) : text
    let next = excerpt(row, parts)
    let nextCost = size(next)
    if (nextCost > limit) {
      parts[i] = old
      if (seed || !allowance || text.length <= first) return 0
      parts[i] = old || text.slice(0, first)
      const fixed = old ? cost : size(excerpt(row, parts))
      const available = limit - fixed + size(parts[i]) - 2
      if (i && policy.terms.size) {
        parts[i] = index(i).window(available, visibleTerms(i))
      } else {
        let low = old.length, high = Math.min(text.length - 1, available)
        while (low < high) {
          const mid = Math.ceil((low + high) / 2)
          const end = prefixEnd(text, mid)
          if (size(text.slice(0, end)) - 2 <= available) low = mid
          else high = mid - 1
        }
        parts[i] = text.slice(0, prefixEnd(text, low))
      }
      if (!parts[i] || parts[i] === old) {
        parts[i] = old
        return 0
      }
      next = excerpt(row, parts)
      nextCost = size(next)
    }
    covered[i] = undefined
    const used = nextCost - cost
    view = next
    cost = nextCost
    return used
  }
  if (size(row) <= cost) {
    parts.splice(0, parts.length, ...texts)
    view = row
    cost = size(row)
  } else {
    for (const i of remaining()) grow(i, 0)
  }
  function priority() {
    if (!policy) return []
    const seen = visibleTerms()
    if (seen.size === policy.terms.size) return []
    const scores = new Map()
    for (const i of remaining()) if (i) {
      const fresh = new Set(index(i).spans.map(hit => hit.term).filter(term => !seen.has(term)))
      if (fresh.size) scores.set(i, policy.rank(fresh, seen))
    }
    return [...scores.keys()].sort((a, b) => compareWindowScores(scores.get(b), scores.get(a)))
  }
  return { get view() { return view }, remaining, grow, priority,
    first: () => remaining().filter(i => i <= 1),
    unseen: () => remaining().filter(i => i <= 1 && !parts[i]) }
}

/** Keep inputs that fit unchanged. Share repeated ledger details before budgeting summaries and excerpts. */
export function allocateAssociationInput(input, limit, { evidenceTerms, coverage } = {}) {
  const originalSize = size(input)
  if (originalSize <= limit) return input
  const shared = shareLedgerMatches(input)
  if (shared !== input) {
    const sharedSize = size(shared)
    if (sharedSize <= limit) return shared
    if (sharedSize < originalSize) input = shared
  }
  const queryWeights = coverage?.historyRetrieval?.weighting?.terms
  const weights = queryWeights && new Map(queryWeights.map(({ term, weight }) => [term, weight]))
  const rows = input.candidates.map(row => allocation(row, evidenceTerms, weights))
  const build = () => ({ ...input, candidates: rows.map(item => item.view) })
  let space = limit - size(build())
  if (space <= 0) return build()

  // Share each candidate's allowance across its active sources. Reserve room for later evidence.
  function round(select, reserve, redistribute) {
    const active = rows.map(row => ({ row, slots: select(row) })).filter(item => item.slots.length)
    const start = space
    for (const { row, slots } of active) {
      const quota = Math.floor(start / active.length)
      let left = quota
      let count = reserve ? row.remaining().length : slots.length
      for (const i of slots) {
        const used = row.grow(i, Math.floor(left / count--))
        space -= used
        left -= used
      }
      // A new excerpt may not fit its reference overhead. Give the unused share to the best uncovered match.
      if (redistribute && left > 0 && slots.length > 1) {
        for (const i of slots) {
          if (!left) break
          const used = row.grow(i, left)
          space -= used
          left -= used
        }
      }
    }
    return start !== space
  }
  // Give every first excerpt a Unicode scalar before expanding any of them.
  for (const row of rows) for (const i of row.unseen()) space -= row.grow(i, space, true)
  round(row => row.first(), true)
  while (space > 0 && round(row => row.priority(), false, true)) continue
  while (space > 0 && round(row => row.remaining(), false, false)) continue
  // A remainder smaller than one round can still fit a short escaped string.
  for (const row of rows) for (const i of row.remaining()) space -= row.grow(i, space)
  return build()
}
