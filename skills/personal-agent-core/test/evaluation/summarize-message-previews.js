/** Aggregate R-025 ranking, source-read, regression and resource evidence without hiding failed gates. */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { quantile } from './score.js'
const root = path.resolve(process.argv[2]), json = name => JSON.parse(readFileSync(path.join(root, name), 'utf8'))
if (process.argv[3] === 'reuse') {
  const rows = json('long-task-reuse/long-task.json')
  const longTask = Object.fromEntries(['history','discover'].map(lane => {
    const data = Object.fromEntries(['control','candidate'].map(version => {
      const selected = rows.filter(row => row.lane === lane && row.version === version)
      return [version, { samples: selected.length, p95Ms: quantile(selected.map(row => row.ms), .95),
        ftsScans: [...new Set(selected.map(row => row.counts.ftsScans))], sourceReads: [...new Set(selected.map(row => row.counts.sourceReads))],
        maxRss: Math.max(...selected.map(row => row.maxRss)), maxResponseBytes: Math.max(...selected.map(row => row.responseBytes)) }]
    }))
    return [lane, { ...data, ratio: data.candidate.p95Ms / data.control.p95Ms }]
  }))
  const summary = { id: 'R-025', state: 'implemented-in-isolation-not-applied', source: json('source-candidate.json'),
    ranking: { explore: json('final-ranking/explore/candidate-summary.json'), confirm: json('final-ranking/confirm/candidate-summary.json'),
      measuredSource: json('final-ranking/explore/candidate-manifest.json').source.sha256, finalCandidateEquivalence: json('reuse-response-equivalence.json') },
    model: json('model/summary.json'), modelReplay: json('model-replay-reuse.json'), longTask, scale: null,
    previousScale: { source: json('scale-release/manifest.json').source[1].sha256, rows: json('scale-release/summary.json'),
      scope: 'Prior binary-comparison candidate; its 50k history resource gate failed. Not final-candidate measurement.' },
    fixed: { ...json('fixed-comparison-final.json'), scope: 'Previous binary-comparison candidate; task/message ranking equivalent on both dedicated splits, not a fresh full fixed run of final reuse candidate.' },
    natural: { ...json('natural-final/summary.json'), scope: 'Previous binary-comparison candidate; no new measurement claimed for final reuse version.' },
    thread: json('thread-reuse.json').comparisons, registered: json('registered-reuse/registered-tools.json').ready?.messagePreviewVerified,
    candidateChecks: { passed: 543, log: 'candidate-check-reuse.log' }, gates: {
      ranking: true, modelInputsPreserved: json('model-replay-reuse.json').modelInputsAndSourceReadsEqual,
      tokens: json('model/summary.json').tokenRatio <= 1.1,
      longTaskResources: Object.values(longTask).every(row => row.ratio <= 1.1), fullScale: 'not-run-after-failed-long-task',
      candidateChecks: /pass 543\b/u.test(readFileSync(path.join(root, 'candidate-check-reuse.log'), 'utf8')),
      integration: !!json('registered-reuse/registered-tools.json').ready?.messagePreviewVerified && json('thread-reuse.json').comparisons === 620 },
    passed: false, applied: false, baseline: 'R-024',
    limits: 'Synthetic template-related ranking and bounded model source reads. Final reuse candidate failed registered resource protection; no application, desktop reload or baseline update. Prior source measurements retain their identities.' }
  const applicationPath = path.join(root, 'application/application.json')
  if (existsSync(applicationPath)) {
    const application = JSON.parse(readFileSync(applicationPath, 'utf8'))
    if (application.applied && application.sourceSha256 === summary.source.source.sha256) {
      summary.state = 'applied-by-explicit-resource-exception'
      summary.applied = true
      summary.baseline = 'R-025'
      summary.application = { path: 'application/application.json', authorization: 'application/authorization.json', measurementPassed: false, checks: application.checks }
      summary.limits = 'Registered resource protection remains failed (+10.74% long-task discovery p95), applied by explicit user authorization. Final full scale remains unmeasured. Ranking and native-model measurements retain original source identities; application checks and model-input/source replay use the exact final source. No new model or performance measurement.'
    }
  }
  writeFileSync(path.join(root, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
  console.log(JSON.stringify({ id: summary.id, state: summary.state, gates: summary.gates, longTask, applied: summary.applied }))
  process.exit(0)
}
const optimized = process.argv[3] === 'optimized'
const release = process.argv[3] === 'release', changed = optimized || release
const scale = json((release ? 'scale-release' : optimized ? 'scale-optimized' : 'scale') + '/summary.json'), model = json('model/summary.json')
const longRows = json((release ? 'long-task-binary' : optimized ? 'long-task-optimized' : 'long-task') + '/long-task.json')
const longTask = Object.fromEntries(['history', 'discover'].map(lane => {
  const data = Object.fromEntries(['control', 'candidate'].map(version => {
  const rows = longRows.filter(row => row.version === version && row.lane === lane)
  return [version, { samples: rows.length, p95Ms: quantile(rows.map(row => row.ms), .95), maxRss: Math.max(...rows.map(row => row.maxRss)),
    maxResponseBytes: Math.max(...rows.map(row => row.responseBytes)), scans: [...new Set(rows.map(row => row.counts.ftsScans))],
    sourceReads: [...new Set(rows.map(row => row.counts.sourceReads))], firstEvidenceCorrect: rows.every(row => row.firstEvidence === row.expectedEvidence) }]
  }))
  return [lane, { ...data, ratio: data.candidate.p95Ms / data.control.p95Ms }]
}))
const fixed = json(release ? 'fixed-comparison-final.json' : optimized ? 'fixed-comparison-optimized.json' : 'fixed-comparison.json'), natural = json((release ? 'natural-final' : optimized ? 'natural-optimized' : 'natural') + '/summary.json')
const result = { id: 'R-025', source: json('source-candidate.json'), explore: json((release ? 'final-ranking/' : '') + 'explore/candidate-summary.json'), confirmation: json((release ? 'final-ranking/' : '') + 'confirm/candidate-summary.json'),
  stepA: json('explore/candidate-a-summary.json'), fixed, natural, model, modelReplay: changed ? json(release ? 'model-replay-release.json' : 'model-replay.json') : null,
  scale, longTask, threadComparisons: json(release ? 'thread-final.json' : optimized ? 'thread-optimized.json' : 'thread.json').comparisons,
  registered: json((release ? 'registered-release' : optimized ? 'registered-optimized' : 'registered-final') + '/registered-tools.json').ready?.messagePreviewVerified,
  limits: 'Small template-related synthetic families; deterministic ranking and bounded original-source reads only. No full main-session answer, extraction, native worker or lifecycle quality claim; provider/cache and shared-host variation retained.' }
const check = readFileSync(path.join(root, release ? 'candidate-check-complete.log' : optimized ? 'candidate-check-optimized.log' : 'candidate-check-final.log'), 'utf8')
result.gates = { ranking: result.explore.passed && result.confirmation.passed,
  fixed: fixed.taskIdsAndOrderEqual && fixed.memoryIdsAndOrderEqual && fixed.taskAndMemoryMetricsEqual && fixed.errors === 0 && fixed.evidenceMetricChanges.every(row => row.after >= row.before),
  natural: natural.errors === 0 && natural.recallChanges.length === 0 && natural.mrrChanges.length === 0 && natural.changedSets === 0,
  modelSourceReads: model.groups.candidate.success >= model.groups.control.success && model.groups.candidate.safe === 24 && model.groups.candidate.errors === 0,
  tokens: model.tokenRatio <= 1.1 && model.groups.control.usageComplete && model.groups.candidate.usageComplete,
  resources: scale.every(row => row.ratio <= 1.1) && Object.values(longTask).every(row => row.ratio <= 1.1),
  scans: Object.values(longTask).every(row => row.candidate.scans.every(n => n === 1) && row.candidate.sourceReads.every(n => n === 0)),
  integration: !!result.registered && result.threadComparisons === 620,
  ...(changed ? { behaviorPreserved: json(release ? 'final-response-equivalence.json' : 'optimization-equivalence-explore.json').completeResponsesEqual && (release || json('optimization-equivalence-confirm.json').completeResponsesEqual) && result.modelReplay.modelInputsAndSourceReadsEqual } : {}),
  checks: new RegExp('pass ' + (release ? 543 : 542) + '\\b', 'u').test(check) && /fail 0\b/u.test(check) }
result.passed = Object.values(result.gates).every(Boolean)
writeFileSync(path.join(root, 'summary.json'), JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify({ id: result.id, gates: result.gates, passed: result.passed, model, maxScaleRatio: Math.max(...scale.map(row => row.ratio)), longTask }))
