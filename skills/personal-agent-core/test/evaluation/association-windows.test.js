/** Inspect the excerpts received by the association request after both clipping stages. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createFixture } from './fixture.js'
import { windowCorpus, windowCases } from './association-samples.js'
import { allocateAssociationInput } from '../../lib/association-budget.js'

const size = input => JSON.stringify(input).length
async function capture(f, request, limit) {
  const s = f.service
  s.config = { ...s.config, semanticRoutingEnabled: true, taskAssociationInputChars: limit }
  s.context = { sessionController: {} }
  let input
  s.analysisRuns.run = async options => {
    input = options.input
    return { value: { candidates: input.candidates.map(({ candidateId }) =>
      ({ candidateId, confidence: 0, compatible: false, reason: '另项', evidenceSufficient: true })) } }
  }
  await s.semanticCandidates(request)
  assert(input && size(input) <= limit)
  return input
}

for (const [name, { messages, ...request }] of Object.entries(windowCases)) for (const limit of [48000,100000]) {
  test(name + ' retains all three visible terms at ' + limit, async t => {
    const f = await createFixture(windowCorpus(messages))
    t.after(() => f.close())
    const input = await capture(f, request, limit)
    const ids = new Set()
    let all = 0
    for (const row of input.candidates) {
      const texts = row.matchedEvidence.map(({ snippet, evidenceId, truncated }, i) => {
        ids.add(evidenceId)
        assert.equal(f.maps.evidence.get(evidenceId), 'books-' + row.candidateId.slice(1) + '-' + i)
        assert.equal(truncated, messages[i].length > 240)
        assert(snippet && messages[i].includes(snippet))
        return snippet
      })
      if (['发票','退款','汇率'].every(term => texts.some(text => text.includes(term)))) all++
    }
    assert.equal(input.candidates.length, 50)
    assert.equal(ids.size, 100)
    assert.equal(all, 50, JSON.stringify({ limit, chars: size(input), sources: ids.size, all }))
  })
}

async function scopedFixture(t, messages) {
  const f = await createFixture(windowCorpus(messages, 1))
  t.after(() => f.close())
  return f
}

const invoice = '发票 退款'
const firstSource = invoice + '丁'.repeat(320)
for (const [index, extra] of [
  '汇率' + '甲'.repeat(320) + '发票',
  '发票' + '甲'.repeat(320) + '汇率' + '乙'.repeat(330),
  '发票' + '甲'.repeat(320) + '汇率',
  '发票' + '甲'.repeat(205) + '汇率',
].entries()) test('preserves new terms across three messages, position ' + index, async t => {
  const originals = [firstSource, extra, '发票' + '甲'.repeat(320) + '税率']
  const f = await scopedFixture(t, originals)
  const request = { query: '发票 退款 汇率 税率', objective: '继续核算' }
  const full = await capture(f, request, 48000)
  const row = full.candidates[0]
  const minimum = size(allocateAssociationInput(full, 0))
  for (const limit of [size(full), minimum + 260]) {
    const data = await capture(f, request, limit)
    const sources = data.candidates[0].matchedEvidence
    assert.deepEqual(sources.map(x => x.evidenceId), row.matchedEvidence.map(x => x.evidenceId))
    assert.equal(sources.length, 3)
    for (const [i, hit] of sources.entries()) {
      assert(originals[i].includes(hit.snippet))
      assert(hit.snippet.includes([invoice, '汇率', '税率'][i]))
    }
    assert.deepEqual(await capture(f, request, limit), data)
  }
})

test('two tasks sharing a source have opposite uncovered ends of the same message', async t => {
  const corpus = windowCorpus([firstSource, '汇率 退款' + '甲'.repeat(320), '发票' + '丁'.repeat(350) + '汇率'], 1)
  const family = corpus.families[0], [a] = family.sessionTasks
  a.sourceMessageIds = ['books-0-0','books-0-2']
  family.sessionTasks.push({ ...a, id: 'h1', sourceMessageIds: ['books-0-1','books-0-2'] })
  const f = await createFixture(corpus)
  t.after(() => f.close())
  const args = { query: '发票 退款 汇率', objective: '核对' }
  const full = await capture(f, args, 48000)
  for (const limit of [size(full), size(allocateAssociationInput(full, 0)) + 380]) {
    const data = await capture(f, args, limit)
    for (const row of data.candidates) {
      const [first, shared] = row.matchedEvidence
      assert.equal(shared.evidenceId, f.maps.messages.get('books-0-2'))
      const term = row.candidateId === 'h0' ? '汇率' : '发票'
      assert(!first.snippet.includes(term))
      assert(shared.snippet.includes(term))
    }
  }
})

test('a previous hit outside the visible window does not count as shown', async t => {
  const texts = ['发票 退款' + '丁'.repeat(360) + '汇率', '发票' + '丙'.repeat(350) + '汇率 税率']
  const f = await scopedFixture(t, texts)
  const full = await capture(f, { query: '发票 退款 汇率 税率', objective: '核对' }, 48000)
  const [a,b] = full.candidates[0].matchedEvidence
  assert(!a.snippet.includes('汇率'))
  assert(b.snippet.includes('汇率 税率'))
})

for (const [name, original] of [['Blue Tax', 'ＢＬＵＥ   ＴＡＸ'],['退款 Alpha', '退款\tＡlpha'],['Fee-Q', 'ＦＥＥ-Ｑ']]) {
  test('both windows retain a normalized supplemental phrase ' + name, async t => {
    const second = '发票' + '🚲"\\\n'.repeat(95) + original
    const f = await scopedFixture(t, [firstSource, second])
    const args = { query: invoice, objective: '继续“' + name + '”' }
    const full = await capture(f, args, 48000)
    for (const limit of [size(full), size(allocateAssociationInput(full, 0)) + 230]) {
      const data = await capture(f, args, limit)
      const hit = data.candidates[0].matchedEvidence[1]
      assert(hit.snippet.includes(original))
      assert(second.includes(hit.snippet) && hit.snippet.isWellFormed())
      assert.equal(hit.truncated, true)
      assert(!JSON.stringify(data).includes('evidenceTerms'))
    }
  })
}

test('caller weights resolve ties in both windows without trumping complete term coverage', async t => {
  for (const count of [206, 330]) {
    const f = await scopedFixture(t, ['发票' + '乙'.repeat(count) + '汇率'])
    const args = { query: '发票 汇率', objective: '核对' }
    const full = await capture(f, args, 48000)
    for (const term of ['发票','汇率']) {
      const request = { ...args, queryWeights: [{ term, weight: 5 }] }
      const weighted = await capture(f, request, 48000)
      if (count > 240) assert(weighted.candidates[0].matchedEvidence[0].snippet.includes(term))
      const small = await capture(f, request, size(allocateAssociationInput(full, 1)) + 140)
      assert(small.candidates[0].matchedEvidence[0].snippet.includes(term))
      assert(!JSON.stringify(small).includes('queryWeight'))
    }
  }
  const f = await scopedFixture(t, [firstSource + '汇率'])
  const data = await capture(f, { query: '发票 汇率 退款', objective: '核对', queryWeights: [{term: '汇率',weight: 5}] }, 48000)
  assert(data.candidates[0].matchedEvidence[0].snippet.includes(invoice))
})

test('only actual message hits compete, including supplemental-only, topic and derived terms', async t => {
  const sources = [firstSource, '甲'.repeat(305) + '橙塔', '甲'.repeat(305) + '退费', '乙'.repeat(305) + '申请']
  const f = await scopedFixture(t, sources)
  const args = { query: '请帮我查询 发票 退款 退费申请', objective: '继续“橙塔”' }
  const full = await capture(f, args, 48000)
  const row = full.candidates[0]
  assert(row.match.topicTerms.includes('申请'))
  assert(row.match.weakTerms.includes('退费'))
  assert(row.match.supplementalNames.includes('橙塔'))
  assert(row.matchedTerms.includes('发票'))
  for (const limit of [size(full),size(allocateAssociationInput(full, 0)) + 420]) {
    const data = await capture(f, args, limit)
    const snippets = data.candidates[0].matchedEvidence.map(hit => hit.snippet)
    for (const term of [invoice,'橙塔','退费','申请']) assert(snippets.some(text => text.includes(term)), term)
  }
  const supplemental = await capture(f, { query: '另项', objective: '继续“橙塔”' }, 48000)
  assert.equal(supplemental.candidates[0].matchedTerms, undefined)
  assert(supplemental.candidates[0].matchedEvidence[0].snippet.includes('橙塔'))
})

test('unaffordable later evidence leaves enough room for both complete terms on all 50 first excerpts', async t => {
  const corpus = windowCorpus([firstSource, '丙'.repeat(320) + '汇率核算', '甲'.repeat(300) + '退费',
    '丁'.repeat(330) + '申请', '甲'.repeat(260) + '查询'])
  const f = await createFixture(corpus)
  t.after(() => f.close())
  const request = { query: '请帮我查询 发票 退款 退费申请', objective: '继续“汇率核算”', queryWeights: [{ term: '退款', weight: 4 }] }
  for (const limit of [48000,100000]) {
    const input = await capture(f, request, limit)
    assert.equal(input.candidates.filter(row => row.matchedEvidence[0].snippet.includes(invoice)).length, 50)
    for (const row of input.candidates) {
      assert.equal(row.matchedEvidence.length, 5)
      const texts = row.matchedEvidence.map(hit => hit.snippet)
      if (limit === 48000) assert.equal(row.budget.omitted, texts.filter(text => !text).length)
      else for (const term of ['汇率核算','申请','退费','查询']) assert(texts.some(s => s.includes(term)))
    }
  }
})

test('overlapping names and fragments cannot displace complete matches under a small JSON quota', () => {
  const text = '票据 退款 退费 申请' + '🚲"\\\n'.repeat(60) + '退款核对'
  const matchedEvidence = [{ evidenceId: 'e', truncated: true, snippet: text }]
  const input = { candidates: [{ candidateId: 'x', matchedTerms: ['退款核对'], matchedEvidence,
    match: { supplementalNames: ['退款','退款核对'], topicTerms: ['申请'], weakTerms: ['退款','票据','退费','申请'] } }] }
  const min = size(allocateAssociationInput(input, 0))
  for (let n = min; n < min + 160; n++) {
    const data = allocateAssociationInput(input, n)
    const { snippet } = data.candidates[0].matchedEvidence[0]
    assert(size(data) <= n)
    if (snippet) {
      assert(snippet.isWellFormed() && text.includes(snippet))
      if (snippet.length >= 4) assert(snippet.includes('退款核对'))
    }
  }
})

test('new supplemental names win over repeated words and clusters of lower-priority terms', async t => {
  for (const length of [170,350]) {
    const texts = [firstSource, '发票 申请 退费 查询' + '乙'.repeat(length) + '橙塔']
    const f = await scopedFixture(t, texts)
    const args = { query: '请帮我查询 发票 退款 退费申请', objective: '继续“橙塔”' }
    const full = await capture(f, args, 48000)
    for (const limit of [size(full), size(allocateAssociationInput(full, 0)) + 260]) {
      const data = await capture(f, args, limit)
      const [first, second] = data.candidates[0].matchedEvidence
      assert(first.snippet.includes(invoice) && second.snippet.includes('橙塔'))
    }
  }
})

test('a title word cut out of a longer Latin token cannot compete with a real evidence match', () => {
  const text = 'tax ' + '乙'.repeat(180) + '退费'
  const input = { candidates: [{ candidateId: 'x', matchedTerms: ['tax'], match: { fields: { title: ['tax'] }, weakTerms: ['退费'] },
    matchedEvidence: [{ evidenceId: 'actual', truncated: true, snippet: text }] }] }
  const min = size(allocateAssociationInput(input, 0))
  const data = allocateAssociationInput(input, min + 50, { evidenceTerms: new Map([['actual',['退费']]]) })
  assert(data.candidates[0].matchedEvidence[0].snippet.includes('退费'))
})
