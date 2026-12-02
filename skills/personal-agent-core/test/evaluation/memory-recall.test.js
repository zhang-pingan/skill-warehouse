import assert from 'node:assert/strict'
import test from 'node:test'
import { createFixture } from './fixture.js'
import { memoryRecallCorpus } from './memory-recall-run.js'
import { memoryTopicTerms } from '../../lib/memory-recall.js'

const isolated = async (t, corpus = memoryRecallCorpus(1).corpus, options = {}) => {
  const f = await createFixture(corpus, options)
  t.after(() => f.close())
  return f
}
const search = (f, query, options = {}) => f.service.readQuery('search', { query, ...options })

function records(direct = 0, associated = 0) {
  const messages = [], memories = [], sessionTasks = []
  const add = (id, content, quote, taskId) => {
    messages.push({ id, text: quote, role: 'user', createdAt: '2026-10-01T00:00:00Z' })
    memories.push({ id, text: content, status: 'user-stated', sessionTaskId: taskId, evidence: [{ messageId: id, quote }] })
  }
  for (let i = 0; i < direct; i++) add('direct-' + i, `export charset setting ${i}`, `export charset setting ${i}`)
  for (let i = 0; i < associated; i++) {
    const task = 'task-' + i
    add('linked-' + i, `Use UTF-8 option ${i}`, `export charset uses UTF-8 option ${i}`, task)
    sessionTasks.push({ id: task, sessionId: 'session', title: 'export charset', objective: 'Maintain encoding', summary: '', status: 'open', sourceMessageIds: ['linked-' + i] })
  }
  return { datasetId: 'memory-pages', families: [{ id: 'family', sessions: [{ id: 'session', title: 'Encoding', messages }], memories, sessionTasks }] }
}

test('direct and task-linked memory pages share one limit and preserve direct priority', async t => {
  const f = await isolated(t, records(28, 15))
  const pages = []
  for (const memoryOffset of [0, 20, 40]) pages.push(await search(f, 'export charset', { limit: 20, memoryOffset }))
  assert.deepEqual(pages.map(page => page.memoryPage.returned), [{ direct: 20, taskLinked: 0 }, { direct: 8, taskLinked: 12 }, { direct: 0, taskLinked: 3 }])
  assert.equal(pages[0].memoryPage.remaining.direct, 'yes')
  assert.equal(pages[0].memoryPage.remaining.taskLinked, 'unknown')
  assert.equal(pages[0].memoryPage.linkedRecall.status, 'incomplete')
  assert.equal(pages[1].memoryPage.linkedRecall.status, 'complete')
  assert.equal(pages[2].memoryPage.hasMore, false)
  assert.equal(pages[2].memoryPage.nextOffset, null)
  assert.equal(new Set(pages.flatMap(page => page.memories.map(row => row.id))).size, 43)
  const outside = await search(f, 'export charset', { memoryOffset: 100 })
  assert.deepEqual(outside.memories, [])
  const capped = await search(f, 'export charset', { limit: 200 })
  assert.equal(capped.memoryPage.limit, 100)
  assert.equal(capped.memories.length, 43)
})

test('association uses the complete matching task set independently of the history page', async t => {
  const f = await isolated(t, records(0, 25), { coldBodies: true })
  const first = await search(f, 'export charset', { limit: 1 })
  const other = await search(f, 'export charset', { limit: 1, offset: 24 })
  assert.notDeepEqual(first.sessionTasks.map(row => row.id), other.sessionTasks.map(row => row.id))
  assert.deepEqual(first.memories, other.memories)
  const calls = []
  const list = f.service.ledger.history.list.bind(f.service.ledger.history)
  f.service.ledger.history.list = args => { calls.push(args); return list(args) }
  f.service.memory.search('export charset', { limit: 1 })
  assert.equal(calls.length, 1)
  f.service.memory.search('export charset', { includeHistory: false })
  assert.equal(calls.length, 1)
  const disabled = await search(f, 'export charset', { includeHistory: false })
  assert.deepEqual(disabled.memories, [])
  assert.equal(disabled.memoryPage.linkedRecall.status, 'disabled')
})

test('related memories rank by their supporting quotation and keep the same evidence-task path', async t => {
  const f = await isolated(t)
  const value = await search(f, 'export charset')
  assert.equal(value.memories[0].id, f.maps.memories.get('recall-0-linked'))
  const memory = value.memories[0]
  assert.deepEqual(memory.matchedTerms, [])
  assert.deepEqual(memory.missingTerms, ['export', 'charset'])
  assert.deepEqual(memory.association.match.matchedTerms, ['export', 'charset'])
  assert.equal(memory.association.sessionTaskId, 'recall-0-task')
  const original = await f.service.readQuery('get', { sessionTaskId: memory.association.sessionTaskId, evidenceId: memory.association.evidenceId })
  assert(original.content.includes(memory.association.quote))
  assert(value.memories.every(record => record.matchMode === 'task-linked'))
  assert.equal(value.memories[1].id, f.maps.memories.get('recall-0-other'))
})

test('a better supporting quote wins even when its task has a lower search rank', async t => {
  const corpus = records(0, 1)
  const family = corpus.families[0]
  family.sessions[0].messages.push({ id: 'unrelated-quote', text: 'We prefer Unicode for portability.', role: 'user', createdAt: '2026-10-01T00:00:00Z' })
  family.memories[0].evidence.push({ messageId: 'unrelated-quote', quote: 'We prefer Unicode for portability.' })
  family.sessionTasks.push({ id: 'top-task', sessionId: 'session', title: 'export charset', objective: 'export charset', summary: '', status: 'open', sourceMessageIds: ['unrelated-quote'] })
  family.sessionTasks[0].title = 'File format choices'
  const f = await isolated(t, corpus)
  f.service.database.db.prepare('INSERT INTO session_task_memories VALUES(?,?)').run('top-task', f.maps.memories.get('linked-0'))
  const response = await search(f, 'export charset')
  const item = response.memories[0]
  assert.equal(response.sessionTasks[0].id, 'top-task')
  assert.equal(item.association.sessionTaskId, 'task-0')
  assert.equal(item.association.evidenceId, f.maps.messages.get('linked-0'))
  const before = response.memories.map(row => row.id)
  f.service.database.db.prepare('INSERT OR IGNORE INTO session_task_messages VALUES(?,?)').run('top-task', 'linked-0')
  const changed = await search(f, 'export charset')
  assert.deepEqual(changed.memories.map(row => row.id), before)
  assert.equal(changed.memories[0].association.sessionTaskId, 'top-task')
})

test('invalid quotes, redacted sources and wrong task ownership do not admit linked memories', async t => {
  const f = await isolated(t, records(0, 3))
  const db = f.service.database.db
  db.prepare('UPDATE memory_sources SET quote=? WHERE memory_id=?').run('invented quotation', f.maps.memories.get('linked-0'))
  db.prepare("UPDATE evidence SET redaction_state='redacted' WHERE evidence_id=?").run(f.maps.messages.get('linked-1'))
  db.prepare('DELETE FROM session_task_messages WHERE message_id=?').run('linked-2')
  const result = await search(f, 'export charset')
  assert.deepEqual(result.memories, [])
  assert.equal(result.memoryPage.remaining.taskLinked, 'no')
})

test('qualified candidate memories rank by relevance and are still excluded when disabled', async t => {
  const f = await isolated(t)
  const id = f.maps.memories.get('recall-0-phrase')
  f.service.database.db.prepare('UPDATE memory_records SET recorded_at=? WHERE memory_id=?').run('2026-08-01T00:00:00Z', id)
  const enabled = await search(f, 'invoice rounding', { includeCandidates: true, includeHistory: false })
  assert.equal(enabled.memories[0].id, id)
  assert.deepEqual(enabled.memories[0].missingTerms, [])
  assert.deepEqual(enabled.memories[0].match.fields.content.filter(term => ['invoice', 'rounding'].includes(term)), ['invoice', 'rounding'])
  const disabled = await search(f, 'invoice rounding', { includeHistory: false })
  assert(disabled.memories.every(row => row.id !== id))
})

test('natural-language topics preserve business names, identifiers and conditions', () => {
  assert.deepEqual(memoryTopicTerms('帮我查一下退款规则'), ['退款', '款规', '规则'])
  assert.deepEqual(memoryTopicTerms('帮我查一下任务调度规则'), ['任务', '务调', '调度', '度规', '规则'])
  assert.deepEqual(memoryTopicTerms('invoice rounding'), [])
  assert.deepEqual(memoryTopicTerms('finding invoice'), [])
  assert.deepEqual(memoryTopicTerms('搜索引擎规则'), [])
  assert.deepEqual(memoryTopicTerms('“帮我查一下”组件'), [])
  assert(memoryTopicTerms('请搜索 不要删除 ABC_42 之前的记录').includes('abc_42'))
  assert(memoryTopicTerms('请搜索 不要删除 ABC_42 之前的记录').includes('不要'))
})

test('full identifiers remain required even when other query terms can match weak fragments', async t => {
  const f = await isolated(t)
  assert.deepEqual((await search(f, '退款规则 ABC_42', { includeHistory: false })).memories, [])
  assert.deepEqual((await search(f, 'export charset ABC_42')).memories, [])
})

test('direct and linked overlap is deduplicated and does not consume extra page capacity', async t => {
  const f = await isolated(t, records(0, 2))
  const id = f.maps.memories.get('linked-0')
  f.service.database.db.prepare('UPDATE memory_records SET content=? WHERE memory_id=?').run('export charset uses UTF-8', id)
  f.service.memory.rebuildIndex()
  const result = await search(f, 'export charset', { limit: 1 })
  assert.equal(result.memories[0].id, id)
  assert.equal(result.memories[0].match.origin, 'direct')
  assert.equal(result.memoryPage.remaining.taskLinked, 'yes')
  const next = await search(f, 'export charset', { limit: 1, memoryOffset: 1 })
  assert.equal(next.memories[0].id, f.maps.memories.get('linked-1'))
})

test('association failures reject the merged page instead of claiming no linked memories', async t => {
  const f = await isolated(t, records(0, 1), { coldBodies: true })
  f.service.database.db.prepare('UPDATE source_blobs SET compressed=?').run(Buffer.from('invalid archive'))
  await assert.rejects(search(f, 'export charset'), { code: 'MEMORY_LINKED_RECALL_FAILED' })
})

test('linked memories respect project, source, validity and entity restrictions', async t => {
  const f = await isolated(t, memoryRecallCorpus(2).corpus)
  const ownProject = f.maps.projects.get('recall-0')
  const own = f.maps.memories.get('recall-0-linked')
  assert((await search(f, 'export charset', { projectId: ownProject })).memories.some(row => row.id === own))
  assert((await search(f, 'export charset', { projectId: ownProject })).memories.every(row => row.id !== f.maps.memories.get('recall-1-linked')))
  assert.deepEqual((await search(f, 'export charset', { sourceSystem: 'codex', projectId: ownProject })).memories, [])
  assert.deepEqual((await search(f, 'export charset', { entityId: 'unavailable-entity' })).memories, [])
  f.service.database.db.prepare('UPDATE memory_records SET valid_to=?').run('2026-01-01T00:00:00Z')
  assert.deepEqual((await search(f, 'export charset')).memories, [])
})

test('nullable source quotations remain usable without manufacturing quote matches', async t => {
  const f = await isolated(t, records(0, 1))
  f.service.database.db.prepare('UPDATE memory_sources SET quote=NULL').run()
  const record = (await search(f, 'export charset')).memories[0]
  assert.equal(record.association.quoteAvailable, false)
  assert.equal(record.association.quote, null)
  assert.equal(record.association.match.extent, 'none')
  assert.equal(record.match.origin, 'task-linked')
})

test('shared fragment weights and full-parent suppression explain actual memory matches', async t => {
  const f = await isolated(t)
  const weak = await search(f, '退款规则 审批条件', { includeHistory: false })
  const row = weak.memories.find(item => item.id === f.maps.memories.get('recall-0-weak'))
  assert(row)
  assert.deepEqual(row.matchedTerms, [])
  assert(row.match.weakTerms.includes('退款'))
  assert(row.match.weakTerms.includes('规则'))
  const full = await search(f, '退款规则', { includeHistory: false })
  assert.equal(full.memories[0].id, f.maps.memories.get('recall-0-topic'))
})

test('exactly full pages, empty results and punctuation have truthful pagination', async t => {
  const f = await isolated(t, records(20, 0))
  const full = await search(f, 'export charset', { limit: 20 })
  assert.equal(full.memories.length, 20)
  assert.equal(full.memoryPage.hasMore, false)
  assert.equal(full.memoryPage.nextOffset, null)
  for (const query of ['nonexistentquasarpayload', '!!!']) {
    const empty = await search(f, query)
    assert.deepEqual(empty.memories, [])
    assert.equal(empty.memoryPage.hasMore, false)
    assert.deepEqual(empty.memoryPage.returned, { direct: 0, taskLinked: 0 })
  }
})
