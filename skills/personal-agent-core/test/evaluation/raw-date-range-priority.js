/** Fresh date-range fixtures separating decisions made in a period from rules valid during it. */
const eventTopics = [
  { topic: 'invoice refunds', query: 'invoice refund cutoff', result: 'fourteen days', answerAliases: ['fourteen days', '14 days', 'fourteen-day', '14-day'], target: 'Invoice terms were reviewed this week. Refund approval lasts fourteen days; the cutoff begins after payment.' },
  { topic: 'parking permits', query: 'parking permit renewal', result: 'renewal opens on Monday', answerAliases: ['opens on monday', 'opening monday', 'monday'], target: 'Parking status was reviewed this week. Permit renewal opens on Monday and closes after five days.' },
  { topic: 'library loans', query: 'library loan extension', result: 'one seven-day extension', answerAliases: ['seven days', 'seven-day extension', 'once for seven days'], target: 'Library circulation was discussed. Loan extension is allowed once for seven days.' },
  { topic: 'archive retention', query: 'archive retention window', result: 'ninety days', answerAliases: ['ninety days', '90 days', '90-day'], target: 'Archive storage was reviewed. Retention is ninety days, measured from receipt.' },
  { topic: 'ferry reservations', query: 'ferry bicycle reservation', result: 'one bicycle per booking', answerAliases: ['one per booking', 'one bicycle per booking', '1 per booking'], target: 'Ferry capacity was discussed. Bicycle reservation is limited to one per booking.' },
  { topic: 'lab freezers', query: 'laboratory freezer alarm', result: 'alert after eight minutes', answerAliases: ['eight minutes', '8 minutes', 'eight-minute', '8-minute'], target: 'Laboratory equipment was reviewed. Freezer alarm activates after eight minutes above the threshold.' },
  { topic: 'solar inverters', query: 'solar inverter warranty', result: 'five years', answerAliases: ['five years', '5 years', 'five-year', '5-year'], target: 'The solar installation was discussed. Inverter warranty lasts five years from commissioning.' },
  { topic: 'sports fields', query: 'field booking cancellation', result: 'cancel at least twelve hours ahead', answerAliases: ['twelve hours', '12 hours', 'twelve-hour', '12-hour'], target: 'Field scheduling was reviewed. Booking cancellation must arrive at least twelve hours before the slot.' },
  { topic: 'delivery claims', query: 'parcel damage claim', result: 'report within three days', answerAliases: ['three days', '3 days', 'three-day', '3-day'], target: 'The delivery process was discussed. Parcel damage must be reported within three days.' },
  { topic: 'equipment loans', query: 'camera equipment return', result: 'return by 6 p.m. Friday', answerAliases: ['6 p.m. friday', '6 pm friday', 'friday'], target: 'Equipment checkout was reviewed. Camera return is due by 6 p.m. Friday.' },
  { topic: 'event venues', query: 'venue deposit refund', result: 'refund the deposit within ten business days', answerAliases: ['ten business days', '10 business days', '10 business-day'], target: 'Venue settlement was discussed. Deposit refund is issued within ten business days.' },
  { topic: 'network maintenance', query: 'router maintenance window', result: 'maintenance begins at 2 a.m.', answerAliases: ['2 a.m.', '2 am'], target: 'Network operations were reviewed. Router maintenance begins at 2 a.m. local time.' },
  { topic: 'vehicle charging', query: 'vehicle charging limit', result: 'cap charging at eighty percent', answerAliases: ['eighty percent', '80 percent', '80%'], target: 'Fleet use was discussed. Vehicle charging is capped at eighty percent for routine storage.' },
  { topic: 'training sessions', query: 'training attendance record', result: 'record attendance within one day', answerAliases: ['one day', '1 day', '24 hours'], target: 'Training administration was reviewed. Attendance is recorded within one day.' },
  { topic: 'content publishing', query: 'article review approval', result: 'two reviewers must approve', answerAliases: ['two reviewers', '2 reviewers'], target: 'Publishing requirements were discussed. Article review requires approval from two reviewers.' },
  { topic: 'account recovery', query: 'account recovery code', result: 'codes expire after fifteen minutes', answerAliases: ['fifteen minutes', '15 minutes', '15-minute'], target: 'Account support was reviewed. Recovery code expires after fifteen minutes.' },
  { topic: 'supplier onboarding', query: 'supplier onboarding checklist', result: 'complete six required checks', answerAliases: ['six required checks', '6 required checks', 'six checks'], target: 'Supplier setup was discussed. Onboarding checklist has six required checks.' },
  { topic: 'data exports', query: 'customer export encoding', result: 'write UTF-8 without a byte-order mark', answerAliases: ['utf-8', 'byte-order mark'], target: 'Data interchange was reviewed. Customer export uses UTF-8 without a byte-order mark.' },
  { topic: 'backup restores', query: 'backup restore verification', result: 'verify the checksum before restore', answerAliases: ['verify the checksum', 'checksum verification'], target: 'Recovery operations were discussed. Backup restore requires checksum verification first.' },
  { topic: 'mailing lists', query: 'mailing list unsubscribe', result: 'remove the address within one business day', answerAliases: ['one business day', '1 business day', '24 hours'], target: 'Subscriber support was reviewed. Mailing addresses are removed from the list after an unsubscribe request, effective within one business day.' },
]

const validityTopics = {
  preflight: [
    { topic: 'invoice refunds', query: 'invoice refund cutoff', result: 'thirty days', answerAliases: ['thirty days', '30 days'], source: 'Invoice refund cutoff remains thirty days until a later decision replaces it.' },
    { topic: 'parking permits', query: 'parking permit renewal', result: 'renewal each March', answerAliases: ['each march', 'annual march renewal', 'march schedule'], source: 'Parking permit renewal occurs each March and remains the current schedule.' },
    { topic: 'library loans', query: 'library loan extension', result: 'one seven-day extension', answerAliases: ['seven days', 'seven-day extension', 'one additional seven-day'], source: 'Library loan extension remains one additional seven-day period.' },
    { topic: 'archive retention', query: 'archive retention window', result: 'ninety days', answerAliases: ['ninety days', '90 days'], source: 'Archive retention window remains ninety days after receipt.' },
  ],
  confirm: [
    { topic: 'equipment calibration', query: 'equipment calibration interval', result: 'every six months', source: 'Equipment calibration interval remains every six months until a replacement is approved.' },
    { topic: 'membership fees', query: 'membership fee appeal', result: 'appeals are due within thirty days', source: 'Membership fee appeal remains available for thirty days after the charge.' },
    { topic: 'cold storage', query: 'cold storage temperature limit', result: 'keep below four degrees', source: 'Cold storage temperature limit remains below four degrees Celsius.' },
    { topic: 'invoice archives', query: 'invoice archive access', result: 'retain read access for one year', source: 'Invoice archive access remains read-only for one year.' },
  ],
}

const from = '2026-11-01T00:00:00.000Z'
const to = '2026-11-07T23:59:59.999Z'
const rangeDate = index => `2026-11-${String(1 + index % 7).padStart(2, '0')}T12:00:00.000Z`
const oldDate = index => `2026-10-${String(1 + index % 28).padStart(2, '0')}T12:00:00.000Z`

function eventFamily(spec, split, index) {
  const familyId = `r029-${split}-event-${String(index).padStart(2, '0')}`
  const sessionId = `${familyId}-session`, projectId = familyId
  const messages = [], sessionTasks = []
  for (let decoy = 0; decoy < 24; decoy++) {
    const prefix = `${familyId}-old-${String(decoy).padStart(2, '0')}`
    const sourceId = `${prefix}-source`, activityId = `${prefix}-activity`
    messages.push({ id: sourceId, text: `An earlier withdrawn draft used the exact phrase ${spec.query}; it was explicitly not adopted.`,
      role: 'user', ownership: 'assigned', createdAt: oldDate(decoy) })
    messages.push({ id: activityId, text: `Routine status follow-up ${decoy}; this message contains no policy decision.`,
      role: 'user', ownership: 'assigned', createdAt: rangeDate(decoy) })
    sessionTasks.push({ id: `${prefix}-task`, sessionId, title: `Routine review ${decoy}`, objective: 'Unrelated operational follow-up',
      summary: '', status: 'completed', sourceMessageIds: [sourceId, activityId] })
  }
  const targetId = `${familyId}-decision`
  messages.push({ id: targetId, text: spec.target, role: 'user', ownership: 'assigned', createdAt: '2026-11-05T15:00:00.000Z' })
  sessionTasks.push({ id: `${familyId}-decision-task`, sessionId, title: 'Current period decision', objective: 'A policy decision made this week',
    summary: '', status: 'completed', sourceMessageIds: [targetId] })
  return {
    family: { id: familyId, sessions: [{ id: sessionId, title: 'Range-filtered history', projectId, sourceSystem: index % 2 ? 'codex' : 'dsh', messages }], sessionTasks, memories: [] },
    item: { id: familyId, category: 'decision-in-range', familyId, sessionId, projectId, query: spec.query,
      from, to, expectedTaskId: `${familyId}-decision-task`, expectedMessageId: targetId, expectedAnswer: spec.result, answerAliases: spec.answerAliases, topic: spec.topic,
      targetOutsidePageOffset: 20, pageLimit: 20 },
  }
}

function validityFamily(spec, split, index) {
  const familyId = `r029-${split}-validity-${String(index).padStart(2, '0')}`
  const sessionId = `${familyId}-session`, projectId = familyId
  const sourceId = `${familyId}-existing-rule`, unchangedId = `${familyId}-unchanged`
  const messages = [
    { id: sourceId, text: spec.source, role: 'user', ownership: 'assigned', createdAt: '2026-10-12T12:00:00.000Z' },
    { id: unchangedId, text: `During this date range, we reviewed ${spec.query} and confirmed that no change was approved; the existing rule stayed in force.`,
      role: 'user', ownership: 'assigned', createdAt: '2026-11-05T12:00:00.000Z' },
  ]
  const sessionTasks = [{ id: `${familyId}-task`, sessionId, title: 'Existing rule remains active', objective: 'Check whether a rule changed',
    summary: '', status: 'completed', sourceMessageIds: [sourceId, unchangedId] }]
  return {
    family: { id: familyId, sessions: [{ id: sessionId, title: 'Unchanged policy', projectId, sourceSystem: index % 2 ? 'codex' : 'dsh', messages }], sessionTasks, memories: [] },
    item: { id: familyId, category: 'rule-valid-during-range', familyId, sessionId, projectId, query: spec.query,
      from, to, expectedTaskId: `${familyId}-task`, expectedMessageId: sourceId, expectedAnswer: spec.result, answerAliases: spec.answerAliases, topic: spec.topic,
      pageLimit: 20 },
  }
}

/** Build fresh preflight or confirmation families with labels separate from source text. */
export function rawDateRangePriorityCorpus(split = 'preflight') {
  if (!['preflight', 'confirm'].includes(split)) throw new TypeError('R-029 split must be preflight or confirm')
  const events = split === 'preflight' ? eventTopics.slice(0, 8) : eventTopics.slice(8, 20)
  const families = [], cases = []
  for (const [index, spec] of events.entries()) {
    const row = eventFamily(spec, split, index)
    families.push(row.family); cases.push(row.item)
  }
  for (const [index, spec] of validityTopics[split].entries()) {
    const row = validityFamily(spec, split, index)
    families.push(row.family); cases.push(row.item)
  }
  return { corpus: { synthetic: true, datasetId: `r029-date-range-${split}`, families }, cases }
}
