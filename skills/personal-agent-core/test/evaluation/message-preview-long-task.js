/** Fresh-process long-task ranking costs for both search previews and discovery selection. */
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, sourceManifest } from './fixture.js'
const [mode, source, output] = process.argv.slice(2)
if (mode === 'child') {
  const messages = Array.from({ length: 2000 }, (_, i) => ({ id: 'long-m' + String(i).padStart(4, '0'),
    text: i === 1999 ? 'alpha bravo is the final rule.' : `alpha ${'context '.repeat(i % 10 === 0 ? 250 : 20)}${i % 2 ? 'bravo' : 'entry'}`,
    role: 'user', createdAt: '2026-10-01T00:00:00Z' }))
  const corpus = { synthetic: true, datasetId: 'r025-long-task-v1', families: [{ id: 'long', memories: [],
    sessions: [{ id: 'long-session', title: 'Records', sourceSystem: 'dsh', messages }],
    sessionTasks: [{ id: 'long-task', sessionId: 'long-session', title: 'Records', objective: 'Maintain records', summary: '', status: 'open', sourceMessageIds: messages.map(row => row.id) }] }] }
  const f = await createFixture(corpus, { source, coldBodies: true }), rows = []
  try {
    const history = f.service.ledger.history, database = history.db
    for (const lane of ['history', 'discover']) {
      const counts = { ftsScans: 0, ftsRows: 0, sourceReads: 0, statements: 0 }
      history.db = { prepare(sql) {
        counts.statements++
        const statement = database.prepare(sql)
        if (sql === 'SELECT rowid,evidence_id,text FROM evidence_fts') return { *iterate() { counts.ftsScans++; for (const row of statement.iterate()) { counts.ftsRows++; yield row } } }
        if (sql.startsWith('SELECT source_text(')) return { get(...args) { counts.sourceReads++; return statement.get(...args) } }
        return statement
      } }
      global.gc?.()
      const before = process.memoryUsage(), started = performance.now()
      const response = history.list({ query: 'alpha bravo', queryWeights: [{ term: 'alpha', weight: 3 }], rawSearch: true,
        ...(lane === 'history' ? { _matchPreviews: true } : { _includeMatchedIds: true }) })
      const ms = performance.now() - started
      global.gc?.()
      rows.push({ lane, source: sourceManifest(source).sha256, messages: messages.length, ms, counts, before, after: process.memoryUsage(),
        maxRss: process.resourceUsage().maxRSS, responseBytes: Buffer.byteLength(JSON.stringify(response)), total: response.total,
        firstEvidence: response.records[0].matches[0].evidenceId, expectedEvidence: f.maps.messages.get('long-m1999') })
    }
    console.log(JSON.stringify(rows))
  } finally { await f.close() }
} else {
  const control = mode, candidate = source, directory = output
  mkdirSync(directory, { recursive: true })
  const rows = []
  writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({ sources: [control, candidate].map(sourceManifest), pairs: 24,
    messages: 2000, lanes: ['history', 'discover'], order: 'AB/BA; history then discovery within each fresh child',
    timing: 'Synchronous production list; fixture setup, serialization and explicit GC excluded. Original FTS rows retained, compressed bodies. Same full response on both sides.' }, null, 2) + '\n', { flag: 'wx' })
  for (let repeat = 0; repeat < 24; repeat++) for (const [version, root] of repeat % 2 ? [['candidate', candidate], ['control', control]] : [['control', control], ['candidate', candidate]]) {
    const child = spawnSync(process.execPath, ['--expose-gc', import.meta.filename, 'child', root], { encoding: 'utf8', timeout: 120000 })
    if (child.status !== 0) throw new Error(child.stderr || 'Long task child failed')
    for (const row of JSON.parse(child.stdout)) {
      const value = { version, repeat, ...row }; rows.push(value)
      appendFileSync(path.join(directory, 'long-task.jsonl'), JSON.stringify(value) + '\n')
    }
  }
  writeFileSync(path.join(directory, 'long-task.json'), JSON.stringify(rows, null, 2) + '\n', { flag: 'wx' })
  console.log(JSON.stringify({ rows: rows.length }))
}
