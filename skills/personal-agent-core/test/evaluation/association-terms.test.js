/** Count actual query hits with their original identity at both association clipping stages. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { allocateAssociationInput } from '../../lib/association-budget.js'
import { associationCandidateView } from '../../lib/execution-info.js'
import { matchedSearchTerms } from '../../lib/fts.js'
import { stressFixture, stressMessage } from './association-samples.js'

const size = value => JSON.stringify(value).length
for (const position of ['start','late','beyond']) test('all 150 originals remain locatable with their own term at ' + position, async t => {
  const f = await stressFixture(600, 0, undefined, position)
  t.after(() => f.close())
  const { objective, projectId, query } = f.request
  const { candidates } = await f.service.readQuery('discover', { ...f.request, includeNamedAlternatives: true })
  const full = { objective, projectId, candidates: candidates.map(associationCandidateView) }
  assert.equal(allocateAssociationInput(full, size(full)), full)
  for (const limit of [size(full), 48000, 100000]) {
    const data = allocateAssociationInput(full, limit)
    assert(size(data) <= limit)
    assert.deepEqual(data.candidates.map(row => row.candidateId), candidates.map(row => row.candidateId))
    const ids = new Set()
    let covered = 0
    for (const row of data.candidates) {
      assert(row.summary)
      for (const [i, hit] of row.matchedEvidence.entries()) {
        const message = f.maps.evidence.get(hit.evidenceId)
        assert.equal('history-' + message.slice(0, -2), row.candidateId)
        const term = query.split(' ')[Number(message.at(-1))]
        const source = stressMessage(term, position)
        assert.equal(hit.truncated, source.length > 240)
        assert(hit.snippet && source.includes(hit.snippet))
        if (hit.snippet.includes(term)) covered++
        if (limit === 48000) assert(row.budget.shortened.includes(i))
        ids.add(hit.evidenceId)
      }
    }
    assert.equal(ids.size, 150)
    assert.equal(covered, 150, JSON.stringify({position, limit, chars: size(data), covered}))
  }
})

test('escaped, supplementary and mixed-script hits stay intact in dense, continuous evidence', () => {
  const padding = '🚲"\\\n'.repeat(35)
  const terms = ['退款','tax','汇率']
  const text = '退款' + padding + '退款ＴＡＸ汇率' + padding
  const input = { candidates: [{ candidateId: 'a', matchedTerms: terms, matchedEvidence: [
    { evidenceId: 'e', snippet: text, truncated: true }, { evidenceId: 'f', snippet: '短', truncated: false },
  ] }] }
  const minimum = size(allocateAssociationInput(input, 1))
  for (let extra = 0; extra < 200; extra++) {
    const data = allocateAssociationInput(input, minimum + extra)
    assert(size(data) <= minimum + extra)
    const [hit, short] = data.candidates[0].matchedEvidence
    if (hit.snippet) assert(hit.snippet.isWellFormed() && text.includes(hit.snippet))
    if (extra > 60) {
      assert.deepEqual(matchedSearchTerms(hit.snippet, terms), terms)
      assert.equal(short.snippet, '短')
    }
  }
})

test('later evidence covers a new term instead of repeating the first match', () => {
  const texts = ['发票' + '甲'.repeat(220), '发票' + '乙'.repeat(220) + '税率', '发票' + '丙'.repeat(220)]
  const input = { candidates: [{ candidateId: 'a', matchedTerms: ['发票','税率'],
    matchedEvidence: texts.map((snippet, i) => ({ evidenceId: String(i), snippet, truncated: false })) }] }
  const data = allocateAssociationInput(input, 390)
  const [first, second] = data.candidates[0].matchedEvidence
  assert(first.snippet.includes('发票'))
  assert(second.snippet.includes('税率'))
  assert(texts[1].includes(second.snippet))
})
