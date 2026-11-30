import { normalizeSearchText } from './fts.js'

/** Replace one or all derived memory index entries inside the caller's transaction. */
export function refreshMemorySearchIndex(db, memoryId = null) {
  const select = 'SELECT r.memory_id,r.entity_id,r.memory_kind,r.memory_state,r.content,r.predicate,e.canonical_name FROM memory_records r LEFT JOIN memory_entities e USING(entity_id)'
  let records
  if (memoryId === null) {
    db.exec('DELETE FROM memory_fts')
    records = db.prepare(select).iterate()
  } else {
    db.prepare('DELETE FROM memory_fts WHERE memory_id=?').run(memoryId)
    records = db.prepare(select + ' WHERE r.memory_id=?').iterate(memoryId)
  }
  const insert = db.prepare('INSERT INTO memory_fts(memory_id,entity_id,memory_kind,memory_state,text) VALUES(?,?,?,?,?)')
  for (const row of records) {
    const text = normalizeSearchText([row.content, row.predicate, row.canonical_name].filter(Boolean).join(' '))
    insert.run(row.memory_id, row.entity_id, row.memory_kind, row.memory_state, text)
  }
}
