import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { getLlmBaseUrl, getLlmModel, getLlmStatus, getProvider, hasLlmApiKey, reserveLlmRequest, LlmUnavailableError } from './llm.js'

const VARS = [
  'BRAIN_LLM_PROVIDER', 'BRAIN_LLM_MODEL', 'BRAIN_LLM_BASE_URL', 'BRAIN_USAGE_PATH',
  'GROQ_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'NVIDIA_API_KEY', 'NIM_API_KEY', 'XAI_API_KEY', 'GROK_API_KEY',
]
const saved = VARS.map(name => process.env[name])
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'brain-llm-'))

try {
  for (const name of VARS) delete process.env[name]
  process.env.BRAIN_USAGE_PATH = path.join(tmpDir, 'llm-usage.json')

  assert.equal(hasLlmApiKey(), false)
  await assert.rejects(reserveLlmRequest(100), LlmUnavailableError)

  process.env.GROQ_API_KEY = 'k'
  assert.equal(getProvider(), 'groq')
  await reserveLlmRequest(100)
  const status = await getLlmStatus()
  assert.equal(status.configured, true)
  assert.equal(status.requestsToday, 1)
  assert.equal(status.requestsRemainingMinute, 29)
  delete process.env.GROQ_API_KEY

  process.env.GEMINI_API_KEY = 'k'
  assert.equal(getProvider(), 'gemini')
  assert.match(getLlmBaseUrl(), /generativelanguage\.googleapis\.com/)
  delete process.env.GEMINI_API_KEY

  process.env.NVIDIA_API_KEY = 'k'
  assert.equal(getProvider(), 'nvidia')
  assert.equal(getLlmBaseUrl(), 'https://integrate.api.nvidia.com/v1')
  process.env.BRAIN_LLM_BASE_URL = 'http://localhost:8000/v1'
  assert.equal(getLlmBaseUrl(), 'http://localhost:8000/v1')
  delete process.env.BRAIN_LLM_BASE_URL
  delete process.env.NVIDIA_API_KEY

  process.env.GROK_API_KEY = 'k'
  assert.equal(getProvider(), 'grok')
  assert.equal(getLlmBaseUrl(), 'https://api.x.ai/v1')
  process.env.BRAIN_LLM_MODEL = 'custom'
  assert.equal(getLlmModel(), 'custom')
  delete process.env.BRAIN_LLM_MODEL

  // Explicit provider wins and ledgers are separate per provider.
  process.env.XAI_API_KEY = 'k'
  process.env.GROQ_API_KEY = 'k'
  process.env.BRAIN_LLM_PROVIDER = 'xai'
  assert.equal(getProvider(), 'grok')
  assert.equal((await getLlmStatus()).requestsToday, 0)
  process.env.BRAIN_LLM_PROVIDER = 'bogus'
  assert.throws(() => getProvider(), /Unknown BRAIN_LLM_PROVIDER/)
} finally {
  VARS.forEach((name, i) => {
    if (saved[i] === undefined) delete process.env[name]
    else process.env[name] = saved[i]
  })
  await fs.rm(tmpDir, { recursive: true, force: true })
}
