import assert from 'node:assert/strict'
import test from 'node:test'
import { compileHistoryPreviewPhrase, historyMatchPreview, searchTerms } from '../lib/fts.js'

const preview = (text, query) => historyMatchPreview(text, [searchTerms(query)])
const phrasePreview = (text, query) => historyMatchPreview(text, [searchTerms(query)], compileHistoryPreviewPhrase(query))
const gap = '常规检查完毕。😀\n'.repeat(40)

test('history preview includes nearby text after a match in the middle', () => {
  const sentence = '签收归档日期以实际签收日为准，节假日照常记录。'
  const text = gap + sentence + '\n' + gap
  const result = preview(text, '签收归档日期')
  assert.ok(result.includes(sentence))
  assert.ok(result.startsWith('…') && result.endsWith('…'))
  assert.ok(text.includes(result.slice(1, -1)))
  assert.ok(result.length <= 240 && result.isWellFormed())
})

test('history preview prefers complete words and preserves the original Unicode spelling', () => {
  const sentence = 'café latency was 38 ms. ＡＢＣ_42 checked.'
  const text = 'café_ignored latency ' + gap + sentence + '\n' + gap
  const result = preview(text, 'café latency ABC_42')
  assert.ok(result.includes(sentence))
  assert.ok(text.includes(result.slice(1, -1)))
  assert.ok(result.length <= 240 && result.isWellFormed())
})

test('history preview retains short sources and marks a clipped source without matching text', () => {
  const short = '例行检查完成。'
  assert.equal(preview(short, '备注标签'), short)
  const result = preview(gap, '备注标签')
  assert.ok(result.endsWith('…'))
  assert.ok(gap.startsWith(result.slice(0, -1)))
})

test('phrase preview prefers the earliest complete sentence that fits', () => {
  const first = 'Invoice rounding uses half-even to two decimal places.'
  const later = 'Invoice rounding also applies to discounts.'
  const text = 'Invoice rounding ' + 'needs review before being approved '.repeat(25) + '.\n' +
    gap + first + '\n' + gap + later
  assert.equal(phrasePreview(text, 'invoice rounding'), '…' + first + '…')
})

test('phrase preview keeps original spelling and line breaks through normalization', () => {
  const sentence = 'The café\nＬＡＴＥＮＣＹ stays below 38 ms.'
  const result = phrasePreview(gap + sentence + '\n' + gap, 'café latency')
  assert.ok(result.includes(sentence))
  assert.ok(result.length <= 240 && result.isWellFormed())
})

test('phrase preview keeps a complete phrase within an oversized sentence', () => {
  const text = '😀'.repeat(160) + ' invoice rounding ' + 'requires review '.repeat(20) + '.'
  const result = phrasePreview(text, 'invoice rounding')
  assert.ok(result.includes('invoice rounding'))
  assert.ok(result.startsWith('…') && result.endsWith('…'))
  assert.ok(result.length <= 240 && result.isWellFormed())
})

test('phrase preview uses term coverage when the literal phrase cannot be displayed', () => {
  for (const separator of [' is discussed apart from ', ' '.repeat(250)]) {
    const text = 'The invoice' + separator + 'rounding was reviewed.\n' + gap
    assert.equal(phrasePreview(text, 'invoice rounding'), preview(text, 'invoice rounding'))
  }
  const text = 'Invoice is ready. Inspect rounding.\n' + gap + 'Preinvoice rounding needs review.'
  assert.equal(phrasePreview(text, 'invoice rounding'), preview(text, 'invoice rounding'))
})
