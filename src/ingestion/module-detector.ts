import { getKuzuClient } from '../graph/client.js'

function moduleOf(filePath: string): string | null {
  const parts = filePath.split('/')
  if (parts.length < 2) return null
  return parts[0] === 'src' && parts.length > 2 ? parts[1] : parts[0]
}

export async function detectModules(repo: string): Promise<void> {
  const db = getKuzuClient()

  // One query for every symbol, grouped in memory, then one batched write per module
  // (instead of a MATCH per file and a MERGE per symbol).
  const symbols = await db.query<{ fqn: string; file: string }>(`
    MATCH (s:Symbol {repo: $repo})
    RETURN s.fqn AS fqn, s.file AS file
  `, { repo })

  const modules = new Map<string, string[]>()
  for (const { fqn, file } of symbols) {
    const name = moduleOf(file)
    if (!name) continue
    const list = modules.get(name)
    if (list) list.push(fqn)
    else modules.set(name, [fqn])
  }

  const CHUNK = 500
  for (const [name, fqns] of modules) {
    await db.run(`MERGE (m:Module {name: $name, repo: $repo})`, { name, repo }).catch(() => {})
    for (let i = 0; i < fqns.length; i += CHUNK) {
      await db.run(`
        MATCH (m:Module {name: $name, repo: $repo})
        UNWIND $fqns AS fqn
        MATCH (s:Symbol {fqn: fqn})
        MERGE (s)-[:BelongsTo]->(m)
      `, { fqns: fqns.slice(i, i + CHUNK), name, repo }).catch(err => {
        console.warn('[brain] module link failed:', err instanceof Error ? err.message : err)
      })
    }
  }
}
