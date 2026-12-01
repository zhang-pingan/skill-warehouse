import assert from 'node:assert/strict'
import test from 'node:test'
import { createProjectSearchFixture, scenarios } from './project-search-fixture.js'

test('memory search applies project scope before choosing results and keeps their references in scope', async () => {
  const [entry] = scenarios
  const fixture = await createProjectSearchFixture({ entries: [entry], archived: true })
  try {
    const { a, b } = fixture.expected.get(entry.id)
    const search = request => fixture.service.operate({ action: 'memory_search', query: entry.query, ...request })
    const scoped = await search({ projectId: a.projectId, limit: 1 })
    assert.equal(scoped.retrieval.filters.projectId, a.projectId)
    assert.deepEqual(scoped.sessionTasks.map(task => task.id), [a.sessionTaskId])
    assert.deepEqual(scoped.sessionTasks[0].matches.map(hit => hit.evidenceId), [a.evidenceId])
    assert.deepEqual(scoped.experiences.map(hit => hit.id), [a.rawId])
    assert.deepEqual(scoped.tasks.map(task => task.id), [a.taskId])
    assert.deepEqual(scoped.memories.map(memory => memory.id), [a.memoryId])
    assert.deepEqual(scoped.memories[0].sources.map(source => source.evidenceId), [a.evidenceId])
    assert.deepEqual(scoped.memories[0].sessionTasks.map(task => task.id), [a.sessionTaskId])
    assert.ok(scoped.memories[0].relations.every(edge => edge.to_id !== b.taskId))
    assert.deepEqual(scoped.entities[0].attributes, {})
    assert.ok(scoped.relations.every(relation => relation.evidenceId === a.evidenceId))
    assert.equal(scoped.historyPage.total, 1)
    assert.equal(scoped.historyPage.supplementaryTotal, 1)
    assert.equal(scoped.historyPage.hasMore, false)
    assert.equal(scoped.coverage.sessions, 1)
    assert.deepEqual(scoped.coverage.errors, [])

    const later = await search({ projectId: a.projectId, limit: 1, offset: 1 })
    assert.deepEqual(later.sessionTasks, [])
    assert.deepEqual(later.experiences, [])
    const read = request => fixture.service.operate({ action: 'memory_get', projectId: a.projectId, ...request })
    const evidence = await read({ sessionTaskId: a.sessionTaskId, evidenceId: a.evidenceId })
    assert.equal(evidence.content, a.text)
    assert.equal(evidence.source.citation.locator, 'seq:1')
    assert.deepEqual(Object.keys(evidence).sort(), ['content', 'contextPage', 'id', 'projectId', 'source', 'surrounding', 'type'])
    assert.ok(evidence.surrounding.every(message => message.source.citation.externalId === evidence.source.citation.externalId))
    assert.deepEqual((await read({ sessionTaskId: a.sessionTaskId })).memories.map(memory => memory.id), [a.memoryId])
    assert.equal((await read({ historyMessageId: a.rawId })).id, a.rawId)
    assert.equal((await read({ memoryId: a.memoryId })).sources[0].evidenceId, a.evidenceId)
    assert.equal((await read({ edgeId: scoped.relations[0].id })).source.evidenceId, a.evidenceId)
    for (const reference of [
      { sessionTaskId: a.sessionTaskId, evidenceId: b.evidenceId },
      { sessionTaskId: b.sessionTaskId },
      { evidenceId: b.evidenceId },
      { memoryId: b.memoryId },
      { historyMessageId: b.rawId },
      { taskId: b.taskId },
    ]) await assert.rejects(read(reference), { code: 'MEMORY_PROJECT_RECORD_NOT_FOUND', statusCode: 404 })
    await assert.rejects(search({ projectId: 'missing-project' }), { code: 'MEMORY_PROJECT_NOT_FOUND', statusCode: 404 })
    const unscoped = await search({ limit: 50 })
    assert.equal(unscoped.historyPage.total, 2)
    assert.ok(unscoped.memories.some(memory => memory.content.endsWith('全局偏好')))
    assert.ok(unscoped.memories.some(memory => memory.content.endsWith('跨项目汇总')))
    assert.ok(!Object.hasOwn(unscoped.retrieval.filters, 'projectId'))
  } finally {
    await fixture.close()
  }
})
