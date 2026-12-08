import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { closeKuzu, getKuzuClient, initKuzu } from '../graph/client.js'
import { initGraphSchema } from '../graph/schema.js'
import { applySymbolDelta } from '../graph/writer.js'
import { detectModules } from './module-detector.js'

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'brain-modules-'))

try {
  initKuzu(tmpDir)
  await initGraphSchema()

  const sym = (name: string) => ({ name, kind: 'function' as const, lineStart: 1, lineEnd: 2, isExported: true, calls: [] })
  const delta = (file: string, names: string[]) => ({
    file, language: 'typescript', added: names.map(sym), removed: [], modified: [], importsAdded: [], importsRemoved: [],
  })
  await applySymbolDelta('r', 'sha1', [delta('src/a/x.ts', ['f', 'g']), delta('src/b/y.ts', ['h']), delta('top.ts', ['t'])], new Date())

  // Re-running must be idempotent, and a param the query does not use must not break it.
  await detectModules('r')
  await detectModules('r')

  const db = getKuzuClient()
  const rows = await db.query<{ m: string; n: number }>(
    `MATCH (s:Symbol)-[:BelongsTo]->(m:Module) RETURN m.name AS m, count(s) AS n ORDER BY m`,
  )
  assert.deepEqual(rows.map(r => [r.m, Number(r.n)]), [['a', 2], ['b', 1]])
  assert.deepEqual(await db.query(`RETURN 1 AS one`, { unused: 'x' }), [{ one: 1 }])
} finally {
  await closeKuzu()
  await fs.rm(tmpDir, { recursive: true, force: true })
}
