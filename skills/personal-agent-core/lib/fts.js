const queryNoise = new Set([
  '帮我', '请问', '请帮我', '看看', '查下', '找下', '查找', '查询', '搜索', '检索', '历史', '会话任务', '会话', '对话',
  '任务', '相关', '最近', '之前', '以前', '过去', '有哪些', '哪个', '什么', '记录', '内容', '一下', 'please', 'find',
  'search', 'history', 'sessions', 'session', 'conversation', 'conversations', 'tasks', 'task', 'about', 'related', 'recent',
  'show', 'look', 'up', 'me', 'for', 'which', 'what',
])

const substringTerm = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u
const wordPattern = /\p{Script=Han}+|[[\p{L}\p{N}_]--\p{Script=Han}]+/gv
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' })
const previewLimit = 240

/** Normalize complete task labels for equality without changing their punctuation. */
export const normalizeTaskLabel = value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()

/** Return distinct, normalized query words before adding derived fragments. */
export function completeSearchTerms(input) {
  return [...new Set(normalizeSearchText(input).match(wordPattern) ?? [])].slice(0, 48)
}

export function searchTerms(input) {
  const text = String(input ?? '').normalize('NFKC')
  const words = text.match(wordPattern) ?? []
  const runs = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu) ?? []
  const cjk = runs.flatMap(run => run.length < 2 ? [run] : Array.from({ length: run.length - 1 }, (_, index) => run.slice(index, index + 2)))
  return [...new Set([...words, ...cjk])].slice(0, 48)
}

/** Reduce a long natural-language query to distinctive lexical topics for a bounded fallback search. */
export function topicSearchTerms(input) {
  let text = String(input ?? '').normalize('NFKC').toLocaleLowerCase()
  for (const noise of [...queryNoise].filter(term => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(term)).sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(noise, ' ')
  }
  const segments = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[\p{L}\p{N}_]+/gu) ?? []
  const terms = segments.flatMap(segment => {
    if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(segment)) return queryNoise.has(segment) ? [] : [segment]
    return segment.length < 2 ? [] : Array.from({ length: segment.length - 1 }, (_, index) => segment.slice(index, index + 2))
  })
  return [...new Set(terms)].slice(0, 24)
}

/** Require multiple topic matches while allowing a compact query to recover a longer related phrase. */
export function topicMatchThreshold(terms) {
  return terms.length < 2 ? null : Math.min(4, Math.max(2, Math.ceil(terms.length * 0.45)))
}

export function ftsQuery(input) {
  const tokens = searchTerms(input)
  if (!tokens.length) throw new Error('Search query has no searchable terms')
  return tokens.map(token => `"${token.replaceAll('"', '""')}"`).join(' AND ')
}

/** Describe lexical recall and its limits without changing the agent's query. */
export function retrievalInfo(query, matched, filters = {}, match = null) {
  const fallbackTerms = topicSearchTerms(query)
  const mode = match?.mode ?? (matched ? 'all-terms' : topicMatchThreshold(fallbackTerms) ? 'all-terms-then-topic-fallback' : 'all-terms')
  return {
    mode, terms: searchTerms(query), fallbackTerms, filters,
    ...(match?.matchedTerms ? { matchedTerms: match.matchedTerms, minimumTermMatches: match.minimumTermMatches } : {}),
    status: matched ? 'matched' : 'no-match',
    guidance: matched
      ? mode === 'topic-fallback'
        ? 'Topic matches cover multiple distinctive terms in the task’s eligible text. Treat them as leads, verify source details, and group by Session; the results are not a complete Session list.'
        : 'Results are matching evidence, not a complete Session list. Group by session and verify source details before reporting.'
      : mode === 'all-terms'
        ? 'No evidence matched all query terms under these filters. Inspect processing coverage and try a shorter topical query before concluding that no related history exists.'
        : mode === 'lexical'
          ? 'No results met the lexical match criteria under these filters. Inspect coverage or try a more specific query.'
          : 'No evidence matched the strict query or the conservative topic fallback under these filters. This does not establish that related conversations do not exist. Try a shorter topical query or check health for history import availability.',
  }
}

/** Normalize searchable text without changing the source or citation. */
export const normalizeSearchText = value => String(value ?? '').normalize('NFKC').toLocaleLowerCase()

/** Return normalized terms present in one eligible text fragment. */
export function matchedSearchTerms(text, terms) {
  const value = normalizeSearchText(text)
  const words = new Set(value.match(wordPattern) ?? [])
  return terms.filter(term => {
    const normalized = term.toLocaleLowerCase()
    return substringTerm.test(normalized) ? value.includes(normalized) : words.has(normalized)
  })
}

/** Require pre-normalized strict terms without repeating Unicode normalization. */
export function matchesNormalizedSearchTerms(value, terms) {
  const normalized = terms.map(term => term.toLocaleLowerCase())
  if (!normalized.length || !normalized.every(term => value.includes(term))) return false
  let words
  return normalized.every(term => substringTerm.test(term) || (words ??= new Set(value.match(wordPattern) ?? [])).has(term))
}

/** Require every normalized query term in one text fragment. */
export function matchesSearchTerms(text, terms) {
  return matchesNormalizedSearchTerms(normalizeSearchText(text), terms)
}

/** Compile alternative strict term groups for one pass over each history record. */
export function compileSearchTermGroups(groups) {
  const compiled = groups.map(group => group.map(term => ({
    word: term.toLocaleLowerCase(),
    substring: substringTerm.test(term),
  })))
  return (text, alreadyNormalized = false) => {
    const value = alreadyNormalized ? text : normalizeSearchText(text)
    let words
    return compiled.some(group => group.length && group.every(term => value.includes(term.word))
      && group.every(term => term.substring || (words ??= new Set(value.match(wordPattern) ?? [])).has(term.word)))
  }
}

/** Preserve business content while removing an explicit leading search request. */
export function requestTopicTerms(query) {
  const original = normalizeSearchText(query).trim()
  const content = original.replace(/^(?:(?:(?:请(?:你)?\s*)?帮我\s*|请(?:你)?\s*)(?:查一下|查一查|查下|找一下|找一找|找下|查询|查找|搜索|检索)|查一下|查一查|查下|找一下|找一找|找下|(?:查询|查找|搜索|检索)(?=\s|[:：,，])|(?:please\s+)?(?:find|search(?:\s+for)?|look\s+up)(?=\s|[:：,，]|$))\s*[:：,，]?\s*/u, '')
  if (content === original || !content) return []
  return [...new Set(searchTerms(content).map(normalizeSearchText))].filter(term => !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(term) || term.length === 2)
}

/** Locate normalized search terms in the original UTF-16 text, preserving whole source graphemes. */
export function historyTermSpans(text, terms, association = false) {
  const canonical = text.normalize('NFKC')
  const normalized = canonical.toLocaleLowerCase()
  const normalizedTerms = new Set(terms.map(term => term.toLocaleLowerCase()))
  const spans = []
  for (const word of normalized.matchAll(wordPattern)) {
    if (normalizedTerms.has(word[0]) && !substringTerm.test(word[0])) {
      spans.push({ term: word[0], start: word.index, end: word.index + word[0].length })
    }
  }
  for (const term of normalizedTerms) {
    if (association && /[^\p{L}\p{N}_]/u.test(term)) {
      for (const match of normalized.matchAll(compileHistoryPreviewPhrase(term))) {
        spans.push({ term, start: match.index, end: match.index + match[1].length })
      }
      continue
    }
    if (!substringTerm.test(term)) continue
    for (let start = normalized.indexOf(term); start !== -1; start = normalized.indexOf(term, start + 1)) {
      spans.push({ term, start, end: start + term.length })
    }
  }
  // Full-width ASCII folds one-to-one. Combining sequences still need grapheme mapping.
  if (association && canonical !== text && normalized.length === text.length && !/\p{M}|\u200d/u.test(text)
      && text.replace(/[\uff01-\uff5e]/gu, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0)) === canonical) return spans
  return originalSpans(text, canonical, normalized, spans)
}

function originalSpans(text, canonical, normalized, spans) {
  if (!spans.length || canonical === text && normalized.length === text.length) return spans

  // Map only matched offsets back to whole source graphemes before slicing.
  const positions = spans.flatMap(span => [
    { span, key: 'start', offset: span.start }, { span, key: 'end', offset: span.end - 1 },
  ]).sort((a, b) => a.offset - b.offset)
  let normalizedEnd = 0
  let next = 0
  for (const { segment, index } of graphemes.segment(text)) {
    normalizedEnd += segment.normalize('NFKC').toLocaleLowerCase().length
    while (next < positions.length && positions[next].offset < normalizedEnd) {
      const { span, key } = positions[next++]
      span[key] = key === 'start' ? index : index + segment.length
    }
  }
  return normalizedEnd === normalized.length ? spans : []
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
const wordBoundaryBefore = '(?:(?<![\\p{L}\\p{N}_])|(?<=[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}]))'
const wordBoundaryAfter = '(?:(?![\\p{L}\\p{N}_])|(?=[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}]))'

function historyPhrase(phrase) {
  const phrasePattern = phrase.split(/\s+/u).map(escapeRegExp).join('\\s+')
  const left = /^[\p{L}\p{N}_]/u.test(phrase) && !substringTerm.test([...phrase][0]) ? wordBoundaryBefore : ''
  const right = /[\p{L}\p{N}_]$/u.test(phrase) && !substringTerm.test([...phrase].at(-1)) ? wordBoundaryAfter : ''
  return { pattern: left + phrasePattern + right, left, right }
}

/** Validate caller priorities against complete query words; omitted words retain weight one. */
export function resolveQueryWeights(query, input) {
  if (input === undefined) return undefined
  const terms = completeSearchTerms(query)
  const fail = () => { throw Object.assign(new TypeError(`queryWeights 必须为不重复的完整查询词及 1 至 5 的有限权重。可用词项：${terms.join('、') || '无，请先提供 query'}`), { code: 'INVALID_QUERY_WEIGHTS', statusCode: 400 }) }
  if (!Array.isArray(input) || input.length > terms.length) fail()
  if (!input.length) return undefined
  const supplied = new Map()
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => !['term', 'weight'].includes(key))
      || typeof item.term !== 'string' || typeof item.weight !== 'number' || !Number.isFinite(item.weight) || item.weight < 1 || item.weight > 5) fail()
    const term = normalizeSearchText(item.term).trim()
    if (!terms.includes(term) || supplied.has(term)) fail()
    supplied.set(term, item.weight)
  }
  return terms.map(term => ({ term, weight: supplied.get(term) ?? 1 }))
}

/** Compare text relevance before applying the owning task list's time and identity order. */
export function compareTaskRelevance(first, second) {
  return second.explicitCount - first.explicitCount || second.queryExact - first.queryExact || second.queryPhrase - first.queryPhrase ||
    second.supplementalCount - first.supplementalCount || (second.queryWeight ?? 0) - (first.queryWeight ?? 0) ||
    second.metadataCount - first.metadataCount || second.fragmentScore - first.fragmentScore ||
    second.localCoverage - first.localCoverage || (first.localWidth === second.localWidth ? 0 : first.localWidth - second.localWidth)
}

/** Compile one lexical policy for historical tasks and independent ledger objectives. */
export function compileHistorySearch(query, names = [], queryWeights) {
  const search = compileLexicalSearch(query, names, requestTopicTerms(query))
  const weights = resolveQueryWeights(query, queryWeights)
  const normalizedQuery = normalizeTaskLabel(query)
  const phrase = new RegExp(historyPhrase(normalizedQuery).pattern, 'u')
  const matchesQueryPhrase = (text, normalized = false) => phrase.test(normalized ? text : normalizeSearchText(text))
  return { ...search, normalizedQuery, hasNames: names.length > 0, ...(weights ? { queryWeights: weights } : {}), matchesQueryPhrase, localRank: compileHistoryMatchRank(query, search.fullTerms),
    accepts: rank => rank.explicitCount > 0 || rank.supplementalCount > 0 || search.minimum !== null && rank.weakCount >= search.minimum,
    queryWeight: terms => weights?.reduce((sum, { term, weight }) => sum + (terms.has(term) ? weight : 0), 0),
    rank(row, matched, metadataTerms) {
      return { ...search.rank(row, matched, metadataTerms),
        queryExact: Number([row.title, row.goal].some(value => normalizeTaskLabel(value) === normalizedQuery)),
        queryPhrase: Number([row.title, row.goal].some(value => matchesQueryPhrase(value))) }
    },
  }
}

/** Compile strong words and parent-weighted fragments without selecting a business admission policy. */
export function compileLexicalSearch(query, names = [], topics = []) {
  const normalizedQuery = normalizeTaskLabel(query)
  const fullTerms = completeSearchTerms(normalizedQuery)
  const labels = [...new Set(names.map(normalizeTaskLabel))]
  const phrasePattern = term => new RegExp(historyPhrase(term).pattern, 'u')
  const labelMatchers = labels.map(phrasePattern)
  const explicit = new Set(fullTerms)
  const supplemental = labels.filter((_, index) => !labelMatchers[index].test(normalizedQuery))
  const complete = [...fullTerms, ...supplemental]
  const fragments = new Map()
  for (const term of complete) {
    const parts = searchTerms(term).filter(part => part !== term && substringTerm.test(part) && part.length === 2)
    for (const fragment of parts) {
      if (complete.includes(fragment)) continue
      const parents = fragments.get(fragment) ?? []
      parents.push({ term, weight: 1 / parts.length })
      fragments.set(fragment, parents)
    }
  }
  for (const term of topics) {
    if (!complete.includes(term) && !fragments.has(term)) {
      fragments.set(term, [{ term: null, weight: 1 / topics.length }])
    }
  }
  const weakTerms = topics.length ? topics : [...fragments.keys()]
  const minimum = topicMatchThreshold(weakTerms)
  const word = '[[\\p{L}\\p{N}_]--\\p{Script=Han}]'
  const matchers = [...new Set([...complete, ...fragments.keys()])].map(term => ({
    term,
    pattern: /[^\p{L}\p{N}_]/u.test(term) ? phrasePattern(term)
      : substringTerm.test(term) ? null : new RegExp(`(?<!${word})${escapeRegExp(term)}(?!${word})`, 'v'),
    phrase: term.includes(' '),
  }))
  const strict = compileSearchTermGroups([searchTerms(query)])
  const strictTerms = searchTerms(query).map(normalizeSearchText)
  const matchNormalized = value => {
    let matched
    for (const { term, pattern, phrase } of matchers) {
      if ((phrase || value.includes(term)) && (!pattern || pattern.test(value))) (matched ??= []).push(term)
    }
    return matched
  }
  const fullMatchers = matchers.filter(({ term }) => explicit.has(term))
  const matchFullNormalized = (value, minimumMatches = 0) => {
    let matched
    for (const [index, { term, pattern, phrase }] of fullMatchers.entries()) {
      if ((phrase || value.includes(term)) && (!pattern || pattern.test(value))) (matched ??= []).push(term)
      else if (minimumMatches && (matched?.length ?? 0) + fullMatchers.length - index - 1 < minimumMatches) return matched
    }
    return matched
  }
  const matchPartialNormalized = (value, fullMatched) => {
    let matched
    for (const { term, pattern, phrase } of matchers) {
      if (explicit.has(term)) continue
      if ((phrase || value.includes(term)) && (!pattern || pattern.test(value))) (matched ??= [...fullMatched]).push(term)
    }
    return matched ?? fullMatched
  }
  const matchesRawStrict = (value, matched) => {
    const full = new Set(matched)
    return strictTerms.every(term => full.has(term) || substringTerm.test(term) && value.includes(term))
  }
  const rankTerms = (matched, metadataTerms = []) => {
    let explicitCount = 0
    let supplementalCount = 0
    let fragmentScore = 0
    for (const term of matched) {
      if (explicit.has(term)) explicitCount++
      else if (!fragments.has(term)) supplementalCount++
      else {
        const parents = fragments.get(term)
        if (parents.some(parent => matched.has(parent.term))) continue
        fragmentScore += Math.max(...parents.map(parent => parent.weight))
      }
    }
    const weakCount = minimum === null ? 0 : weakTerms.filter(term => matched.has(term)).length
    return { explicitCount, supplementalCount, fragmentScore, weakCount, metadataCount: metadataTerms.filter(term => explicit.has(term)).length }
  }
  return {
    fullTerms, strictTerms, supplemental, fragments, topics, weakTerms, matchNormalized, matchFullNormalized, matchPartialNormalized, matchesRawStrict, rankTerms,
    match: text => matchNormalized(normalizeSearchText(text)),
    minimum,
    rank(row, matched, metadataTerms) {
      return rankTerms(matched, metadataTerms)
    },
    matchesSupplementary(text, alreadyNormalized = false) {
      const value = alreadyNormalized ? text : normalizeSearchText(text)
      return strict(value, true) || labelMatchers.some(pattern => pattern.test(value))
    },
    matchesSupplementalName(text, alreadyNormalized = false) {
      const value = alreadyNormalized ? text : normalizeSearchText(text)
      return labelMatchers.some(pattern => pattern.test(value))
    },
  }
}

/** Compile normalized query phrase locations, including overlapping occurrences. */
export function compileHistoryPreviewPhrase(query) {
  const { pattern } = historyPhrase(normalizeSearchText(query).trim())
  return new RegExp('(?=(' + pattern + '))', 'gu')
}

/** Rank strict history matches by a literal phrase and the closest distinct terms in normalized text. */
export function compileHistoryMatchRank(query, terms) {
  const distinctTerms = [...new Set(terms.map(normalizeSearchText))]
  if (distinctTerms.length < 2) return null
  const phrase = normalizeSearchText(query).trim()
  const { pattern, left, right } = historyPhrase(phrase)
  const matchesPhrase = new RegExp(pattern, 'u')
  const subwords = distinctTerms.filter(term => substringTerm.test(term))
  const words = distinctTerms.filter(term => !substringTerm.test(term))
  const wordMatches = words.length ? new RegExp(wordBoundaryBefore + '(?:' + words.map(escapeRegExp).join('|') + ')' + wordBoundaryAfter, 'gu') : null
  const parts = phrase.split(' ')
  const compact = phrase.length <= previewLimit && (
    parts.length === 1 && subwords.includes(phrase) && distinctTerms.every(term => phrase.includes(term)) ||
    parts.length === 2 && words.length > 0 && parts.every(part => distinctTerms.includes(part) && /^[\p{L}\p{N}_]+$/u.test(part))
      && distinctTerms.every(term => parts.some(part => part.includes(term)))
  )
  const compactPhrase = compact ? new RegExp(left + escapeRegExp(phrase) + right, 'u') : null
  const best = { literal: true, coverage: distinctTerms.length, width: phrase.length }
  return (text, alreadyNormalized = false) => {
    const normalized = alreadyNormalized ? text : normalizeSearchText(text)
    // A complete single term or two terms separated by a word boundary already cover the shortest possible span.
    if (compactPhrase && normalized.includes(phrase) && compactPhrase.test(normalized)) return best
    const literal = matchesPhrase.test(normalized)
    const spans = wordMatches ? Array.from(normalized.matchAll(wordMatches), match => ({
      term: match[0], start: match.index, end: match.index + match[0].length,
    })) : []
    for (const term of subwords) {
      for (let start = normalized.indexOf(term); start !== -1; start = normalized.indexOf(term, start + 1)) {
        spans.push({ term, start, end: start + term.length })
      }
    }
    spans.sort((a, b) => a.end - b.end)
    const starts = new Map()
    let coverage = 0
    let width = Infinity
    for (const span of spans) {
      starts.set(span.term, Math.max(starts.get(span.term) ?? 0, span.start))
      let count = 0
      let earliest = span.end
      for (const [term, start] of starts) {
        if (span.end - start > previewLimit) starts.delete(term)
        else {
          count++
          earliest = Math.min(earliest, start)
        }
      }
      const distance = span.end - earliest
      if (count > coverage || count === coverage && distance < width) {
        coverage = count
        width = distance
      }
    }
    return { literal, coverage, width }
  }
}

function previewStart(spans, width, lastStart, rank) {
  // Each occurrence contributes its term for every window that contains the full occurrence.
  const events = []
  for (const { term, start, end } of spans) {
    const first = Math.max(0, end - width)
    const last = Math.min(start, lastStart)
    if (first <= last) events.push({ at: first, term, delta: 1 }, { at: last + 1, term, delta: -1 })
  }
  events.sort((a, b) => a.at - b.at)
  const active = new Map()
  let best = { first: 0, last: 0, score: null }
  for (let i = 0; i < events.length;) {
    const at = events[i].at
    do {
      const { term, delta } = events[i++]
      const count = (active.get(term) ?? 0) + delta
      if (count) active.set(term, count)
      else active.delete(term)
    } while (events[i]?.at === at)
    if (!active.size) continue
    const score = rank ? rank(active.keys()) : active.size
    const diff = rank ? compareWindowScores(score, best.score) : score - (best.score ?? 0)
    if (diff > 0) best = { score, first: at, last: events[i].at - 1 }
    else if (!diff && at === best.last + 1) best.last = events[i].at - 1
  }
  if (!best.score) return 0
  let anchor = Infinity
  for (const { start, end } of spans) {
    if (start >= best.first && end <= best.first + width) anchor = Math.min(anchor, start)
  }
  return Math.max(best.first, Math.min(best.last, anchor - 64))
}

function clippedPreview(text, start) {
  // Keep both halves of a Unicode surrogate pair on the same side of a cut.
  const lowSurrogate = at => /[\uDC00-\uDFFF]/u.test(text[at] ?? '')
  if (lowSurrogate(start)) start++
  let end = Math.min(text.length, start + previewLimit - Number(start > 0))
  if (end < text.length) {
    end--
    if (lowSurrogate(end)) end--
  }
  return formatPreview(text, start, end)
}

function formatPreview(text, start, end) {
  return `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}

function fitsPreview(text, { start, end }) {
  return end - start + Number(start > 0) + Number(end < text.length) <= previewLimit
}

function phrasePreview(text, phrase) {
  const canonical = text.normalize('NFKC')
  const normalized = canonical.toLocaleLowerCase()
  const matches = Array.from(normalized.matchAll(phrase), match => ({
    start: match.index, end: match.index + match[1].length,
  }))
  const spans = originalSpans(text, canonical, normalized, matches)
  if (!spans.length) return null
  const segments = sentences.segment(text)
  let first
  for (const span of spans) {
    if (!fitsPreview(text, span)) continue
    first ??= span
    const sentence = segments.containing(span.start)
    const start = sentence.index + sentence.segment.length - sentence.segment.trimStart().length
    const end = sentence.index + sentence.segment.trimEnd().length
    if (start <= span.start && end >= span.end && fitsPreview(text, { start, end })) {
      return formatPreview(text, start, end)
    }
  }
  if (!first) return null
  const width = previewLimit - 2
  const start = Math.min(first.start, Math.max(0, first.end - width, Math.min(first.start - 64, text.length - width)))
  return clippedPreview(text, start)
}

/** Return a bounded, verbatim source excerpt around a full phrase or matching terms. */
export function historyMatchPreview(text, termGroups, phrase = null) {
  if (text.length <= previewLimit) return text
  const preferred = phrase && phrasePreview(text, phrase)
  if (preferred) return preferred
  const spans = historyTermSpans(text, [...new Set(termGroups.flat())])
  const width = previewLimit - 2
  return clippedPreview(text, spans.length ? previewStart(spans, width, text.length - width) : 0)
}

/** Prioritize new complete terms and names before repeats. Fragments never outweigh complete hits. */
export function associationTerms(fullTerms = [], supplemental = [], topics = [], weak = [], weights) {
  const full = new Set(fullTerms), names = new Set(supplemental), topic = new Set(topics)
  const terms = new Set([...full, ...names, ...topic, ...weak])
  function rank(hits, covered) {
    let fresh = 0, freshWeight = 0, freshNames = 0, count = 0, weight = 0, labels = 0
    let freshTopics = 0, topicCount = 0, freshWeak = 0, fragments = 0
    for (const term of hits) {
      const added = !covered.has(term)
      if (full.has(term)) {
        const value = weights?.get(term) ?? 1
        count++
        weight += value
        if (added) {
          fresh++
          freshWeight += value
        }
      } else if (names.has(term)) {
        labels++
        if (added) freshNames++
      } else if (topic.has(term)) {
        topicCount++
        if (added) freshTopics++
      } else {
        fragments++
        if (added) freshWeak++
      }
    }
    return [fresh, freshWeight, freshNames, count, weight, labels, freshTopics, topicCount, freshWeak, fragments]
  }
  return { terms, rank }
}

/** Compare two lexicographic window ranks. Positive means the left window has better evidence. */
export function compareWindowScores(left, right) {
  if (!right) return 1
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] - right[i]
  return 0
}

/** Cache source offsets only. Shared messages can require a different window for every task. */
export function associationPreview(hit, policy, covered, cache) {
  const { text, rowid, matchedTerms } = hit
  if (text.length <= previewLimit) return text
  let spans = cache?.get(rowid)
  if (!spans) {
    spans = historyTermSpans(text, matchedTerms, true)
    cache?.set(rowid, spans)
  }
  let start = previewStart(spans, previewLimit, text.length - previewLimit, terms => policy.rank(terms, covered))
  if (/[\uDC00-\uDFFF]/u.test(text[start])) start++
  let end = start + previewLimit
  if (/[\uDC00-\uDFFF]/u.test(text[end])) end--
  return text.slice(start, end)
}
