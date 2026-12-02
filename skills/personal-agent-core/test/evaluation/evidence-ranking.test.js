import assert from 'node:assert/strict'
import test from 'node:test'
import { compileHistoryMatchRank, searchTerms } from '../../lib/fts.js'
import { createFixture } from './fixture.js'

const rank = query => compileHistoryMatchRank(query, searchTerms(query))

test('strict evidence ranking honors phrase boundaries, Unicode and the preview span', () => {
  const score = rank('invoice rounding')
  assert.equal(score('ＩＮＶＯＩＣＥ\nrounding rule').literal, true)
  assert.equal(score('preinvoice rounding or invoice roundings').literal, false)
  assert.equal(score('invoice, rounding').literal, false)
  assert.equal(score('rounding invoice').literal, false)
  assert.equal(score('invoice ' + ' '.repeat(240) + 'rounding').coverage, 1)
  assert.equal(score('invoice ' + '.'.repeat(224) + 'rounding').coverage, 2)
  assert.equal(score('invoice, rounding').width, 17)
  assert.equal(rank('签收日期')('实际签收日期').literal, true)
  assert.equal(rank('latency (budget)')('latency (budget) threshold').literal, true)
  assert.equal(rank('latency'), null)
})

for (const coldBodies of [false, true]) test(`strict evidence preview ranking uses ${coldBodies ? 'archived' : 'hot'} source text in both tools`, async () => {
  const query = 'invoice rounding'
  const text = 'Invoice rounding uses half-even to two decimal places.'
  const texts = [
    'The invoice note references the rounding discussion.',
    'rounding for the invoice remains open.',
    'Invoice: rounding.', 'Invoice: rounding.',
    'Invoice ' + '.'.repeat(240) + ' rounding.',
    'A decision was recorded.', text,
  ]
  const messages = texts.map((body, index) => ({
    id: 'message-' + index, text: body, createdAt: '2026-10-01T00:00:00Z', role: 'user',
  }))
  const fixture = await createFixture({ datasetId: 'evidence-ranking-test', families: [{
    id: 'invoice', memories: [], sessions: [{ id: 'session', title: 'Review', messages }],
    sessionTasks: [{ id: 'invoice-task', sessionId: 'session', title: 'Invoice validation', objective: 'Verify calculation',
      summary: 'Review invoice rounding', status: 'completed', sourceMessageIds: messages.map(message => message.id) }],
  }] }, { coldBodies })
  try {
    const { service, maps } = fixture
    const annotated = maps.messages.get('message-5')
    service.database.db.prepare('UPDATE evidence SET memory_note=?,memory_tags_json=? WHERE evidence_id=?')
      .run('invoice', '["rounding"]', annotated)
    service.memory.refreshEvidenceFts(annotated)
    for (const action of ['search_history', 'memory_search']) {
      const result = await service.operate({ action, query })
      const records = result.results ?? result.sessionTasks
      assert.equal(records[0].matchCount, texts.length - 1)
      assert.deepEqual(records[0].matches.map(match => match.evidenceId),
        [6, 2, 3, 1, 0].map(index => maps.messages.get('message-' + index)))
      const { evidenceId, snippet } = records[0].matches[0]
      assert.equal(snippet, text)
      const evidence = await service.operate({ action: 'memory_get', sessionTaskId: records[0].id, evidenceId })
      assert.equal(evidence.content, text)
    }
  } finally {
    await fixture.close()
  }
})
