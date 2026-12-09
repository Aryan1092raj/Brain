import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export type LlmProvider = 'groq' | 'gemini' | 'nvidia' | 'grok'

interface Limits { rpm: number; tpm: number; rpd: number }

interface ProviderSpec {
  label: string
  baseURL: string
  keyEnv: string[]
  defaultModel: string
  keyUrl: string
  limits: Limits
}

// All four expose OpenAI-compatible chat completions, so one client covers them.
// Limits are conservative free-tier guards; override with BRAIN_LLM_RPM/TPM/RPD.
export const PROVIDERS: Record<LlmProvider, ProviderSpec> = {
  groq: {
    label: 'Groq',
    baseURL: 'https://api.groq.com/openai/v1',
    keyEnv: ['GROQ_API_KEY'],
    defaultModel: 'llama-3.1-8b-instant',
    keyUrl: 'https://console.groq.com/keys',
    limits: { rpm: 30, tpm: 6_000, rpd: 14_400 },
  },
  gemini: {
    label: 'Gemini',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    keyEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    defaultModel: 'gemini-flash-latest',
    keyUrl: 'https://aistudio.google.com/apikey',
    limits: { rpm: 10, tpm: 200_000, rpd: 250 },
  },
  nvidia: {
    label: 'NVIDIA NIM',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    keyEnv: ['NVIDIA_API_KEY', 'NIM_API_KEY'],
    defaultModel: 'meta/llama-3.1-8b-instruct',
    keyUrl: 'https://build.nvidia.com',
    limits: { rpm: 40, tpm: 100_000, rpd: 5_000 },
  },
  grok: {
    label: 'Grok (xAI)',
    baseURL: 'https://api.x.ai/v1',
    keyEnv: ['XAI_API_KEY', 'GROK_API_KEY'],
    defaultModel: 'grok-4.3',
    keyUrl: 'https://console.x.ai',
    limits: { rpm: 60, tpm: 100_000, rpd: 10_000 },
  },
}

const PROVIDER_ORDER = Object.keys(PROVIDERS) as LlmProvider[]

function readKey(provider: LlmProvider): string | undefined {
  for (const name of PROVIDERS[provider].keyEnv) {
    const value = process.env[name]?.trim()
    if (value) return value
  }
  return undefined
}

/** BRAIN_LLM_PROVIDER wins; otherwise the first provider that has a key. */
export function getProvider(): LlmProvider {
  const explicit = process.env.BRAIN_LLM_PROVIDER?.trim().toLowerCase()
  if (explicit) {
    const alias = explicit === 'xai' ? 'grok' : explicit === 'nim' ? 'nvidia' : explicit
    if (alias in PROVIDERS) return alias as LlmProvider
    throw new Error(`Unknown BRAIN_LLM_PROVIDER "${explicit}". Use one of: ${PROVIDER_ORDER.join(', ')}.`)
  }
  return PROVIDER_ORDER.find(p => readKey(p)) ?? 'groq'
}

export function getLlmApiKey(): string | undefined {
  return readKey(getProvider())
}

export function hasLlmApiKey(): boolean {
  return Boolean(getLlmApiKey())
}

export function getLlmBaseUrl(): string {
  return process.env.BRAIN_LLM_BASE_URL?.trim() || PROVIDERS[getProvider()].baseURL
}

export function getLlmModel(): string {
  return process.env.BRAIN_LLM_MODEL?.trim() || PROVIDERS[getProvider()].defaultModel
}

export function missingKeyHelp(): string {
  const spec = PROVIDERS[getProvider()]
  const all = PROVIDER_ORDER.map(p => PROVIDERS[p].keyEnv[0]).join(', ')
  return `Set one of ${all} (current provider: ${spec.label}, key from ${spec.keyUrl}) in the project .env, then restart Brain.`
}

interface UsageEntry {
  at: number
  tokens: number
}

interface UsageState {
  dateUtc: string
  requests: number
  entries: UsageEntry[]
  blockedUntil: number
  limits: Limits
}

export interface LlmStatus {
  configured: boolean
  provider: LlmProvider
  model: string
  limits: Limits
  requestsToday: number
  requestsRemainingToday: number
  requestsRemainingMinute: number
  tokensRemainingMinute: number
  blockedUntil: string | null
}

export class LlmUnavailableError extends Error {
  code = 'LLM_API_KEY_MISSING' as const

  constructor() {
    super(`Chat is disabled because no LLM API key is set. ${missingKeyHelp()}`)
    this.name = 'LlmUnavailableError'
  }
}

export class LlmRateLimitError extends Error {
  code = 'LLM_RATE_LIMITED' as const
  retryAt: number

  constructor(retryAt: number, message = 'LLM rate limit reached') {
    super(`${message}. Try again ${new Date(retryAt).toISOString()}.`)
    this.name = 'LlmRateLimitError'
    this.retryAt = retryAt
  }
}

function getUsagePath(): string {
  const base = process.env.BRAIN_USAGE_PATH?.trim()
    || path.join(os.homedir(), '.config', 'brain', 'llm-usage.json')
  const ext = path.extname(base)
  return `${base.slice(0, base.length - ext.length)}-${getProvider()}${ext}`
}

function utcDate(): string {
  return new Date().toISOString().slice(0, 10)
}

function numericEnv(names: string[], fallback: number): number {
  for (const name of names) {
    const value = Number(process.env[name])
    if (Number.isFinite(value) && value > 0) return value
  }
  return fallback
}

// BRAIN_GROQ_* predate multi-provider support and only apply to Groq.
const legacy = (suffix: string) => getProvider() === 'groq' ? [`BRAIN_GROQ_${suffix}`] : []

function configuredLimits(): Limits {
  const defaults = PROVIDERS[getProvider()].limits
  return {
    rpm: numericEnv(['BRAIN_LLM_RPM', ...legacy('RPM')], defaults.rpm),
    tpm: numericEnv(['BRAIN_LLM_TPM', ...legacy('TPM')], defaults.tpm),
    rpd: numericEnv(['BRAIN_LLM_RPD', ...legacy('RPD')], defaults.rpd),
  }
}

function emptyState(): UsageState {
  return { dateUtc: utcDate(), requests: 0, entries: [], blockedUntil: 0, limits: configuredLimits() }
}

async function readState(): Promise<UsageState> {
  try {
    const parsed = JSON.parse(await fs.readFile(getUsagePath(), 'utf8')) as Partial<UsageState>
    const state = { ...emptyState(), ...parsed }
    if (state.dateUtc !== utcDate()) {
      state.dateUtc = utcDate()
      state.requests = 0
      state.entries = []
      state.blockedUntil = 0
    }
    state.entries = state.entries.filter(entry => entry.at >= Date.now() - 60_000)
    state.limits = configuredLimits()
    return state
  } catch {
    return emptyState()
  }
}

async function writeState(state: UsageState): Promise<void> {
  await fs.mkdir(path.dirname(getUsagePath()), { recursive: true })
  await fs.writeFile(getUsagePath(), JSON.stringify(state, null, 2), 'utf8')
}

let stateLock: Promise<void> = Promise.resolve()

async function withState<T>(fn: (state: UsageState) => Promise<T>): Promise<T> {
  const previous = stateLock
  let release!: () => void
  stateLock = new Promise<void>(resolve => { release = resolve })
  await previous
  try {
    const state = await readState()
    const result = await fn(state)
    await writeState(state)
    return result
  } finally {
    release()
  }
}

function resetAtFromHeader(value: string | null): number | null {
  if (!value) return null
  const match = value.match(/([\d.]+)\s*([a-z]+)/i)
  if (!match) return null
  const amount = Number(match[1])
  const unit = match[2].toLowerCase()
  const multiplier = unit.startsWith('ms') ? 1 : unit.startsWith('s') ? 1_000 : unit.startsWith('m') ? 60_000 : unit.startsWith('h') ? 3_600_000 : 1
  return Date.now() + amount * multiplier
}

export async function reserveLlmRequest(estimatedTokens: number): Promise<void> {
  if (!hasLlmApiKey()) throw new LlmUnavailableError()

  await withState(async state => {
    const now = Date.now()
    if (state.blockedUntil > now) throw new LlmRateLimitError(state.blockedUntil)

    const minuteTokens = state.entries.reduce((sum, entry) => sum + entry.tokens, 0)
    const safeRpm = Math.max(1, state.limits.rpm - 1)
    const safeTpm = Math.max(1, state.limits.tpm - 250)
    const safeRpd = Math.max(1, state.limits.rpd - 1)
    if (state.entries.length >= safeRpm) {
      throw new LlmRateLimitError(state.entries[0].at + 60_000)
    }
    if (minuteTokens + estimatedTokens > safeTpm) {
      throw new LlmRateLimitError(state.entries[0]?.at + 60_000 || now + 60_000, 'Local token budget reached')
    }
    if (state.requests >= safeRpd) {
      const tomorrow = new Date(`${state.dateUtc}T00:00:00.000Z`).getTime() + 86_400_000
      throw new LlmRateLimitError(tomorrow, 'Local daily request budget reached')
    }

    state.requests += 1
    state.entries.push({ at: now, tokens: estimatedTokens })
  })
}

export async function recordLlmRateLimit(error: unknown): Promise<number | null> {
  const candidate = error as { status?: number; headers?: Headers }
  if (candidate?.status !== 429) return null
  const retryAt = resetAtFromHeader(candidate.headers?.get('retry-after') ?? null)
    ?? resetAtFromHeader(candidate.headers?.get('x-ratelimit-reset-tokens') ?? null)
    ?? Date.now() + 60_000
  await withState(async state => {
    state.blockedUntil = Math.max(state.blockedUntil, retryAt)
  })
  return retryAt
}

export async function getLlmStatus(): Promise<LlmStatus> {
  const state = await readState()
  const minuteTokens = state.entries.reduce((sum, entry) => sum + entry.tokens, 0)
  return {
    configured: hasLlmApiKey(),
    provider: getProvider(),
    model: getLlmModel(),
    limits: state.limits,
    requestsToday: state.requests,
    requestsRemainingToday: Math.max(0, state.limits.rpd - state.requests),
    requestsRemainingMinute: Math.max(0, state.limits.rpm - state.entries.length),
    tokensRemainingMinute: Math.max(0, state.limits.tpm - minuteTokens),
    blockedUntil: state.blockedUntil > Date.now() ? new Date(state.blockedUntil).toISOString() : null,
  }
}

export function estimateTokens(system: string, user: string, maxTokens: number): number {
  return Math.max(1, Math.ceil((system.length + user.length) / 4) + maxTokens)
}
