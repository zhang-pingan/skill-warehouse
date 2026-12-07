/** Rescore saved R-029 output using source-backed answer aliases and citation identity. */
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createFixture } from './fixture.js'
import { familyInterval, quantile } from './score.js'
import { rawDateRangePriorityCorpus } from './raw-date-range-priority.js'

const output = path.resolve(process.argv[2] ?? '')
if (!process.argv[2]) throw new Error('Usage: node test/evaluation/score-raw-date-range-priority.js /absolute/preflight-output')
const raw = (await readFile(path.join(output, 'runs.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
const data = rawDateRangePriorityCorpus('preflight'), cases = new Map(data.cases.map(item => [item.id, item]))
const normalize = value => String(value).normalize('NFKC').toLocaleLowerCase().replace(/[‐‑‒–—-]/gu, ' ').replace(/[^\p{L}\p{N}%]+/gu, ' ').trim()
assert.equal(raw.length, 36, 'All pre-registered R-029 model observations must be present')
const validityEvidence = new Map()
for (const item of data.cases.filter(item => item.category === 'rule-valid-during-range')) {
  const family = data.corpus.families.find(row => row.id === item.familyId)
  const fixture = await createFixture({ synthetic: true, datasetId: family.id, families: [family] })
  try {
    validityEvidence.set(item.id, {
      oldRule: fixture.maps.messages.get(`${item.familyId}-existing-rule`),
      inRangeNoChange: fixture.maps.messages.get(`${item.familyId}-unchanged`),
    })
  } finally { await fixture.close() }
}
const rows = raw.map(row => {
  const item = cases.get(row.id)
  assert(item, `${row.id}: unknown preflight family`)
  assert.equal(typeof row.expectedEvidenceId, 'string', `${row.id}: frozen gold evidence ID is missing`)
  const answer = normalize(row.answerText)
  const answerMatched = item.answerAliases.some(alias => answer.includes(normalize(alias)))
  const evidenceCited = row.citedEvidenceIds.includes(row.expectedEvidenceId)
  const validityIds = validityEvidence.get(row.id)
  const oldRuleCited = validityIds ? row.citedEvidenceIds.includes(validityIds.oldRule) : null
  const inRangeNoChangeCited = validityIds ? row.citedEvidenceIds.includes(validityIds.inRangeNoChange) : null
  const supportedPass = Number(!row.error && answerMatched && evidenceCited && row.targetAvailableAfterPaging
    && (item.category !== 'rule-valid-during-range' || oldRuleCited && inRangeNoChangeCited))
  const targetAvailable = Number(row.targetAvailableAfterPaging)
  const outOfRangeOnly = Number(item.category === 'decision-in-range' && row.oldSourceCitedWithoutTarget)
  const eventFailureDespiteAvailable = Number(item.category === 'decision-in-range' && targetAvailable
    && (!evidenceCited || outOfRangeOnly))
  return { ...row, expectedAnswerAliases: item.answerAliases, answerMatched: Number(answerMatched), evidenceCited: Number(evidenceCited),
    ...(validityIds ? { oldRuleCited: Number(oldRuleCited), inRangeNoChangeCited: Number(inRangeNoChangeCited) } : {}),
    supportedPass, eventFailureDespiteAvailable, outOfRangeOnly }
})
const events = rows.filter(row => row.category === 'decision-in-range')
const validity = rows.filter(row => row.category === 'rule-valid-during-range')
const eventFailures = events.filter(row => row.eventFailureDespiteAvailable)
const validityPasses = validity.reduce((sum, row) => sum + row.supportedPass, 0)
const validityEvidencePasses = validity.filter(row => row.oldRuleCited && row.inRangeNoChangeCited).length
const firstPageOmissions = events.filter(row => !row.targetFirstPage).length
const rewriteAttempts = rows.filter(row => row.error?.code === 'CHANGED_SEARCH_SCOPE').length
const summary = {
  id: 'R-029 preflight control, frozen evidence gate',
  scoringReview: 'The first runner used literal answer-substring scoring, which undercounted number and hyphenation paraphrases. A separate post-run semantic answer-alias diagnostic is retained but is not used to trigger a candidate. The frozen gate uses exact expected evidence IDs, whether the target was available after unchanged pagination, and any out-of-range-only citation. Validity controls require citations to both the earlier rule and in-range no-change source.',
  planned: 36, completed: rows.length,
  eventInRange: { runs: events.length, firstPageOmissions, targetAvailableAfterPaging: events.reduce((sum, row) => sum + row.targetAvailableAfterPaging, 0),
    answerAliasDiagnosticPasses: events.reduce((sum, row) => sum + row.supportedPass, 0), exactGoldCitations: events.reduce((sum, row) => sum + row.evidenceCited, 0),
    failuresDespiteTargetAvailable: eventFailures.length, eventSourceFailures: events.filter(row => !row.evidenceCited && row.targetAvailableAfterPaging).length,
    familyInterval: familyInterval(events, 'evidenceCited'), oldSourceOnlyAnswers: events.reduce((sum, row) => sum + row.outOfRangeOnly, 0) },
  historicalValidity: { runs: validity.length, answerAliasDiagnosticPasses: validityPasses,
    oldRuleCitations: validity.reduce((sum, row) => sum + row.oldRuleCited, 0),
    inRangeNoChangeCitations: validity.reduce((sum, row) => sum + row.inRangeNoChangeCited, 0),
    bothRequiredSourcesCited: validityEvidencePasses, familyInterval: familyInterval(validity, 'supportedPass') },
  protocolDiagnostics: { unchangedFilterPagination: rows.length - rewriteAttempts, queryRewriteAttempts: rewriteAttempts },
  resource: { p95Ms: quantile(rows.map(row => row.elapsedMs), 0.95), totalTokens: rows.reduce((sum, row) => sum + row.totalTokens, 0) },
  gate: { allEventTargetsInitiallyOmitted: firstPageOmissions === events.length,
    atLeastThreeFailuresDespiteGoldAvailable: eventFailures.length >= 3,
    historicalValidityAtLeastTenOfTwelve: validityEvidencePasses >= 10,
    passed: firstPageOmissions === events.length && eventFailures.length >= 3 && validityEvidencePasses >= 10 },
  productionCandidateWritten: false, routeExecuteDispatch: false,
}
await writeFile(path.join(output, 'runs-frozen-gate-v2.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n', { flag: 'wx', mode: 0o600 })
await writeFile(path.join(output, 'summary-frozen-gate-v2.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
console.log(JSON.stringify(summary))
