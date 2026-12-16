/** Check the memory pilot against production retrieval without a model or personal records. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createFixture } from './fixture.js'
import { memoryCorpus } from './association-memory.js'

async function setup(t) {
  const f = await createFixture(memoryCorpus)
  t.after(() => f.close())
  f.service.config = { ...f.service.config, memorySearchIncludeCandidates: true }
  const search = (query, args = {}) => f.service.operate({ action: 'memory_search', query, ...args })
  async function read(memory, scope = {}) {
    const { evidenceId, quote } = memory.sources[0]
    const sessionTaskId = 't-' + f.maps.evidence.get(evidenceId)
    assert(memory.sessionTasks.some(task => task.id === sessionTaskId))
    if (memory.association) {
      assert.equal(memory.association.sessionTaskId, sessionTaskId)
      assert.equal(memory.association.evidenceId, evidenceId)
    }
    const result = await f.service.operate({ action: 'memory_get', sessionTaskId, evidenceId, ...scope })
    assert.equal(result.id, evidenceId)
    assert.equal(result.content, quote)
    const task = await f.service.operate({ action: 'memory_get', sessionTaskId, ...scope })
    assert(task.messages.some(m => m.evidenceId === evidenceId && m.owners.some(owner => owner.id === sessionTaskId)))
    if (scope.projectId) {
      assert.equal(result.projectId, scope.projectId)
      assert.equal(result.sourceSystem, scope.sourceSystem)
    } else assert(result.sessionTasks.some(task => task.id === sessionTaskId))
    assert.equal(result.source.citation.system, 'dsh')
    return result.content
  }
  return { search, read, projectId: f.maps.projects.get('harbor') }
}

test('direct memory answers alone and a task link resolves a nonmatching memory', async t => {
  const { search, read } = await setup(t)
  const direct = await search('青松寄存', { includeHistory: false })
  assert.deepEqual(direct.memoryPage.returned, { direct: 1, taskLinked: 0 })
  assert.equal(direct.sessionTasks.length, 0)
  assert.equal(direct.memories[0].content, '青松寄存的钥匙由值班员保管。')
  assert.equal(direct.memories[0].sources[0].quote, direct.memories[0].content)
  const linked = await search('苇湾航标')
  assert.deepEqual(linked.memoryPage.returned, { direct: 0, taskLinked: 1 })
  assert.equal(linked.memories[0].match.origin, 'task-linked')
  assert.deepEqual(linked.memories[0].matchedTerms, [])
  assert.equal(await read(linked.memories[0]), '苇湾航标保养时需要换黄铜垫圈。')
})

test('weighted scoped results distinguish confirmed support from a conflicting candidate', async t => {
  const { search, read, projectId } = await setup(t)
  const scope = { projectId, sourceSystem: 'dsh' }
  const result = await search('铜塔 交接', { ...scope, queryWeights: [{ term: '铜塔', weight: 4 }] })
  assert.deepEqual(result.memoryPage.returned, { direct: 2, taskLinked: 1 })
  assert.deepEqual(result.sessionTasks.map(task => task.id).sort(), ['t-seal','t-seal-draft','t-seal-related'])
  const seen = new Map()
  for (const memory of result.memories) seen.set(await read(memory, scope), [memory.state, memory.match.origin])
  assert.deepEqual(seen, new Map([
    ['铜塔交接用紫砂印。', ['confirmed','direct']],
    ['铜塔交接或可改用石英印，尚未确认。', ['candidate','direct']],
    ['铜塔交接的凭单放进青色匣。', ['confirmed','task-linked']],
  ]))
})

test('independent offsets expose unknown remaining recall and an off-page attachment', async t => {
  const { search, read } = await setup(t)
  for (const [memoryOffset, offset] of [[0,0],[1,0],[2,0],[2,1],[2,2]]) {
    const { memories, memoryPage, historyPage, sessionTasks } = await search('冬港调度', { memoryOffset, offset, limit: 1 })
    assert.equal(memoryPage.hasMore, memoryOffset < 2)
    assert.equal(historyPage.hasMore, offset < 2)
    assert.equal(memoryPage.nextOffset, memoryOffset < 2 ? memoryOffset + 1 : null)
    assert.equal(historyPage.tasks.nextOffset, offset < 2 ? offset + 1 : null)
    assert.equal(memoryPage.remaining.taskLinked, ['unknown','yes','no'][memoryOffset])
    assert.equal(sessionTasks[0].id, 't-p' + (offset + 1))
    assert.equal(memories.length, 1)
    if (memoryOffset === 2) {
      assert.equal(memories[0].association.sessionTaskId, 't-p3')
      assert.equal(await read(memories[0]), '冬港调度的移交单交给蒋工。')
    } else assert.equal(memories[0].match.origin, 'direct')
  }
})
