/** Validate strict, partial, identifier and blocked-execution paths through registered tools. */
import assert from 'node:assert/strict'
import { readFile, writeFile, rename } from 'node:fs/promises'
import path from 'node:path'
export const inject = ['appReady', 'tools']
export function apply(ctx) {
  ctx.effect(() => {
    let pending
    const stop = ctx.appReady.onReady(() => {
      pending = (async () => {
        const root = process.env.DSH_SCALE_PROFILE_ROOT, tool = ctx.tools.get('personal_agent')
        assert(tool)
        const queries = JSON.parse(await readFile(path.join(root, 'profile-queries.json'), 'utf8'))
        let call = 0
        const request = args => tool.execute(args, { signal: AbortSignal.timeout(30000), callId: `r027-registered-${++call}` })
        assert((await request({ action: 'health' })).ok)
        const results = []
        for (const { expectedId, expectedExtent, expectedTerms, expectedContent, ...args } of queries) {
          const value = await request(args), discovery = ['route', 'execute'].includes(args.action)
          const rows = discovery ? value.coverage.supplementary : args.action === 'memory_search' ? value.experiences : value.supplementary
          assert.equal(rows[0]?.id, expectedId)
          assert.equal(rows[0]?.match?.extent, expectedExtent)
          assert.deepEqual(rows[0]?.matchedTerms, expectedTerms.map(term => term.toLocaleLowerCase()))
          assert.deepEqual(rows[0]?.contextRead, { action: 'memory_get', evidenceId: rows[0].evidenceId,
            contextLimit: 6, projectId: args.projectId })
          const context = await request(rows[0].contextRead)
          assert.equal(typeof context.content, 'string')
          assert(Array.isArray(context.surrounding))
          if (discovery) {
            assert(value.blocked)
            assert.equal(value.code, 'EXECUTION_TARGET_NOT_FOUND')
            assert.equal(value.target, null)
          }
          const read = await request(rows[0].next)
          assert(read.content.includes(expectedContent))
          results.push({ args, value, read })
        }
        await writeFile(path.join(root, 'profile-ready.tmp'), JSON.stringify({ ok: true, rawPartialVerified: true, results }) + '\n')
        await rename(path.join(root, 'profile-ready.tmp'), path.join(root, 'profile-ready.json'))
      })().catch(error => writeFile(path.join(process.env.DSH_SCALE_PROFILE_ROOT, 'profile-failure.json'), JSON.stringify({ message: error.message, stack: error.stack }) + '\n'))
    })
    return async () => { stop(); await pending }
  })
}
