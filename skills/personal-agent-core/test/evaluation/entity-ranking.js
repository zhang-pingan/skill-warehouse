/** Source-backed entity names, aliases and phrase matches with newer whole-word distractors. */
import { createFixture } from './fixture.js'

const names = {
  explore: ['Atlas Billing', '星河 账单', 'Cedar Archive', '北岸 图库', 'Maple Queue', '青岚 字幕', 'Harbor Ledger', '白鹭 工单'],
  confirm: ['Orion Freight', '晨星 报销', 'Juniper Review', '南桥 采购', 'Willow Catalog', '云帆 日程',
    'Coral Storage', '竹影 翻译', 'Birch Support', '银杏 素材', 'Cobalt Transit', '溪谷 预算'],
}
const types = ['project', 'repository', 'person', 'tool', 'artifact', 'other', 'task', 'session']

/** Build per-name families; related equality, alias and phrase variants stay in one source family. */
export function entityRankingCorpus(split = 'explore', { distractors = 25 } = {}) {
  if (!Object.hasOwn(names, split)) throw new TypeError('R-031 split must be explore or confirm')
  const families = [], cases = [], entities = []
  for (const [index, query] of names[split].entries()) for (const kind of ['canonical', 'alias', 'phrase']) {
    const familyId = `r031-${split}-${index}`, id = `${familyId}-${kind}`, projectId = id
    const parts = query.split(' '), messages = []
    const canonical = kind === 'alias' ? `Registered service ${split} ${index}` : kind === 'phrase' ? `${query} handbook` : query
    const specs = [{ id: `${id}-target`, name: canonical, aliases: kind === 'alias' ? [query] : [], date: '2026-08-01T10:00:00.000Z' },
      ...Array.from({ length: distractors }, (_, n) => ({ id: `${id}-noise-${n}`,
        name: `${parts[0]} operations ${n + 1} ${parts[1]}`, aliases: [],
        date: new Date(Date.parse('2026-10-01T10:00:00.000Z') + n * 60_000).toISOString() }))]
    for (const spec of specs) {
      const text = `Registered name: ${spec.name}.${spec.aliases.length ? ` Registered alias: ${query}.` : ''} This entry is a distinct ${types[index % types.length]}.`
      messages.push({ id: spec.id, text, role: 'user', createdAt: spec.date, ownership: 'no-task' })
      entities.push({ ...spec, type: types[index % types.length], state: index % 2 ? 'confirmed' : 'user-stated',
        messageId: spec.id, quote: spec.name, familyId, caseId: id, projectId })
    }
    families.push({ id, sessions: [{ id: `${id}-session`, title: 'Named references', sourceSystem: index % 2 ? 'codex' : 'dsh', projectId, messages }],
      sessionTasks: [], memories: [] })
    cases.push({ id, familyId, kind, query, projectId, expectedEntityId: `${id}-target`, expectedName: canonical,
      expectedSourceMessageId: `${id}-target`, type: types[index % types.length], qualified: specs.length })
  }
  return { corpus: { synthetic: true, datasetId: `r031-entity-ranking-${split}`, families }, entities, cases }
}

/** Add ordinary validated entity records to an isolated corpus, retaining their actual source times. */
export async function entityRankingFixture(data, options) {
  const fixture = await createFixture(data.corpus, options)
  fixture.maps.entities = new Map()
  const clock = fixture.service.ledger.clock
  try {
    fixture.service.database.transaction(() => {
      for (const spec of data.entities) {
        fixture.service.ledger.clock = () => Date.parse(spec.date)
        const entity = fixture.service.memory.ensureEntity({ name: spec.name, type: spec.type, state: spec.state,
          evidenceId: fixture.maps.messages.get(spec.messageId), quote: spec.quote, aliases: spec.aliases })
        fixture.maps.entities.set(spec.id, entity.id)
      }
    })
    fixture.service.ledger.clock = clock
    return fixture
  } catch (error) {
    fixture.service.ledger.clock = clock
    await fixture.close()
    throw error
  }
}

/** Select one source family variant without carrying scoring labels into its stored records. */
export function entityRankingCase(data, item) {
  return structuredClone({ corpus: { ...data.corpus, families: data.corpus.families.filter(family => family.id === item.id) },
    entities: data.entities.filter(entity => entity.caseId === item.id), cases: [item] })
}
