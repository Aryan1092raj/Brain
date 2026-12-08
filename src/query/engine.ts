import OpenAI from 'openai'
import { estimateTokens, getLlmApiKey, getLlmBaseUrl, getLlmModel, hasLlmApiKey, recordLlmRateLimit, reserveLlmRequest, LlmRateLimitError, LlmUnavailableError } from './llm.js'

let _client: { key: string; baseURL: string; client: OpenAI } | null = null

export function getClient(): OpenAI {
  const apiKey = getLlmApiKey()
  if (!apiKey) throw new LlmUnavailableError()
  const baseURL = getLlmBaseUrl()
  if (!_client || _client.key !== apiKey || _client.baseURL !== baseURL) {
    _client = { key: apiKey, baseURL, client: new OpenAI({ apiKey, baseURL, maxRetries: 0 }) }
  }
  return _client.client
}

export function getModel(): string {
  return getLlmModel()
}

export function hasLlmAccess(): boolean {
  return hasLlmApiKey()
}

export interface QueryOptions {
  stream?: boolean
  temperature?: number
  maxTokens?: number
}

export async function* streamQuery(
  system: string,
  user: string,
  opts: QueryOptions = {}
): AsyncGenerator<string> {
  const maxTokens = opts.maxTokens ?? 700
  await reserveLlmRequest(estimateTokens(system, user, maxTokens))
  let stream
  try {
    stream = await getClient().chat.completions.create({
      model: getModel(),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: opts.temperature ?? 0.7,
      max_tokens: maxTokens,
      stream: true,
    })
  } catch (error) {
    const retryAt = await recordLlmRateLimit(error)
    if (retryAt) throw new LlmRateLimitError(retryAt)
    throw error
  }

  for await (const chunk of stream) {
    const content = chunk.choices[0]?.delta?.content
    if (content) yield content
  }
}

export async function query(
  system: string,
  user: string,
  opts: QueryOptions = {}
): Promise<string> {
  const maxTokens = opts.maxTokens ?? 700
  await reserveLlmRequest(estimateTokens(system, user, maxTokens))
  let response
  try {
    response = await getClient().chat.completions.create({
      model: getModel(),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: opts.temperature ?? 0.7,
      max_tokens: maxTokens,
      stream: false,
    })
  } catch (error) {
    const retryAt = await recordLlmRateLimit(error)
    if (retryAt) throw new LlmRateLimitError(retryAt)
    throw error
  }

  return response.choices[0]?.message?.content ?? ''
}
