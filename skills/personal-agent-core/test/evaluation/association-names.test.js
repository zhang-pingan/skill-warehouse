/** Exercise quoted identities through SQLite discovery, routing and execution with controlled model replies. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createFixture } from './fixture.js'
import { minimumAssociationOutput } from '../../lib/task-association.js'

const first = '汇率核对', second = '退款核对'
const choice = '继续“汇率核对”还是“退款核对”？我还没决定。'
const actions = ['route', 'execute']
async function scenario(t, budget = 48000) {
  const family = { id: 'accounts', sessions: [], sessionTasks: [], memories: [] }
  for (const [i,title] of [first, second, '物料采购'].entries()) {
    const message = { id: 'm' + i, text: title + '按支付日登记。', role: 'user', createdAt: '2026-09-10T00:00:00Z' }
    family.sessions.push({ id: 's' + i, title, messages: [message] })
    family.sessionTasks.push({ id: 'h' + i, sessionId: 's' + i, title, objective: title, summary: '资料'.repeat(1300),
      status: 'open', sourceMessageIds: [message.id] })
  }
  const f = await createFixture({ datasetId: 'names', families: [family] })
  const { service: s } = f
  t.after(() => f.close())
  const args = { query: first + ' ' + second, objective: choice, intent: 'continue', mutatesWorkspace: false,
    projectId: f.maps.projects.get('accounts'), sourceSystem: 'dsh' }
  s.config = { ...s.config, semanticRoutingEnabled: true, taskAssociationInputChars: budget }
  const control = { calls: [], reply: null }
  s.context = { sessionController: { prompt() { throw new Error('Unexpected prompt') }, resolveAgent() { throw new Error('Unexpected session') } },
    sessionPersistence: { stat: async sid => f.maps.sessions.has(sid) ? { eventCount: 1 } : null,
      open: async () => ({ header: { agentPreset: 'standard' }, close() {} }) },
    agents: { get: () => ({ status: 'idle', session: {} }) }, agentPresets: { presetForSession: () => 'standard' },
    workingDirectory: { get: () => f.root }, subagents: { startActivation() { throw new Error('Unexpected dispatch') } } }
  s.analysisRuns.run = async ({ input, instructions }) => {
    control.calls.push({ input, instructions })
    return { sessionId: 'test-analysis', value: control.reply(input) }
  }
  const run = (action, opts = {}) => s.operate({ ...args, action, ...opts })
  const check = () => {
    for (const table of ['executions','execution_sessions','outbox']) assert.equal(s.database.db.prepare('SELECT count(*) n FROM ' + table).get().n, 0)
  }
  return { f, s, args, control, run, check }
}

function reply(input, selected, uncertain = []) {
  return { candidates: input.candidates.map(({ candidateId: id, budget }) => {
    const compatible = selected.includes(id)
    const enough = !uncertain.includes(id)
    return { candidateId: id, compatible, confidence: compatible ? .98 : .01,
      ...(budget || !enough ? { evidenceSufficient: enough } : {}),
      ...(id === 'h2' && enough ? {} : { reason: !enough ? '需补读原始规则' : compatible ? '核对任务一致' : '用户暂缓' }) }
  }) }
}

for (const query of [first, '汇率', first + ' 支付日', '独立检索']) for (const action of actions) {
  test('a quoted name cannot be excluded without a reason via ' + action + ' query=' + query, async t => {
    const { run, control, check } = await scenario(t)
    control.reply = input => {
      const value = reply(input, ['h1'])
      delete value.candidates.find(row => row.candidateId === 'h0').reason
      return value
    }
    const result = await run(action, { objective: '继续“汇率核对”', query })
    assert.equal(result.code, 'EXECUTION_ASSOCIATION_INVALID', JSON.stringify([result.decision?.action, result.target?.sessionTaskId]))
    assert.equal(result.discovery.association.failure.code, 'invalid-reason')
    assert.equal(control.calls.length, 1)
    check()
  })
}

test('valid single selections and reasoned exclusions keep unrelated fallback reasons optional', async t => {
  const { run, control, check } = await scenario(t)
  for (const [objective, id] of [['继续“汇率核对”','h0'], ['“汇率核对”暂缓，先核对退款','h1']]) {
    control.reply = input => reply(input, [id])
    const result = await run('route', { objective })
    assert.equal(result.target.sessionTaskId, id)
    assert.equal(result.discovery.candidates.find(c => c.candidateId === 'h2').reason, null)
    const { input } = control.calls.at(-1)
    assert.equal(input.namedAlternatives, undefined)
    assert.equal(minimumAssociationOutput(input), JSON.stringify({ candidates: input.candidates.map(({candidateId}) =>
      candidateId === 'h0' ? { candidateId, compatible: true, confidence: 0, reason: 'x' } : { candidateId, compatible: false, confidence: 0 }) }).length)
  }
  check()
})

test('a bound historical goal, title or ledger objective requires a reason under the ledger ID', async t => {
  const { f, s, control, args, run } = await scenario(t)
  const { taskId } = s.ledger.createTask({ objective: 'Ledger ABC', projectId: args.projectId, acceptance: ['核实'] })
  const db = s.database.db
  db.prepare("UPDATE session_tasks SET goal='历史目标' WHERE session_task_id='h0'").run()
  db.prepare("INSERT INTO task_sources SELECT 'history:h0',?,session_ref_id,session_task_id,context_version,'[]',? FROM session_tasks WHERE session_task_id='h0'")
    .run(taskId, '2026-10-01T00:00:00Z')
  for (const name of [first,'历史目标','ＬＥＤＧＥＲ   abc']) {
    control.reply = input => {
      const value = reply(input, ['h1'])
      delete value.candidates.find(c => c.candidateId === taskId).reason
      return value
    }
    const result = await run('route', { objective: '暂缓「' + name + '」', query: name })
    const linked = control.calls.at(-1).input.candidates.find(c => c.candidateId === taskId)
    assert.equal(linked.sessionTaskId, 'h0')
    assert.equal(result.discovery.association.failure.code, 'invalid-reason')
  }
})

for (const action of actions) for (const kind of ['needs_clarification','multiple_requested','use_scoring']) {
  test(action + ' reads only uncertain identities for ' + kind, async t => {
    const { f, args, run, s, control, check } = await scenario(t, 2850)
    const objective = kind === 'multiple_requested' ? '同时继续“汇率核对”和“退款核对”'
      : kind === 'use_scoring' ? '继续“汇率核对”，“退款核对”暂缓' : choice
    for (const uncertain of [['h1'],['h0'],['h0','h1'],['h2']]) {
      const confirmed = ['h0','h1'].filter(id => !uncertain.includes(id) && (kind !== 'use_scoring' || id === 'h0'))
      control.reply = input => ({ ...reply(input, confirmed, uncertain), taskSelection: { kind, candidateIds: kind === 'use_scoring' ? [] : confirmed } })
      const result = await run(action, { objective })
      assert.equal(result.code, 'EXECUTION_ASSOCIATION_INSUFFICIENT')
      assert(control.calls.at(-1).input.candidates.every(c => c.budget))
      assert.deepEqual(result.discovery.association.candidateIds.toSorted(), uncertain)
      const reads = result.decision.next.filter(step => step.request)
      for (const id of uncertain) {
        const steps = reads.filter(step => step.candidateId === id)
        assert.deepEqual(steps.map(step => step.kind), id === 'h2' ? ['read-task'] : ['read-task','read-source'])
      }
      for (const { candidateId, request } of reads) {
        assert(uncertain.includes(candidateId))
        assert.equal(request.sessionTaskId, candidateId)
        assert.equal(request.projectId, args.projectId)
        assert.equal(request.sourceSystem, args.sourceSystem)
        const value = await s.operate(request)
        assert.equal(value.projectId, args.projectId)
        assert.equal(value.sourceSystem, args.sourceSystem)
        if (request.evidenceId) {
          assert.equal(f.maps.evidence.get(value.id), 'm' + candidateId.slice(1))
          assert.equal(value.id, request.evidenceId)
          assert(value.content.startsWith(candidateId === 'h0' ? first : second))
        } else {
          assert.equal(value.id, candidateId)
          assert(value.messages.some(msg => msg.owners.some(owner => owner.id === candidateId)))
        }
      }
      assert.equal(result.decision.next.at(-1).action, 'verify-id-or-clarify')
      check()
    }
  })
}

test('unexplained omissions, fabricated choices and malformed categories remain invalid with insufficient evidence', async t => {
  const { run, control, check } = await scenario(t, 2850)
  const kind = 'needs_clarification'
  for (const action of actions) for (const taskSelection of [undefined, {}, { kind, candidateIds: null },
    { kind, candidateIds: [123] }, { kind, candidateIds: ['no-id'] }, { kind, candidateIds: ['h0','h0'] },
    { kind, candidateIds: ['h2'] }, { kind, candidateIds: ['h1'] }, { kind, candidateIds: ['h0','h1'] },
    { kind, candidateIds: [] }, { kind: 'use_scoring', candidateIds: ['h0'] }, { kind: 'invalid', candidateIds: [] }]) {
    control.reply = input => ({ ...reply(input, ['h0'], ['h1']), taskSelection })
    const result = await run(action)
    assert.equal(result.code, 'EXECUTION_ASSOCIATION_INVALID')
    assert.equal(result.discovery.association.failure.code, 'invalid-taskSelection')
  }
  for (const action of actions) {
    control.reply = input => ({ ...reply(input, ['h0'], ['h2']), taskSelection: { kind, candidateIds: ['h0'] } })
    assert.equal((await run(action)).code, 'EXECUTION_ASSOCIATION_INVALID')
    control.reply = input => ({ ...reply(input, ['h0','h1']), taskSelection: { kind, candidateIds: ['h0','h1'] } })
    assert.equal((await run(action)).decision.action, 'clarify')
    control.reply = input => ({ ...reply(input, ['h0','h1']), taskSelection: { kind: 'multiple_requested', candidateIds: ['h0','h1'] } })
    assert.equal((await run(action, { objective: '同时继续“汇率核对”和“退款核对”' })).code, 'EXECUTION_MULTIPLE_TARGETS')
  }
  check()
})

test('an unbound ledger or historical title is named even when its goal differs', async t => {
  const { s, args, control, run, check } = await scenario(t)
  s.database.db.prepare("UPDATE session_tasks SET goal='核实上月收款' WHERE session_task_id='h0'").run()
  const { taskId } = s.ledger.createTask({ objective: '本期盘点', projectId: args.projectId, acceptance: ['盘点'] })
  for (const [query, id] of [[first,'h0'],['核实上月收款','h0'],['本期盘点',taskId]]) {
    control.reply = input => {
      const value = reply(input, ['h1'])
      delete value.candidates.find(c => c.candidateId === id).reason
      return value
    }
    for (const action of actions) {
      const result = await run(action, { objective: '排除“' + query + '”', query, sourceSystem: undefined })
      assert.equal(result.discovery.association.failure.code, 'invalid-reason')
      const { input, instructions } = control.calls.at(-1)
      assert(input.candidates.find(row => row.candidateId === id).namedByObjective)
      assert.match(instructions, /namedByObjective/u)
    }
  }
  check()
})

test('a fabricated selection without alternatives is invalid even with insufficient evidence', async t => {
  const { run, control, check } = await scenario(t, 2850)
  control.reply = input => ({ ...reply(input, ['h0'], ['h1']), taskSelection: { kind: 'use_scoring', candidateIds: [] } })
  for (const action of actions) {
    const result = await run(action, { objective: '继续“汇率核对”' })
    assert.equal(result.discovery.association.failure.code, 'invalid-taskSelection')
  }
  check()
})

test('an unresolved compatible option can be omitted without hiding malformed assessments', async t => {
  const { run, control, check } = await scenario(t, 2850)
  for (const action of actions) {
    for (const invalid of [null, { candidateId: 'h0' }, { candidateId: 'not-present' }, { reason: ' ' },
      { confidence: 1.02 }, { compatible: 1 }, { evidenceSufficient: 'false' }]) {
      control.reply = input => {
        const value = reply(input, ['h0','h1'], ['h1'])
        Object.assign(value.candidates.find(row => row.candidateId === 'h1'), invalid)
        return { ...value, taskSelection: { kind: 'needs_clarification', candidateIds: ['h0'] } }
      }
      const result = await run(action)
      assert.equal(result.code, invalid ? 'EXECUTION_ASSOCIATION_INVALID' : 'EXECUTION_ASSOCIATION_INSUFFICIENT')
      if (!invalid) assert.deepEqual(result.discovery.association.candidateIds, ['h1'])
    }
  }
  check()
})

const mixedQuotes = [
  '继续“汇率核对”，将“USD”换算为“CNY”',
  '继续“汇率核对”，把状态从“待确认”改成“已确认”',
  '继续“汇率核对”，把列名改成“价”',
  '继续“汇率核对”，不要“退款核对”，状态改成“已退”',
  '从「USD」继续『汇率核对』到《CNY》',
  '格式“”或“--”，继续"汇率核对"',
  '继续“汇率核对”，改为“' + 'a'.repeat(121) + '”',
]
for (const action of actions) for (const [i, objective] of mixedQuotes.entries()) {
  test(action + ' rejects silent exclusion among additional quoted values ' + i, async t => {
    const { s, run, control, check } = await scenario(t)
    const reserved = []
    t.mock.method(s.nativeDispatches, 'set', key => { reserved.push(key) })
    for (const query of [first, '汇率', first + ' 支付日', '独立检索']) for (const intent of [undefined,'continue']) {
      control.reply = input => {
        const value = reply(input, ['h1'])
        delete value.candidates.find(c => c.candidateId === 'h0').reason
        return value
      }
      const result = await run(action, { objective, query, intent }).catch(error => ({ error: error.message }))
      assert.equal(result.code, 'EXECUTION_ASSOCIATION_INVALID', JSON.stringify({ error: result.error,
        decision: result.decision?.action, target: result.target?.sessionTaskId, reserved }))
      assert.equal(result.discovery.association.failure.code, 'invalid-reason')
      const { input } = control.calls.at(-1)
      assert.equal(input.namedAlternatives, undefined)
      assert.equal(input.candidates.find(c => c.candidateId === 'h0').namedByObjective, true)
      assert.deepEqual(reserved, [])
      check()
    }
  })
}

test('only the strict quote list can change retrieval, selection or exact continuation', async t => {
  const { run, control, check } = await scenario(t)
  const parameter = '继续“汇率核对”，货币改成“USD”'
  for (const action of actions) {
    control.reply = input => {
      const value = reply(input, ['h1'])
      delete value.candidates.find(c => c.candidateId === 'h0').reason
      return { ...value, taskSelection: { kind: 'use_scoring', candidateIds: [] } }
    }
    const result = await run(action, { objective: parameter, query: first })
    assert.equal(result.discovery.association.failure.code, 'invalid-reason')
    assert.deepEqual(control.calls.at(-1).input.namedAlternatives, [{ name: first, candidateIds: ['h0'] }, { name: 'USD', candidateIds: [] }])
    control.reply = input => reply(input, ['h0'])
    for (const objective of [mixedQuotes[0], mixedQuotes[2], mixedQuotes[5]]) {
      const blocked = await run(action, { objective, query: first, limit: 1 })
      assert.equal(blocked.code, 'EXECUTION_DISCOVERY_INCOMPLETE')
      assert.equal(blocked.decision.exactNameVerified, false)
      assert.deepEqual(blocked.coverage.historyRetrieval.supplementalNames, [])
    }
  }
  control.reply = input => reply(input, ['h0'])
  const verified = await run('route', { objective: '继续“汇率核对”', query: first, limit: 1 })
  assert.equal(verified.decision.exactNameVerified, true)
  assert.equal(verified.target.sessionTaskId, 'h0')
  check()
})

test('a named exclusion needs a reason regardless of selection order and ordinary parameters', async t => {
  const { run, control, check } = await scenario(t)
  const objective = '“退款核对”暂缓，“期初”数据继续“汇率核对”'
  for (const action of actions) {
    control.reply = input => {
      const value = reply(input, ['h0'])
      delete value.candidates.find(c => c.candidateId === 'h1').reason
      return value
    }
    const result = await run(action, { objective })
    assert.equal(result.discovery.association.failure.code, 'invalid-reason')
    const { input, instructions } = control.calls.at(-1)
    assert.deepEqual(input.candidates.filter(c => c.namedByObjective).map(c => c.candidateId).sort(), ['h0','h1'])
    assert.match(instructions, /Always explain namedByObjective/u)
    assert.equal(minimumAssociationOutput(input), JSON.stringify({ candidates: input.candidates.map(({ candidateId }) =>
      candidateId === 'h2' ? { candidateId, compatible: false, confidence: 0 } : { candidateId, compatible: true, confidence: 0, reason: 'x' }) }).length)
  }
  control.reply = input => reply(input, ['h0'])
  const accepted = await run('route', { objective })
  assert.equal(accepted.target.sessionTaskId, 'h0')
  assert.equal(accepted.discovery.candidates.find(c => c.candidateId === 'h2').reason, null)
  check()
})

test('extra values preserve normalized bound and unbound identities without changing candidate IDs', async t => {
  const { s, args, control, run, check } = await scenario(t)
  const { taskId } = s.ledger.createTask({ objective: 'Ledger ABC', projectId: args.projectId, acceptance: ['核实'] })
  const standalone = s.ledger.createTask({ objective: '独立 Alpha', projectId: args.projectId, acceptance: ['核实'] })
  const db = s.database.db
  db.prepare("UPDATE session_tasks SET goal='历史目标' WHERE session_task_id='h0'").run()
  db.prepare("INSERT INTO task_sources SELECT 'history:h0',?,session_ref_id,session_task_id,context_version,'[]',? FROM session_tasks WHERE session_task_id='h0'")
    .run(taskId, '2026-10-01T00:00:00Z')
  for (const [name, id] of [[first,taskId],['历史目标',taskId],['ＬＥＤＧＥＲ   abc',taskId],['独立 Ａlpha',standalone.taskId]]) {
    for (const action of actions) {
      control.reply = input => {
        const value = reply(input, ['h1'])
        delete value.candidates.find(c => c.candidateId === id).reason
        return value
      }
      const result = await run(action, { objective: '用“参数”更新《' + name + '》的「列」', query: name, sourceSystem: undefined })
      assert.equal(result.discovery.association.failure.code, 'invalid-reason')
      const view = control.calls.at(-1).input.candidates.find(c => c.candidateId === id)
      assert.equal(view.sessionTaskId, id === taskId ? 'h0' : undefined)
      assert(view.namedByObjective)
    }
  }
  check()
})
