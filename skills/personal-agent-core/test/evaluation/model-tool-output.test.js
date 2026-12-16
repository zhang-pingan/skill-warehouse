/** Verify only the registered tool's text changes, including after loss of object identity on replay. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { TOOL } from '../../index.js'
import { createFixture, loadJson } from './fixture.js'
import { requestFor, protocol } from './run.js'

const json = value => JSON.parse(JSON.stringify(value))
const render = (args, value) => JSON.parse(TOOL.output.render(args, value)[0].text)
const filters = { query: '数据库 备份 保留', queryWeights: [{ term: '备份', weight: 4 }] }

async function fixture(t) {
  const corpus = loadJson('corpus.json')
  const f = await createFixture({ ...corpus, families: corpus.families.filter(row => protocol.splits.includes(row.split)) })
  t.after(() => f.close())
  return f
}

test('history rendering merges only recoverable fields and identical lists on real pages and JSON replay', async t => {
  const f = await fixture(t)
  for (const request of [filters, { ...filters, offset: 20 }, { ...filters, sort: 'recent', sourceSystem: 'dsh', includeTemporary: true },
    { query: 'impossible987654' }, {}, { ...filters, offset: 1000 }]) {
    const args = { action: 'search_history', ...request }
    const raw = await f.service.operate(args)
    const saved = json(raw)
    assert.equal(raw.records, raw.results)
    const text = render(args, raw)
    assert.deepEqual(json(raw), saved)
    assert.deepEqual(render(args, saved), text)
    assert.equal(text.records, undefined)
    assert.equal(text.historyRetrieval, undefined)
    assert.deepEqual(text.retrieval.filters, { ...saved.historyRetrieval.filters, ...saved.retrieval.filters })
    for (const key of ['taskPage','supplementaryPage','supplementary','coverage','total']) assert.deepEqual(text[key], saved[key])
    if (!request.query) assert.deepEqual(text.results, saved.results)
    for (const [i, task] of text.results.entries()) {
      if (!request.query) continue
      const original = saved.results[i]
      const { score, relevance, ...rest } = original
      assert.equal(score, task.matchedTerms.length)
      assert.equal(relevance.full, score)
      assert.equal(relevance.supplemental, task.match.supplementalNames.length)
      assert.equal(relevance.metadata, new Set(['title','goal','summary'].flatMap(k => task.match.fields[k] ?? [])).size)
      for (const key of ['full','supplemental','metadata','weak']) delete relevance[key]
      if (relevance.local) delete relevance.local.width
      assert.deepEqual(task, { ...rest, relevance })
    }
    const different = { ...saved, records: [...saved.records, { id: 'unique' }] }
    assert.deepEqual(render(args, different), different)
    const conflict = { ...saved, historyRetrieval: { ...saved.historyRetrieval, filters: { sort: 'different' } } }
    assert.deepEqual(render(args, conflict).historyRetrieval, conflict.historyRetrieval)
  }
})

test('conflicting counts, independent paging, unknown remaining and other groups survive rendering', async t => {
  const f = await fixture(t)
  const page = async extra => {
    const args = { action: 'memory_search', ...filters, ...extra }
    const raw = await f.service.operate(args)
    const before = json(raw)
    const view = render(args, raw)
    assert.deepEqual(json(raw), before)
    for (const key of ['memories','tasks','entities','experiences','historyPage','historyRetrieval','memoryPage','coverage']) assert.deepEqual(view[key], before[key])
    assert.deepEqual(view.retrieval.groups.history, before.retrieval.groups.history)
    assert.deepEqual(view.retrieval.groups.memories, before.memoryRetrieval)
    assert.equal(view.memoryRetrieval, undefined)
    return view
  }
  const first = await page({})
  assert.equal(first.retrieval.groups.memories.weighting.scope, 'direct-memories')
  assert.equal(first.historyRetrieval.weighting.scope, 'history-tasks')
  const next = await page({ offset: first.historyPage.nextOffset })
  const more = await page({ memoryOffset: first.memoryPage.nextOffset })
  assert.deepEqual(first.memories, next.memories)
  assert.deepEqual(first.sessionTasks, more.sessionTasks)
  assert.notDeepEqual(first.sessionTasks, next.sessionTasks)
  assert.notDeepEqual(first.memories, more.memories)
  assert.equal((await page({ includeHistory: false })).memoryPage.linkedRecall.status, 'disabled')
  await page({ query: 'zznosuchterm', queryWeights: [] })
  const args = { action: 'memory_search', ...filters }
  const raw = json(await f.service.operate(args))
  const row = raw.sessionTasks[0]
  row.score = 98
  Object.assign(row.relevance, { full: 99, metadata: 100, supplemental: 101, local: null })
  raw.memoryPage.remaining.taskLinked = 'unknown'
  raw.retrieval.groups.memories.remaining.taskLinked = 'no'
  raw.memoryRetrieval.terms = ['different']
  const view = render(args, raw)
  assert.equal(view.memoryPage.remaining.taskLinked, 'unknown')
  assert.equal(view.retrieval.groups.memories.remaining.taskLinked, 'no')
  assert.deepEqual(view.memoryRetrieval, raw.memoryRetrieval)
  assert.equal(view.sessionTasks[0].score, 98)
  for (const k of ['full','metadata','supplemental','local']) assert.equal(view.sessionTasks[0].relevance[k], row.relevance[k])
  assert.deepEqual(render({ action: 'get_task' }, raw), raw)
})

test('shared ownership, same names and off-page linked recall retain independently usable references', async t => {
  const f = await fixture(t)
  const item = loadJson('cases.json').cases.find(row => row.id === 'case-005-search')
  const args = { action: 'memory_search', ...requestFor(item, f), offset: 1000 }
  const raw = await f.service.operate(args)
  const view = render(args, raw)
  assert.equal(view.sessionTasks.length, 0)
  const linked = view.memories.find(row => row.association)
  assert(linked)
  assert.deepEqual(view.memories, json(raw.memories))
  const task = (await f.service.operate({ action: 'search_history', ...filters })).results[0]
  const get = { action: 'memory_get', sessionTaskId: task.id }
  const db = f.service.database.db
  const first = (await f.service.operate(get)).messages[0]
  db.prepare(`INSERT INTO session_tasks(session_task_id,session_ref_id,title,goal,summary,state,context_version)
    SELECT 'other-owner',session_ref_id,title,goal,summary,state,context_version FROM session_tasks WHERE session_task_id=?`).run(task.id)
  db.prepare('INSERT INTO session_task_messages(session_task_id,message_id) VALUES(?,?)').run('other-owner', first.id)
  const original = json(await f.service.operate(get))
  const detail = render(get, original)
  assert.deepEqual(detail.messages[0].owners.find(row => row.id === task.id), { id: task.id })
  assert.deepEqual(detail.messages[0].owners.find(row => row.id === 'other-owner'), { id: 'other-owner', title: task.title })
  for (const msg of detail.messages) for (const owner of msg.owners) if (owner.id === task.id) owner.title = detail.title
  assert.deepEqual(detail, original)
  const changed = { ...original, title: 'different' }
  assert.deepEqual(render(get, changed), changed)
  delete changed.title
  assert.deepEqual(render(get, changed), changed)
  for (const contextLimit of [0, 3]) {
    const read = { ...get, evidenceId: first.evidenceId, contextLimit }
    const evidence = await f.service.operate(read)
    assert.deepEqual(render(read, evidence), json(evidence))
  }
})
