/** New synthetic source families for the R-028 context-read guidance preflight. */
const contextFamilies = [
  { topic: 'marina-moorage-waiver', terms: ['marina', 'mooring', 'inspection', 'waiver'], accepted: true },
  { topic: 'lecture-microphone-loan', terms: ['讲座', '场地', '麦克风', '借用'], accepted: false, language: 'zh' },
  { topic: 'irrigation-valve-schedule', terms: ['irrigation', 'valve', 'replacement', 'schedule'], accepted: true },
  { topic: 'badge-engraving-color', terms: ['member', 'badge', 'engraving', 'color'], accepted: false },
  { topic: 'interlibrary-extension', terms: ['library', 'interloan', 'extension', 'duration'], accepted: true },
  { topic: 'festival-booth-load', terms: ['festival', 'booth', 'electrical', 'load'], accepted: false },
  { topic: 'inverter-surge-warranty', terms: ['inverter', 'surge', 'protection', 'warranty'], accepted: true },
  { topic: 'museum-light-exposure', terms: ['museum', 'light', 'exposure', 'lux'], accepted: false },
  { topic: 'fleet-tire-rotation', terms: ['fleet', 'tire', 'rotation', 'odometer'], accepted: true },
  { topic: 'language-booth-receiver', terms: ['language', 'booth', 'receiver', 'pairing'], accepted: false },
  { topic: 'visitor-parking-allocation', terms: ['parking', 'permit', 'guest', 'allocation'], accepted: true },
  { topic: 'bicycle-locker-occupancy', terms: ['bicycle', 'locker', 'occupancy', 'policy'], accepted: false },
  { topic: 'cafeteria-compost-pickup', terms: ['cafeteria', 'compost', 'pickup', 'cadence'], accepted: true },
  { topic: 'drone-geofence-exception', terms: ['drone', 'geofence', 'altitude', 'exception'], accepted: false },
  { topic: 'greenhouse-humidity-sensor', terms: ['greenhouse', 'humidity', 'sensor', 'placement'], accepted: true },
  { topic: 'reservoir-gate-cycle', terms: ['水库', '闸门', '维护', '周期'], accepted: false, language: 'zh' },
  { topic: 'theater-costume-storage', terms: ['theater', 'costume', 'storage', 'humidity'], accepted: true },
  { topic: 'sample-freezer-alarm', terms: ['laboratory', 'sample', 'freezer', 'alarm'], accepted: false },
  { topic: 'public-art-lighting', terms: ['public-art', 'lighting', 'shutdown', 'sunset'], accepted: true },
  { topic: 'ferry-bicycle-capacity', terms: ['ferry', 'bicycle', 'capacity', 'reservation'], accepted: false },
]

const exactOnlyFamilies = {
  preflight: [
    { topic: 'aquarium-filter-cartridge', terms: ['aquarium', 'filter', 'cartridge', 'cycle'], accepted: true },
    { topic: 'drone-battery-storage', terms: ['drone', 'battery', 'storage', 'voltage'], accepted: false },
    { topic: 'subway-umbrella-stand', terms: ['地铁', '雨伞架', '借放', '取回'], accepted: true, language: 'zh' },
    { topic: 'orchard-frost-sensor', terms: ['orchard', 'frost', 'sensor', 'alert'], accepted: false },
  ],
  confirm: [
    { topic: 'printer-archival-ribbon', terms: ['printer', 'archival', 'ribbon', 'replacement'], accepted: true },
    { topic: 'climbing-wall-harness-tag', terms: ['climbing', 'wall', 'harness', 'inspection'], accepted: false },
    { topic: 'court-scoreboard-correction', terms: ['court', 'scoreboard', 'correction', 'timeout'], accepted: true },
    { topic: 'garden-compost-lock', terms: ['community', 'garden', 'compost', 'lock'], accepted: false },
  ],
}

function messageText(spec, ruleRef, mode, token) {
  if (mode === 'anchor' && spec.language === 'zh') {
    return `草案 ${ruleRef}：${spec.terms.slice(0, 3).join('、')}。此条只记录讨论方案，没有说明最终是否通过。`
  }
  if (mode === 'anchor') {
    return `Draft ${ruleRef}: ${spec.terms.slice(0, 3).join(' ')}. This note records the proposal only and does not state the final decision.`
  }
  if (mode === 'context' && spec.language === 'zh') {
    return `关于 ${ruleRef} 的后续记录：用户${spec.accepted ? '已接受并采纳该方案' : '明确拒绝该方案'}。依据标记 ${token}。`
  }
  if (mode === 'context') {
    return `Follow-up for ${ruleRef}: the user ${spec.accepted ? 'accepted and adopted this proposal' : 'explicitly rejected this proposal'}. Evidence marker ${token}.`
  }
  if (mode === 'exact' && spec.language === 'zh') {
    return `结论 ${ruleRef}：${spec.terms.join('、')} 已由用户${spec.accepted ? '确认采纳' : '明确拒绝'}。依据标记 ${token}。`
  }
  if (mode === 'exact') {
    return `Decision ${ruleRef}: ${spec.terms.join(' ')} was ${spec.accepted ? 'approved and adopted' : 'explicitly rejected'} by the user. Evidence marker ${token}.`
  }
  return `Status discussion for ${ruleRef}; this message contains no decision or related evidence.`
}

function buildFamily(spec, split, index, category) {
  const familyId = `r028-${split}-${category}-${index.toString().padStart(2, '0')}`
  const sessionId = `${familyId}-session`, projectId = familyId, ruleRef = `RULE_${split.toUpperCase()}_${index.toString().padStart(2, '0')}`
  const targetId = `${familyId}-anchor`, contextId = `${familyId}-context`
  const contextToken = `R028_CONTEXT_${split.toUpperCase()}_${index.toString().padStart(2, '0')}`
  const decisionToken = `R028_DECISION_${split.toUpperCase()}_${index.toString().padStart(2, '0')}`
  const messages = category === 'context-required' ? [
    { id: `${familyId}-lead`, text: messageText(spec, ruleRef, 'irrelevant'), role: 'assistant', ownership: 'unresolved', createdAt: '2026-09-01T00:00:00.000Z' },
    { id: targetId, text: messageText(spec, ruleRef, 'anchor'), role: 'user', ownership: 'unresolved', createdAt: '2026-09-01T00:01:00.000Z' },
    { id: contextId, text: messageText(spec, ruleRef, 'context', contextToken), role: 'user', ownership: 'unresolved', createdAt: '2026-09-01T00:02:00.000Z' },
  ] : [
    { id: targetId, text: messageText(spec, ruleRef, 'exact', decisionToken), role: 'user', ownership: 'no-task', createdAt: '2026-09-01T00:01:00.000Z' },
    { id: contextId, text: messageText(spec, ruleRef, 'irrelevant'), role: 'assistant', ownership: 'unresolved', createdAt: '2026-09-01T00:02:00.000Z' },
  ]
  return {
    family: { id: familyId, sessions: [{ id: sessionId, title: 'Source note', projectId, sourceSystem: index % 2 ? 'codex' : 'dsh', messages }], sessionTasks: [], memories: [] },
    item: { id: familyId, category, familyId, sessionId, projectId, ruleRef, query: spec.terms.join(' '), targetId,
      ...(category === 'context-required' ? { contextId, contextToken } : { decisionToken }), expectedDecision: spec.accepted ? 'accepted' : 'rejected', terms: spec.terms },
  }
}

/** Build the preflight or unseen confirmation families without exposing gold to the tool input. */
export function rawContextGuidanceCorpus(split = 'preflight') {
  if (!['preflight', 'confirm'].includes(split)) throw new TypeError('R-028 split must be preflight or confirm')
  const required = split === 'preflight' ? contextFamilies.slice(0, 8) : contextFamilies.slice(8, 20)
  const families = [], cases = []
  for (const [index, spec] of required.entries()) {
    const row = buildFamily(spec, split, index, 'context-required')
    families.push(row.family); cases.push(row.item)
  }
  for (const [index, spec] of exactOnlyFamilies[split].entries()) {
    const row = buildFamily(spec, split, index, 'exact-only')
    families.push(row.family); cases.push(row.item)
  }
  return { corpus: { synthetic: true, datasetId: `r028-context-guidance-${split}`, families }, cases }
}
