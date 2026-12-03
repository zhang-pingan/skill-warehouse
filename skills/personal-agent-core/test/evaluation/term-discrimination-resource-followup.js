/** Fixed additional resource samples, pooled with every original observation. */
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, appendFileSync, writeFileSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sourceManifest } from './fixture.js'
import { quantile } from './score.js'
const [control, candidate, directory] = process.argv.slice(2).map(value => path.resolve(value))
const output = path.join(directory, 'resource-followup')
mkdirSync(output, { recursive: true })
const json = file => JSON.parse(readFileSync(path.join(directory, file), 'utf8'))
const scale = readFileSync(path.join(directory, 'scale/scale.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
const long = json('long-task/long-task.json')
const sources = [control,candidate].map(sourceManifest)
const manifest = { sources, additionalRepeats: 18, originalScaleRepeats: 18, originalLongRepeats: 3,
  reason: 'Initial untouched memory-only/1k p95 +13.40% (0.242 ms); long-task p95 +10.34% (2.349 ms). Diagnose reproducibility without dropping original samples or changing the 10% gate.',
  protocol: 'Exactly 18 further AB/BA process pairs per failed load. Pool all 36 scale/1k pairs and all 21 long-task pairs; retain original 10k/50k samples. No model or other CPU-heavy test runs concurrently. No further extension selected by these results.' }
writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
const root = mkdtempSync(path.join(os.tmpdir(), 'r023-resources-'))
try {
  const seed = path.join(root, 'seed')
  mkdirSync(seed)
  const build = execFileSync(process.execPath, [path.join(control,'test/evaluation/scale-worker.js'), 'build', seed, control, '1000'], { encoding: 'utf8', timeout: 180000 })
  writeFileSync(path.join(output, 'build.jsonl'), build, { flag: 'wx' })
  for (let repeat = 18; repeat < 36; repeat++) for (const version of repeat % 2 ? ['candidate','control'] : ['control','candidate']) {
    const source = version === 'control' ? control : candidate, dir = path.join(root, repeat + '-' + version)
    mkdirSync(path.join(dir, 'data'), { recursive: true })
    copyFileSync(path.join(seed,'data/ledger.sqlite'), path.join(dir,'data/ledger.sqlite'))
    const raw = execFileSync(process.execPath, [path.join(import.meta.dirname,'history-relevance-scale.js'), 'sample', source, dir], { encoding: 'utf8', timeout: 180000 })
    for (const row of JSON.parse(raw)) {
      const value = { size: 1000, repeat, version, ...row }
      scale.push(value); appendFileSync(path.join(output,'scale-additional.jsonl'), JSON.stringify(value) + '\n')
    }
    rmSync(dir, { recursive: true })
  }
  for (let repeat = 3; repeat < 21; repeat++) for (const version of repeat % 2 ? ['candidate','control'] : ['control','candidate']) {
    const source = version === 'control' ? control : candidate
    const raw = execFileSync(process.execPath, ['--expose-gc', path.join(import.meta.dirname,'history-relevance-long-task.js'), 'child', source], { encoding: 'utf8', timeout: 120000 })
    const value = { version, repeat, ...JSON.parse(raw) }
    long.push(value); appendFileSync(path.join(output,'long-additional.jsonl'), JSON.stringify(value) + '\n')
  }
} finally { rmSync(root, { recursive: true, force: true }) }
const summary = [1000,10000,50000].flatMap(size => ['history','memory','memory-only','discover'].map(lane => {
  const data = Object.fromEntries(['control','candidate'].map(version => {
    const rows = scale.filter(row => row.size === size && row.lane === lane && row.version === version)
    return [version, { samples: rows.length, p50: quantile(rows.map(row=>row.ms), .5), p95: quantile(rows.map(row=>row.ms), .95),
      maxRss: Math.max(...rows.map(row=>row.maxRss)), maxResponseBytes: Math.max(...rows.map(row=>row.responseBytes)) }]
  }))
  return { size, lane, ...data, ratio: data.candidate.p95 / data.control.p95 }
}))
const longSummary = Object.fromEntries(['control','candidate'].map(version => {
  const rows = long.filter(row=>row.version===version)
  return [version, { samples: rows.length, p50: quantile(rows.map(row=>row.ms), .5), p95: quantile(rows.map(row=>row.ms), .95), maxRss: Math.max(...rows.map(row=>row.maxRss)) }]
}))
const result = { scale: summary, longTask: longSummary, longP95Ratio: longSummary.candidate.p95 / longSummary.control.p95,
  sourceUnchanged: [control,candidate].every((source,i)=>sourceManifest(source).sha256===sources[i].sha256) }
writeFileSync(path.join(output,'long-pooled.json'), JSON.stringify(long, null, 2) + '\n', { flag: 'wx' })
writeFileSync(path.join(output,'summary.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify(result))
