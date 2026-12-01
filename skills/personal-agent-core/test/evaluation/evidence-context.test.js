import assert from 'node:assert/strict'
import test from 'node:test'
import { createFixture } from './fixture.js'

const createdAt = '2026-10-01T00:00:00.000Z'
const messages = Array.from({ length: 130 }, (_, index) => ({
  id: 'message-' + String(index).padStart(3, '0'), createdAt, text: 'Original ' + index,
  role: index % 2 ? 'assistant' : 'user',
}))
const long = '😀'.repeat(1100) + 'end of original'
messages[60].text = long
const corpus = { datasetId: 'evidence-context-test', families: [{
  id: 'context-project', memories: [], sessions: [{ id: 'context-session', title: 'Context', messages }],
  sessionTasks: [{ id: 'context-task', sessionId: 'context-session', title: 'Context', objective: 'Read sources',
    summary: '', status: 'completed', sourceMessageIds: messages.filter((_, i) => i !== 63).map(message => message.id) }],
}] }

for (const coldBodies of [false, true]) test('evidence context pages readable source text in original order, cold=' + coldBodies, async () => {
  const fixture = await createFixture(corpus, { coldBodies })
  try {
    const { service, maps } = fixture
    const db = service.database.db
    const id = index => maps.messages.get(messages[index].id)
    db.prepare("UPDATE evidence SET redaction_state='redacted' WHERE evidence_id=?").run(id(64))
    const otherProject = service.ledger.upsertProject({ name: 'Other', canonicalPath: fixture.root + '/other' })
    const otherTask = service.ledger.createTask({ objective: 'Other project', projectId: otherProject.projectId })
    db.prepare('UPDATE evidence SET task_id=? WHERE evidence_id=?').run(otherTask.taskId, id(61))
    const scope = { action: 'memory_get', sessionTaskId: 'context-task', projectId: maps.projects.get('context-project') }
    const read = args => service.operate({ ...scope, evidenceId: id(62), ...args })
    const page = await read({})
    assert.equal(page.content, messages[62].text)
    assert.equal(page.surrounding.length, 100)
    assert.equal(page.contextPage.nextOffset, 100)
    assert.deepEqual(page.surrounding.map(message => message.id), page.surrounding.map(message => message.id).sort())
    assert.equal(page.surrounding.find(message => message.evidenceId === id(65)).source.authorRole, 'assistant')
    assert.equal(page.surrounding.find(message => message.evidenceId === id(65)).source.citation.locator, 'seq:66')
    const next = await read({ contextOffset: page.contextPage.nextOffset })
    assert.equal(next.contextPage.hasMore, false)
    const all = page.surrounding.concat(next.surrounding).map(message => message.evidenceId)
    assert.deepEqual(new Set(all), new Set(messages.map((_, i) => id(i)).filter(evidenceId =>
      ![61, 62, 63, 64].some(i => id(i) === evidenceId))))
    assert.equal(all.length, new Set(all).size)
    assert.deepEqual((await read({ contextLimit: 0 })).surrounding, [])
    assert.deepEqual((await read({ contextLimit: 2 })).surrounding.map(message => message.evidenceId), [id(59), id(60)])
    const excerpt = page.surrounding.find(message => message.evidenceId === id(60))
    assert.ok(excerpt.truncated && excerpt.content.isWellFormed() && long.startsWith(excerpt.content))
    assert.equal((await read({ evidenceId: id(60), contextLimit: 0 })).content, long)
    for (const request of [{ contextLimit: 201 }, { contextLimit: -1 }, { contextLimit: 1.5 }, { contextOffset: -1 }, { evidenceId: undefined, contextLimit: 1 }]) {
      await assert.rejects(read(request), { code: 'INVALID_MEMORY_CONTEXT', statusCode: 400 })
    }
    service.config = { ...service.config, memoryContextOutputChars: 20 }
    const bounded = await read({})
    assert.ok(bounded.contextPage.hasMore && bounded.contextPage.nextOffset > 0)
    assert.ok(bounded.surrounding.reduce((sum, message) => sum + message.content.length, 0) <= 20)
    if (coldBodies) {
      db.prepare(`UPDATE source_blobs SET compressed=? WHERE content_hash=(SELECT content_hash FROM evidence WHERE evidence_id=?)`)
        .run(Buffer.from('damaged archive'), id(60))
      const damaged = await read({ contextLimit: 1 })
      assert.equal(damaged.content, messages[62].text)
      assert.equal(damaged.surrounding[0].evidenceId, id(60))
      assert.equal(damaged.surrounding[0].content, null)
      assert.equal(damaged.surrounding[0].unavailable, true)
      await assert.rejects(read({ evidenceId: id(60), contextLimit: 0 }), { code: 'SOURCE_TEXT_UNAVAILABLE' })
    }
  } finally {
    await fixture.close()
  }
})
