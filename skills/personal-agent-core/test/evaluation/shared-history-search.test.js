import assert from 'node:assert/strict'
import test from 'node:test'
import { createFixture } from './fixture.js'

test('history search and execution candidate pages account for matches and fallback records separately', async () => {
  const sessionId = 'search-session'
  const query = 'invoice rounding'
  const messages = []
  const sessionTasks = Array.from({ length: 100 }, (_, index) => {
    const id = 'sample-' + String(index).padStart(2, '0')
    const match = index < 23
    const texts = match ? ['The invoice entry is archived.', 'The rounding decision is recorded.'] : ['An independent manual was filed.']
    const sourceMessageIds = texts.map((text, position) => {
      const messageId = id + '-' + position
      messages.push({ id: messageId, text, role: 'user', createdAt: new Date(Date.UTC(2026, 8, 1 + index)).toISOString() })
      return messageId
    })
    return { id, sessionId, title: 'Review ' + id, objective: 'Archive ' + id, summary: 'Synthetic records.', status: 'open', sourceMessageIds }
  })
  const fixture = await createFixture({ datasetId: 'candidate-fill', families: [{
    id: 'candidate-family', sessions: [{ id: sessionId, title: 'Review history', messages }], sessionTasks, memories: [],
  }] }, { asOf: '2026-12-15T00:00:00Z' })
  try {
    const { service } = fixture
    const first = await service.operate({ action: 'search_history', query, limit: 20 })
    const second = await service.operate({ action: 'memory_search', query, limit: 20, offset: 20 })
    const page = await service.readQuery('discover', { objective: 'Continue archived invoices', query, limit: 20, offset: 20 })
    assert.equal(first.total, 23)
    assert.equal(first.hasMore, true)
    assert.equal(second.historyPage.total, 23)
    assert.equal(second.historyPage.hasMore, false)
    assert.deepEqual(page.candidates.slice(0, 3).map(row => row.sessionTaskId), second.sessionTasks.map(row => row.id))
    assert.ok(page.candidates.slice(0, 3).every(row => !row.isFallback && row.matchedEvidence.length === 2))
    assert.equal(page.candidates.filter(row => row.isFallback).length, 17)
    assert.equal(page.coverage.nextOffset, 40)
    const seen = new Set()
    for (let offset = 0; offset <= 100; offset += 20) {
      const value = await service.readQuery('discover', { objective: 'Continue archived invoices', query, limit: 20, offset })
      for (const row of value.candidates) {
        assert(!seen.has(row.sessionTaskId))
        seen.add(row.sessionTaskId)
      }
      assert.equal(value.coverage.truncated, offset + 20 < 100)
    }
    assert.equal(seen.size, 100)
    const absent = await service.operate({ action: 'search_history', query: 'xylophone', limit: 20 })
    assert.deepEqual([absent.results.length, absent.total, absent.hasMore], [0, 0, false])
  } finally {
    await fixture.close()
  }
})

test('partial memory matches preserve sources and identify uncovered query terms', async () => {
  const texts = ['Invoice rounding uses half-even.', 'The invoice records the reason for rounding.', 'Invoice tracking was discussed.']
  const messages = texts.map((text, index) => ({ id: String(index), text, role: 'user', createdAt: '2026-09-01T00:00:00Z' }))
  const memories = messages.map(message => ({
    id: message.id, status: 'user-stated', text: message.text, evidence: [{ messageId: message.id, quote: message.text }],
  }))
  const fixture = await createFixture({ datasetId: 'memory-rank', families: [{
    id: 'remembered-invoice', sessions: [{ id: 'session', title: 'Invoice notes', messages }], sessionTasks: [], memories,
  }] })
  try {
    const { service, maps } = fixture
    service.database.db.prepare('UPDATE memory_records SET recorded_at=? WHERE memory_id=?')
      .run('2026-09-01T00:00:00Z', maps.memories.get('0'))
    const request = { action: 'memory_search', includeHistory: false, query: 'invoice rounding', limit: 1 }
    const exact = await service.operate(request)
    assert.equal(exact.memories[0].id, maps.memories.get('0'))
    assert.equal(exact.memoryPage.nextOffset, 1)
    assert.equal((await service.operate({ ...request, memoryOffset: 1 })).memories[0].id, maps.memories.get('1'))
    const partial = await service.operate({ ...request, query: 'invoice rounding refund', limit: 20 })
    assert.deepEqual(partial.memories.map(row => row.id), ['0', '1', '2'].map(id => maps.memories.get(id)))
    const item = partial.memories.find(row => row.id === maps.memories.get('0'))
    assert.deepEqual(item.matchedTerms, ['invoice', 'rounding'])
    assert.deepEqual(item.missingTerms, ['refund'])
    assert.equal(item.sources[0].evidenceId, maps.messages.get('0'))
    const single = partial.memories.find(row => row.id === maps.memories.get('2'))
    assert.deepEqual(single.matchedTerms, ['invoice'])
    assert.deepEqual(single.missingTerms, ['rounding', 'refund'])
    assert.equal(partial.memoryRetrieval.minimumFullMatches, 1)
    const five = await service.operate({ ...request, query: 'invoice rounding refund exchange credit', limit: 20 })
    assert.deepEqual(five.memories.map(row => row.id), ['0', '1'].map(id => maps.memories.get(id)))
    assert.equal(five.memoryRetrieval.minimumFullMatches, 2)
    const nine = await service.operate({ ...request, query: 'invoice rounding refund exchange credit payment balance tax shipping', limit: 20 })
    assert.deepEqual(nine.memories, [])
    assert.equal(nine.memoryRetrieval.minimumFullMatches, 3)
  } finally {
    await fixture.close()
  }
})
