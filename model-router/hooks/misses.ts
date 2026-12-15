// Prompt-cache misses, free of `$`. A miss heals on the next request, so a
// reading of the cache now never shows one; each request's own usage does.
// The engine names the likely causes (`promptCache.lastMissCauses`), which
// the router reads right after the request that missed.

import { costOf } from './prices'

export type Miss = {
  model: string
  written5m: number
  written1h: number
  // The engine's words: model_changed, ttl_expired_1h, messages_rewritten...
  causes: string[]
}

export type StepUsage = {
  model: string
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  ephemeral_1h_input_tokens?: number
}

// A write this large with little read beside it is the conversation written
// again, not the turn's new part. 20,000 tokens is about a third of a fresh
// session's system prompt and tools, well above one turn's growth.
export const MISS_MIN_WRITE = 20_000
// "Little read": under a tenth of what was written.
export const MISS_READ_SHARE = 0.1

export const UNKNOWN_CAUSE = 'unknown'

export function missOf(usage: StepUsage, causes: readonly string[] | undefined): Miss | undefined {
  const written = usage.cache_creation_input_tokens
  const isMiss = written >= MISS_MIN_WRITE && usage.cache_read_input_tokens < written * MISS_READ_SHARE
  if (!isMiss) return undefined
  const hour = Math.min(written, usage.ephemeral_1h_input_tokens ?? 0)

  return {
    model: usage.model,
    written5m: written - hour,
    written1h: hour,
    causes: causes !== undefined && causes.length > 0 ? [...causes] : [UNKNOWN_CAUSE],
  }
}

const NONE = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }

// What writing these tokens cost beyond reading them from a warm cache; 0 for
// a model with no known price.
export function missCost(miss: Pick<Miss, 'model' | 'written5m' | 'written1h'>): number {
  const written = costOf({ ...NONE, cacheWrite5m: miss.written5m, cacheWrite1h: miss.written1h }, miss.model)
  const read = costOf({ ...NONE, cacheRead: miss.written5m + miss.written1h }, miss.model)

  return written === undefined || read === undefined ? 0 : written - read
}
