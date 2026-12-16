/** Synthetic high-hit pages for measuring real discovery, including an independent ledger lane. */
import { createFixture } from './fixture.js'

export const stressRequest = { objective: '继续核对上月发票、退款与汇率', query: '发票 退款 汇率' }

export function stressMessage(term, position = 'start') {
  if (position === 'late') return '资料'.repeat(105) + term + '核算按上月凭证登记，' + '甲'.repeat(14)
  if (position === 'beyond') return '资料'.repeat(500) + term + '核算按上月凭证登记。'
  return (term + '核算时按凭证登记。').padEnd(240, '甲')
}

export async function stressFixture(length, ledgerCount, source, position) {
  const family = { id: 'invoices', sessions: [], sessionTasks: [], memories: [] }
  for (let index = 0; index < 50; index++) {
    const id = 'invoice-' + String(index).padStart(2, '0')
    const title = '月末交易核算 ' + index
    const messages = stressRequest.query.split(' ').map((term, i) => ({ id: id + '-' + i, role: 'user',
      text: stressMessage(term, position), createdAt: new Date(Date.UTC(2026, 9, 1, index, i)).toISOString() }))
    family.sessions.push({ id, title, messages })
    family.sessionTasks.push({ id: 'history-' + id, sessionId: id, title, objective: '核实月末交易明细 ' + index,
      summary: '复核对账凭证。'.padEnd(length, '乙'), status: 'open', sourceMessageIds: messages.map(msg => msg.id) })
  }
  const f = await createFixture({ datasetId: 'association-pressure', families: [family] }, { source })
  const projectId = f.maps.projects.get(family.id)
  for (let i = 0; i < ledgerCount; i++) f.service.ledger.createTask({ objective: '整理归档凭证 ' + i,
    projectId, sourceKey: 'archive-' + i, acceptance: ['按时归档'] })
  return { ...f, request: { ...stressRequest, projectId } }
}

/** Multiple pieces of original evidence per task, including the two independent review cases. */
export function windowCorpus(messages, count = 50) {
  const family = { id: 'accounting', sessions: [], sessionTasks: [], memories: [] }
  for (let i = 0; i < count; i++) {
    const id = 'books-' + i, title = '月末交易核算 ' + i
    const lines = messages.map((text, j) => ({ text, id: id + '-' + j, role: 'user', createdAt: '2026-10-01T00:00:00Z' }))
    family.sessions.push({ id, title, messages: lines })
    family.sessionTasks.push({ id: 'h' + i, title, objective: title, sessionId: id, status: 'open',
      summary: '核实凭证。'.padEnd(600, '甲'), sourceMessageIds: lines.map(m => m.id) })
  }
  return { datasetId: 'association-windows', families: [family] }
}

export const windowCases = {
  complement: { query: '发票 退款 汇率', objective: '继续核对上月发票、退款与汇率',
    messages: ['发票 退款' + '乙'.repeat(320), '发票' + '丙'.repeat(320) + '汇率'] },
  supplemental: { query: '发票 退款', objective: '继续“汇率”发票退款的核对',
    messages: ['发票 退款' + '乙'.repeat(220), '丙'.repeat(220) + '汇率'] },
}
