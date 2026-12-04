import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { createFixture, defaultSource } from './fixture.js'
import { rawRelevanceCorpus, rawLane } from './raw-relevance-run.js'

async function fixture(t, coldBodies = false) {
  const data = rawRelevanceCorpus(); data.corpus.families = data.corpus.families.slice(0, 1)
  const f = await createFixture(data.corpus, { coldBodies }); t.after(() => f.close())
  return { ...f, data, args(item) { return { query: item.query, projectId: f.maps.projects.get(item.projectId), limit: 1 } } }
}

for (const coldBodies of [false,true]) test(`raw pages rank older complete expressions and local terms from ${coldBodies ? 'archived' : 'hot'} bodies`, async t => {
  const f = await fixture(t, coldBodies)
  for (const item of f.data.cases.filter(row => row.familyId === 'raw-explore-0' && ['phrase','locality','distance'].includes(row.kind))) {
    for (const lane of ['history','memory','discover']) {
      const value = lane === 'discover' ? await f.service.readQuery('discover', { ...f.args(item), objective: 'Continue notes' })
        : await f.service.operate({ ...f.args(item), action: lane === 'history' ? 'search_history' : 'memory_search' })
      const rows = rawLane(value, lane); assert.equal(rows[0].id, item.target)
      assert.equal(rows[0].relevance.rank, 1); assert.equal(rows[0].match.origin, 'unassigned-source')
      const source = await f.service.operate(rows[0].next); assert(source.content.includes(item.token))
    }
  }
})

test('raw ranking happens before pagination and preserves all exact matches once across pages', async t => {
  const f = await fixture(t), item = f.data.cases[0], args = { ...f.args(item), action: 'search_history' }
  const all = await f.service.operate({ ...args, limit: 100 }), ids = []
  for (let offset = 0; offset < all.supplementaryTotal; offset += 7) {
    const page = await f.service.operate({ ...args, offset, limit: 7 })
    assert.equal(page.supplementaryTotal, 26)
    assert.deepEqual(page.supplementaryPage.nextOffset, offset + 7 < 26 ? offset + 7 : null)
    assert.deepEqual(page.supplementary.map(row => row.relevance.rank), page.supplementary.map((_, i) => offset + i + 1))
    ids.push(...page.supplementary.map(row => row.id))
  }
  assert.deepEqual(ids, all.supplementary.map(row => row.id)); assert.equal(new Set(ids).size, 26)
  assert.equal((await f.service.operate({ ...args, offset: 1000 })).supplementary.length, 0)
  const recent = await f.service.operate({ ...args, sort: 'recent', limit: 100 })
  assert.equal(recent.supplementary.at(-1).id, item.target)
  assert(recent.supplementary.every(row => row.relevance.order === 'recent'))
})

test('raw snippet chooses the rule sentence while discovery retains its prefix and explains missing snippet terms', async t => {
  const f = await fixture(t), item = f.data.cases.find(row => row.kind === 'snippet')
  const history = await f.service.operate({ action: 'search_history', ...f.args(item) })
  const row = history.supplementary[0]
  assert(row.content.includes(item.token)); assert(row.content.length <= 240); assert(row.snippetTruncated)
  assert.deepEqual(row.missingTerms, []); assert.deepEqual(row.preview.coveredTerms, ['invoice','rounding'])
  const discovery = await f.service.readQuery('discover', { ...f.args(item), objective: 'Continue records' })
  const lead = discovery.coverage.supplementary[0]
  assert(lead.content.startsWith('invoice, rounding: initial background')); assert(!lead.content.includes(item.token))
  assert.equal(lead.next.historyMessageId, item.target)
  assert.deepEqual(lead.matchedTerms, row.matchedTerms)
})

test('raw eligibility allows one missing full term only above three terms and keeps supplemental labels', async t => {
  const f = await fixture(t), item = f.data.cases[0], args = f.args(item)
  const partial = await f.service.operate({ action: 'search_history', ...args, query: item.query + ' absentclue' })
  assert.equal(partial.supplementaryTotal, 26)
  assert.equal(partial.supplementary[0].match.extent, 'partial-terms')
  assert.deepEqual(partial.supplementary[0].missingTerms, ['absentclue'])
  assert.equal(partial.supplementary[0].match.minimumFullTerms, 2)
  const absent = await f.service.operate({ action: 'search_history', ...args, query: item.query + ' absentclue absentmore' })
  assert.equal(absent.supplementaryTotal, 0)
  const named = f.service.ledger.history.list({ ...args, rawSearch: true, query: 'missingclue', _executionNames: ['invoice rounding'] })
  assert.equal(named.supplementaryTotal, 1)
  assert.deepEqual(named.supplementary[0].missingTerms, ['missingclue'])
  assert.deepEqual(named.supplementary[0].match.supplementalNames, ['invoice rounding'])
  assert.equal(named.supplementary[0].match.extent, 'supplemental-name')
})

test('raw scope, ownership and redaction remain enforced independently of relevance', async t => {
  const f = await fixture(t), item = f.data.cases[0], args = { ...f.args(item), action: 'search_history', limit: 100 }
  const at = await f.service.operate({ ...args, to: '2026-08-02T00:00:00Z' }); assert.equal(at.supplementaryTotal, 1)
  assert.equal((await f.service.operate({ ...args, sourceSystem: 'codex' })).supplementaryTotal, 0)
  assert.equal((await f.service.operate({ ...args, projectId: f.maps.projects.get(f.data.cases[1].projectId) })).supplementaryTotal, 26)
  f.service.database.db.prepare("UPDATE evidence SET redaction_state='hidden' WHERE evidence_id=?").run(f.maps.messages.get(item.target))
  const hidden = await f.service.operate(args); assert.equal(hidden.supplementaryTotal, 25); assert(!hidden.supplementary.some(row => row.id === item.target))
  f.service.database.db.prepare("UPDATE history_messages SET ownership='assigned' WHERE message_id=?").run(item.id + '-m01')
  const reassigned = await f.service.operate(args); assert.equal(reassigned.supplementaryTotal, 24)
  assert(!reassigned.supplementary.some(row => row.id.endsWith('m01')))
})

test('raw source reads stay one per message and corrupted archives remain visible errors', async t => {
  const f = await fixture(t, true), item = f.data.cases[0], history = f.service.ledger.history, original = history.body.bind(history), calls = new Map()
  history.body = row => { calls.set(row.message_id, (calls.get(row.message_id) ?? 0) + 1); return original(row) }
  history.list({ ...f.args(item), rawSearch: true })
  assert.equal(calls.size, 26); assert([...calls.values()].every(n => n === 1))
  f.service.database.db.prepare('UPDATE source_blobs SET compressed=? WHERE content_hash=(SELECT content_hash FROM history_messages WHERE message_id=?)').run(Buffer.from('bad gzip'), item.target)
  assert.throws(() => history.list({ ...f.args(item), rawSearch: true }), /header|gzip|data|compression/iu)
})

test('raw coverage blocks route and execute and points to a real source without dispatch', async t => {
  const f = await fixture(t), item = f.data.cases[0]
  for (const action of ['route','execute']) {
    const value = await f.service.operate({ action, ...f.args(item), objective: 'Continue notes', intent: 'continue' })
    assert(value.blocked); assert.equal(value.code, 'EXECUTION_TARGET_NOT_FOUND')
    assert.equal(value.coverage.supplementary[0].id, item.target)
    assert.equal(value.coverage.supplementaryTotal, 26)
    const read = value.decision.next.find(row => row.kind === 'read-source')
    assert(read); assert.equal(read.request.historyMessageId, item.target)
  }
  assert.equal(f.service.database.db.prepare('SELECT COUNT(*) AS n FROM executions').get().n, 0)
})

test('bounded raw selection agrees with full stable sorting for every page', async () => {
  const { RawResultPage, compareRawRelevance } = await import(pathToFileURL(path.join(defaultSource, 'lib/history-raw-search.js')))
  const rows = Array.from({ length: 217 }, (_, i) => ({ order: i, rank: { full: i % 4, literal: i % 5 === 0, supplemental: i % 3,
    queryWeight: i % 8, weak: i % 7 / 7, coverage: i % 4, width: i % 4 < 2 ? Infinity : 5 + i % 17 } }))
  for (const start of [0,1,13,216,999]) for (const limit of [1,7,20]) {
    const page = new RawResultPage(start + limit)
    for (const row of rows) page.add(row)
    assert(page.heap.length <= start + limit)
    assert.deepEqual(page.page(start), [...rows].sort(compareRawRelevance).slice(start,start + limit))
  }
})

test('raw normalization keeps Unicode source text, binary ID ties and exact scope filters', async t => {
  const ids = ['😀-raw','\uE000-raw','中文-raw','a-raw','é-raw']
  const messages = ids.map(id => ({ id, text: 'Background. ' + 'Other material. '.repeat(40) + 'ＩＮＶＯＩＣＥ\nROUNDING: retain the Unicode rule.', role: 'user',
    ownership: 'unresolved', createdAt: '2026-10-01T00:00:00Z' }))
  const f = await createFixture({ synthetic: true, datasetId: 'r026-unicode-ties', families: [{ id: 'unicode', memories: [], sessionTasks: [],
    sessions: [{ id: 'unicode-session', title: 'Notes', sourceSystem: 'dsh', messages }] }] }); t.after(() => f.close())
  const expected = f.service.database.db.prepare('SELECT message_id FROM history_messages ORDER BY message_id COLLATE BINARY').all().map(row => row.message_id)
  const args = { query: 'invoice rounding', rawSearch: true, _matchPreviews: true, state: 'unresolved', sessionId: 'unicode-session', sourceSystem: 'dsh' }
  const result = f.service.ledger.history.list(args)
  assert.deepEqual(result.supplementary.map(row => row.id), expected)
  assert(result.supplementary.every(row => row.content.includes('ＩＮＶＯＩＣＥ\nROUNDING') && row.content.length <= 240))
  assert.equal(f.service.ledger.history.list({ ...args, state: 'no-task' }).supplementaryTotal, 0)
  assert.equal(f.service.ledger.history.list({ ...args, sessionId: 'different-session' }).supplementaryTotal, 0)
  assert.equal(f.service.ledger.history.list({ ...args, from: '2026-10-02T00:00:00Z' }).supplementaryTotal, 0)
})

test('supplemental labels keep partial leads separate and weights compare distinct full terms only', async t => {
  const bodies = ['Invoice rounding: alpha details.', 'Invoice rounding: optional details.', 'Invoice rounding: generic details.']
  const messages = bodies.map((text,i) => ({ id: 'named-'+i, text, role:'user', ownership:'no-task', createdAt:'2026-10-01T00:00:00Z' }))
  const f = await createFixture({ synthetic:true,datasetId:'r026-named-weights',families:[{id:'named',memories:[],sessionTasks:[],sessions:[{id:'named-session',title:'Notes',sourceSystem:'dsh',messages}]}] }); t.after(()=>f.close())
  const args = { query:'alpha optional',rawSearch:true,_executionNames:['Invoice rounding'],queryWeights:[{term:'optional',weight:5}] }
  const response=f.service.ledger.history.list(args)
  assert.equal(response.supplementaryTotal,3)
  assert.deepEqual(response.supplementary.map(row=>row.id),['named-1','named-0','named-2'])
  assert.deepEqual(response.supplementary[0].missingTerms,['alpha'])
  assert.equal(response.supplementary[0].relevance.queryWeight,5)
  const strict=f.service.ledger.history.list({...args,_executionNames:[]})
  assert.equal(strict.supplementaryTotal,0)
})

test('raw public result and excerpt match the keyless owner-local snapshot', async t => {
  const f = await fixture(t), actual = []
  for (const kind of ['phrase','snippet']) {
    const item = f.data.cases.find(row => row.kind === kind)
    for (const action of ['search_history','memory_search']) {
      const value = await f.service.operate({ action, ...f.args(item) })
      const raw = rawLane(value, action === 'search_history' ? 'history' : 'memory')[0]
      raw.next.projectId = '<fixture-project>'
      raw.contextRead.projectId = '<fixture-project>'
      actual.push({ kind, action, raw })
    }
  }
  assert.deepEqual(actual, JSON.parse(readFileSync(new URL('./expected/raw-relevance.json', import.meta.url), 'utf8')))
})
