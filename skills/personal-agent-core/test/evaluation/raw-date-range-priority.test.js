import assert from 'node:assert/strict'
import test from 'node:test'
import { createFixture } from './fixture.js'
import { rawDateRangePriorityCorpus } from './raw-date-range-priority.js'

for (const split of ['preflight', 'confirm']) test(`R-029 ${split} fixtures distinguish in-range decisions from in-range validity`, async t => {
  const data = rawDateRangePriorityCorpus(split)
  assert.equal(data.cases.filter(item => item.category === 'decision-in-range').length, split === 'preflight' ? 8 : 12)
  assert.equal(data.cases.filter(item => item.category === 'rule-valid-during-range').length, 4)

  for (const item of data.cases) {
    const family = data.corpus.families.find(row => row.id === item.familyId)
    const fixture = await createFixture({ synthetic: true, datasetId: family.id, families: [family] })
    t.after(() => fixture.close())
    const projectId = fixture.maps.projects.get(item.projectId)
    const response = await fixture.service.operate({ action: 'search_history', query: item.query, from: item.from, to: item.to,
      projectId, limit: item.pageLimit })
    assert.equal(response.range.from, item.from)
    assert.equal(response.range.to, item.to)

    if (item.category === 'decision-in-range') {
      assert.equal(response.total, 25)
      assert.equal(response.records.length, 20)
      assert(response.hasMore)
      assert(!response.records.some(row => row.id === item.expectedTaskId))
      assert(response.records.every(row => row.recordedAt >= item.from && row.recordedAt <= item.to))
      assert(response.records.every(row => row.matches.every(match => match.occurredAt < item.from)))
      const next = await fixture.service.operate({ action: 'search_history', query: item.query, from: item.from, to: item.to,
        projectId, limit: item.pageLimit, offset: 20 })
      const target = next.records.find(row => row.id === item.expectedTaskId)
      assert(target, `${item.id}: in-range gold must remain available on the next unchanged page`)
      assert(target.matches.some(match => match.occurredAt >= item.from && match.occurredAt <= item.to))

      const rawWithinRange = fixture.service.ledger.history.list({ query: item.query, from: item.from, to: item.to,
        projectId, rawSearch: true, rawWithinRange: true, limit: 20, _matchPreviews: true })
      assert(rawWithinRange.records.some(row => row.id === item.expectedTaskId))
      assert(rawWithinRange.records.every(row => row.matches.every(match => match.occurredAt >= item.from && match.occurredAt <= item.to)))
    } else {
      assert.equal(response.total, 1)
      assert.equal(response.records[0].id, item.expectedTaskId)
      const sources = response.records[0].matches
      assert(sources.some(match => match.occurredAt < item.from), `${item.id}: older source must remain searchable for an in-range validity question`)
      assert(sources.some(match => match.occurredAt >= item.from && match.occurredAt <= item.to), `${item.id}: in-range no-change evidence must remain visible`)
      const sourceIds = new Set(sources.map(match => match.evidenceId))
      assert(sourceIds.has(fixture.maps.messages.get(`${item.familyId}-existing-rule`)))
      assert(sourceIds.has(fixture.maps.messages.get(`${item.familyId}-unchanged`)))
    }
  }
})
