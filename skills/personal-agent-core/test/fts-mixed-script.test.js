import assert from 'node:assert/strict'
import test from 'node:test'
import { compileHistoryMatchRank, compileHistoryPreviewPhrase, matchesSearchTerms, normalizeSearchText, searchTerms } from '../lib/fts.js'

test('mixed Han and Latin queries match the corresponding source tokens', () => {
  const mixedTerms = searchTerms('保留NULL')
  assert.deepEqual(mixedTerms, ['保留', 'NULL'])
  assert.equal(matchesSearchTerms('保留NULL并增加缺失标记', mixedTerms), true)
  assert.equal(matchesSearchTerms('保留 NULL 并增加缺失标记', mixedTerms), true)
  assert.equal(matchesSearchTerms('NULL_VALUE 保留缺失标记', searchTerms('NULL_VALUE')), true)
})

test('Latin terms use complete boundaries beside Han text', () => {
  assert.equal(matchesSearchTerms('保留NULL并增加缺失标记', searchTerms('NULL')), true)
  assert.equal(matchesSearchTerms('保留NULL_VALUE并增加缺失标记', searchTerms('NULL')), false)
  assert.equal(matchesSearchTerms('保留NULLIFIED并增加缺失标记', searchTerms('NULL')), false)
  assert.equal(matchesSearchTerms('保留null并增加缺失标记', searchTerms('NULL')), true)
  assert.equal(matchesSearchTerms('保留ＮＵＬＬ并增加缺失标记', searchTerms('NULL')), true)
})

test('mixed full phrases rank and preview when followed by Han text', () => {
  const query = '保留NULL'
  const source = '建议为：保留NULL并增加缺失标记。'
  const rank = compileHistoryMatchRank(query, searchTerms(query))
  const phrase = compileHistoryPreviewPhrase(query)

  assert.equal(rank(source).literal, true)
  phrase.lastIndex = 0
  assert.equal(phrase.test(normalizeSearchText(source)), true)
  phrase.lastIndex = 0
  assert.equal(phrase.test(normalizeSearchText('建议为：保留NULLIFIED。')), false)
})

test('Chinese bigram matching remains available around Latin terms', () => {
  assert.equal(matchesSearchTerms('保留NULL并增加缺失标记', searchTerms('缺失标记')), true)
  assert.equal(matchesSearchTerms('保留NULL并增加缺失标记', searchTerms('保留NULL并增加缺失标记')), true)
})
