/** Each sample times a completed production reader call, excluding setup, model and dispatch.
 * Separate processes isolate RSS by size, hit rate and operation. Report the first read,
 * then warm P50/P95 without forcing GC or dropping the OS cache. No latency gate.
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import os from 'node:os'
import { fixture } from '../execution-fixture.js'
import assert from 'node:assert/strict'

const [, script, output, size, rate, kind] = process.argv
const warmReads = 20
const query = 'invoice rounding'
const round = n => Number(n.toFixed(2))
const rss = () => round(process.memoryUsage.rss() / 1048576)
const peak = () => round(process.resourceUsage().maxRSS / 1024)

async function measure(n, perThousand, kind) {
  const cleanup = []
  try {
    const { service, calls } = await fixture({ after: fn => cleanup.push(fn) })
    const insert = service.database.db.prepare("INSERT INTO tasks(task_id,objective,task_state,created_at,updated_at) VALUES(?,?,'open',?,?)")
    let matches = 0
    service.database.transaction(() => {
      for (let i = 0; i < n; i++) {
        const stamp = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()
        const hit = i % 1000 < perThousand
        const tail = '，复核报表及批次 ' + i + ' 的结果。'.repeat(i % 31)
        const objective = hit ? i === 0 ? query : (matches % 3 ? 'invoice checklist ' + i + ' rounding' : query) + tail
          : '清理图片缓存' + tail
        if (hit) matches++
        insert.run('task-' + i, objective, stamp, stamp)
      }
    })
    const args = { query, includeHistory: false, objective: '继续处理 invoice rounding 并检查结果' }
    const beforeMiB = rss(), setupPeakMiB = peak()
    const samples = []
    let firstId
    for (let i = 0; i <= warmReads; i++) {
      const start = performance.now()
      const result = await service.readQuery(kind, args)
      samples.push(round(performance.now() - start))
      const rows = result.tasks ?? result.candidates
      assert.equal(rows.length, kind === 'search' ? Math.min(20, matches) : 50)
      const top = rows[0]?.id ?? rows[0]?.candidateId ?? null
      if (!i) firstId = top
      assert.equal(top, firstId)
      if (kind === 'discover') assert.equal(result.coverage.lanes.ledger.nextOffset, 50)
    }
    assert.deepEqual(calls, [])
    const endMiB = rss(), peakMiB = peak()
    const [firstMs, ...warmMs] = samples
    const sorted = warmMs.toSorted((a, b) => a - b)
    const percentile = p => sorted[Math.ceil(sorted.length * p) - 1]
    return { kind, n, matches, firstId, firstMs, p50: percentile(.5), p95: percentile(.95),
      beforeMiB, setupPeakMiB, peakMiB, endMiB, warmMs }
  } finally {
    for (const dispose of cleanup) await dispose()
  }
}

if (output === '--case') {
  console.log(JSON.stringify(await measure(Number(size), Number(rate), kind)))
} else {
  if (!output) throw new Error('Expected a new output JSON path')
  const cases = []
  for (const n of [1000, 10000, 50000]) for (const perThousand of [1, 800, 0]) for (const operation of ['search', 'discover']) {
    const line = execFileSync(process.execPath, [script, '--case', n, perThousand, operation], { encoding: 'utf8' })
    const row = JSON.parse(line)
    cases.push(row)
    console.log(operation, n, row.matches, row.p50, row.p95, row.peakMiB)
  }
  const result = { node: process.version, platform: process.platform, arch: process.arch, cpu: os.cpus()[0].model, warmReads, cases }
  writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
}
