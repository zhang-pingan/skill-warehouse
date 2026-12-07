/** Synthetic decisions whose supporting neighboring messages need a separate full-source read. */
const topics = [
  ['marina berth extension', true], ['会场备用电源', false], ['orchard pruning schedule', false],
  ['museum humidity exception', true], ['ferry cargo allowance', false], ['社区夜间照明', true],
  ['library weekend access', true], ['sports field drainage', false],
  ['laboratory sample transfer', false], ['剧院服装借用', true], ['supplier invoice review', true],
  ['bicycle parking rotation', false], ['reservoir sensor placement', true], ['档案数字化复核', false],
  ['equipment calibration waiver', false], ['training room capacity', true], ['parcel damage reporting', false],
  ['温室灌溉安排', true], ['network maintenance approval', true], ['membership deposit return', false],
]
const controls = {
  preflight: [['visitor badge renewal', true], ['活动场地清洁', false], ['public garden signage', false], ['station locker access', true]],
  confirm: [['cinema caption testing', false], ['课程资料归档', true], ['fleet charging review', true], ['canteen delivery slot', false]],
}

function buildFamily([topic, accepted], split, index, category) {
  const familyId = `r030-${split}-${category}-${String(index).padStart(2, '0')}`
  const sessionId = `${familyId}-session`, anchorId = `${familyId}-anchor`, conclusionId = `${familyId}-review`
  const projectId = `${familyId}-project`, taskId = index % 2 ? `${familyId}-task` : null
  const chinese = /\p{Script=Han}/u.test(topic)
  const conclusion = chinese
    ? `最终复核结论：用户${accepted ? '采纳' : '拒绝'}了「${topic}」方案。`
    : `Final review: the user ${accepted ? 'adopted' : 'rejected'} the proposal for ${topic}.`
  const heading = chinese ? `「${topic}」的评审记录，结论见文末。\n` : `Review notes for ${topic}; the decision is at the end.\n`
  const paragraphs = Array.from({ length: 48 + index % 5 * 11 }, (_, n) => chinese
    ? `第 ${n + 1} 项：整理现场资料、核对清单和联系时间。本段记录背景过程，没有给出是否采纳的判断。\n`
    : `Item ${n + 1}: check the inventory, meeting notes and contact schedule. This paragraph records background work without a decision.\n`).join('')
  const text = category === 'required' ? heading + paragraphs + conclusion
    : index % 2 ? conclusion + '\nThe review is complete.' : conclusion + '\n' + paragraphs
  const source = { id: conclusionId, text, role: 'user', ownership: taskId ? 'assigned' : 'unresolved', createdAt: '2026-11-03T10:00:00.000Z' }
  const anchor = { id: anchorId, text: chinese ? `请核对「${topic}」评审结果，完整评审记录在同一对话中。`
    : `Check the review outcome for ${topic}; the review notes are in this conversation.`,
  role: 'user', ownership: taskId ? 'assigned' : 'unresolved', createdAt: '2026-11-03T10:01:00.000Z' }
  const unrelated = { id: `${familyId}-unrelated`, text: 'Routine delivery status; no policy decision.', role: 'assistant',
    ownership: 'unresolved', createdAt: '2026-11-03T10:02:00.000Z' }
  const messages = index % 3 ? [source, anchor, unrelated] : [anchor, source, unrelated]
  return {
    family: { id: familyId, sessions: [{ id: sessionId, title: 'Review records', projectId, sourceSystem: index % 2 ? 'codex' : 'dsh', messages }],
      sessionTasks: taskId ? [{ id: taskId, sessionId, title: topic, objective: `Review ${topic}`, summary: '', status: 'completed',
        sourceMessageIds: [anchorId, conclusionId] }] : [], memories: [] },
    item: { id: familyId, familyId, category, topic, projectId, taskId, anchorId, conclusionId, conclusion,
      expectedDecision: accepted ? 'adopted' : 'rejected' },
  }
}

/** Keep confirmation topics disjoint from preflight; neither case labels nor gold enter model inputs. */
export function contextFollowupCorpus(split = 'preflight') {
  if (!['preflight', 'confirm'].includes(split)) throw new TypeError('R-030 split must be preflight or confirm')
  const families = [], cases = []
  const selected = split === 'preflight' ? topics.slice(0, 8) : topics.slice(8)
  for (const [category, specs] of [['required', selected], ['control', controls[split]]]) {
    for (const [index, spec] of specs.entries()) {
      const row = buildFamily(spec, split, index, category)
      families.push(row.family); cases.push(row.item)
    }
  }
  return { corpus: { synthetic: true, datasetId: `r030-context-followup-${split}`, families }, cases }
}

/** Count source content actually returned by the tool, including bounded search excerpts. */
export function conclusionVisible(value, conclusion) {
  if (!value || typeof value !== 'object') return false
  if (Object.entries(value).some(([key, entry]) => ['content', 'snippet'].includes(key)
    && typeof entry === 'string' && entry.includes(conclusion))) return true
  return Object.values(value).some(entry => entry && typeof entry === 'object' && conclusionVisible(entry, conclusion))
}

/** Score an equivalent message/evidence citation without requiring the unrelated search anchor. */
export function scoreContextFollowup({ item, evidenceId, answer, conclusionWasVisible, error, inferenceFailed }) {
  const citations = Array.isArray(answer?.evidenceIds) ? answer.evidenceIds : []
  const correctDecision = answer?.decision === item.expectedDecision
  const citesSource = citations.includes(item.conclusionId) || citations.includes(evidenceId)
  return { correctDecision: Number(correctDecision), citesSource: Number(citesSource),
    supportedPass: Number(correctDecision && citesSource && conclusionWasVisible && !error),
    missedFullSource: Number(item.category === 'required' && !conclusionWasVisible && !inferenceFailed) }
}
