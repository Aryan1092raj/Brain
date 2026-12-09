import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { getBrainDir, getLegacyConfigPath, getProjectConfigPath } from '../config/paths.js'
import { initKuzu, getKuzuClient } from '../graph/client.js'
import { KUZU_DDL } from '../graph/schema.js'
import { initSqlite, getDb } from '../memory/db.js'
import { SQLITE_DDL } from '../memory/schema.js'
import { scan } from './scan.js'

const LLM_GUIDE = `# Brain + LLM chat

Brain works without an API key. Indexing, the graph, status, diff impact, MCP data tools, and the dashboard stay local.

Chat and AI summaries are optional. Add ONE key to the project \`.env\` file (never commit it), then restart \`brain watch\`:

| Provider | Env var | Default model | Get a key |
|---|---|---|---|
| Groq | \`GROQ_API_KEY\` | \`llama-3.1-8b-instant\` | https://console.groq.com/keys |
| Gemini | \`GEMINI_API_KEY\` | \`gemini-flash-latest\` | https://aistudio.google.com/apikey |
| NVIDIA NIM | \`NVIDIA_API_KEY\` | \`meta/llama-3.1-8b-instruct\` | https://build.nvidia.com |
| Grok (xAI) | \`XAI_API_KEY\` | \`grok-4.3\` | https://console.x.ai |

If several keys are set, the first one in the table wins. Force one with \`BRAIN_LLM_PROVIDER=groq|gemini|nvidia|grok\`.

Optional overrides:

\`\`\`dotenv
BRAIN_LLM_MODEL=
BRAIN_LLM_BASE_URL=   # e.g. a self-hosted NIM: http://localhost:8000/v1
BRAIN_LLM_RPM=
BRAIN_LLM_TPM=
BRAIN_LLM_RPD=
\`\`\`

Brain keeps one usage ledger per provider in \`~/.config/brain/\` so multiple project dashboards share the same conservative request/token budget and respect 429 retry windows. Defaults are conservative free-tier guards; raise them if your plan allows more.
`

export async function init(cwd: string): Promise<void> {
  const brainDir = getBrainDir(cwd)

  await fs.mkdir(path.join(brainDir, 'graph'), { recursive: true })
  await fs.mkdir(path.join(brainDir, 'logs'), { recursive: true })
  await fs.writeFile(path.join(brainDir, 'README.md'), LLM_GUIDE, 'utf8')

  const configPath = getProjectConfigPath(cwd)
  try {
    await fs.access(configPath)
    console.info('[brain] .brain/config.json already exists — keeping it')
  } catch {
    let config: unknown
    try {
      config = JSON.parse(await fs.readFile(getLegacyConfigPath(cwd), 'utf8'))
      console.info('[brain] migrating legacy brain.config.json into .brain/config.json')
    } catch {
      config = {
        repos: [{
          name: path.basename(path.resolve(cwd)),
          path: path.resolve(cwd),
          remote: '',
          webhookSecret: crypto.randomUUID(),
          languages: ['typescript', 'javascript', 'python'],
          branch: 'main',
        }],
        port: 3747,
        logLevel: 'info',
      }
    }
    await fs.writeFile(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8')
    console.info('[brain] created .brain/config.json')
  }

  initKuzu(brainDir)
  const db = getKuzuClient()
  for (const ddl of KUZU_DDL) {
    await db.run(ddl)
  }
  console.info('[brain] Kuzu schema initialised')

  initSqlite(brainDir)
  const sqliteDb = getDb()
  for (const stmt of SQLITE_DDL.split(';').filter(s => s.trim())) {
    sqliteDb.exec(stmt)
  }
  console.info('[brain] SQLite schema initialised')

  console.info('[brain] indexing project...')
  await scan(cwd, ['--quiet'])
  console.info('[brain] init complete — run: brain watch for the dashboard')
}
