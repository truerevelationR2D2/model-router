// The cache check, free of `$`. A prompt cache belongs to one model, so
// moving a long conversation to a cheaper model makes its next request write
// the whole conversation again at the cache-write price. That one-off cost
// can be larger than what the cheaper model saves, so a move down is made
// only when the saving over the next few turns covers it, or when the cache
// is cold anyway and the rewrite would happen regardless.

import { familyOf, RATES, WRITE_FACTOR } from './prices'

// What a recent turn added, and how many model requests it made: each
// request of a tool-use loop reads the whole cached conversation again.
export type Recent = { output: number; fresh: number; requests?: number }

export type Guard = { stay: boolean; note?: string }

// Conversations smaller than this rewrite for next to nothing.
export const CACHE_GUARD_MIN_TOKENS = 20_000

// How many turns the cheaper model is expected to stay in use. The router
// moves down only after several lower-tier prompts, so a few is fair.
const HORIZON_TURNS = 3
const TOKENS_PER_RATE = 1_000_000
const CENTS = 100

// What a typical turn adds, until a real one has been seen.
const TYPICAL_TURN_TOKENS = 3_000
export const DEFAULT_RECENT: Recent = { output: TYPICAL_TURN_TOKENS, fresh: TYPICAL_TURN_TOKENS }

const DECIMALS = 2
const dollars = (amount: number): string => `$${(Math.round(amount * CENTS) / CENTS).toFixed(DECIMALS)}`

// `from` is the model the cache is on, `to` the model the router wants.
// Moves up, to a model with no known rate, from Fable, or from an unknown
// model are never held back: this check only guards moves made to save money.
export function cacheGuard(request: {
  from?: string
  to: string
  context?: number
  warm?: boolean
  recent?: Recent
  ttl?: '5m' | '1h'
  // Tokens of this conversation the target model still holds in its own cache
  // from earlier in the session: only the rest has to be written again.
  targetCached?: number
}): Guard {
  const { from, to, context, warm, recent = DEFAULT_RECENT, ttl = '5m', targetCached = 0 } = request
  const fromFamily = from === undefined ? undefined : familyOf(from)
  const toFamily = familyOf(to)
  if (fromFamily === undefined || toFamily === undefined || fromFamily === toFamily) return { stay: false }
  if (fromFamily === 'fable' || warm !== true || context === undefined) return { stay: false }
  if (context < CACHE_GUARD_MIN_TOKENS) return { stay: false }

  const was = RATES[fromFamily]
  const now = RATES[toFamily]
  if (now.output >= was.output) return { stay: false }

  const unwritten = Math.max(0, context - targetCached)
  const rewrite =
    (unwritten * now.input * WRITE_FACTOR[ttl] + targetCached * now.read - context * was.read) / TOKENS_PER_RATE
  const perTurn =
    (context * (was.read - now.read) * Math.max(1, recent.requests ?? 1) + recent.fresh * (was.input - now.input) + recent.output * (was.output - now.output)) /
    TOKENS_PER_RATE
  const saving = perTurn * HORIZON_TURNS
  if (saving >= rewrite) return { stay: false }

  return {
    stay: true,
    note: `stayed on ${fromFamily}: the cache holds ${context} tokens, a move to ${toFamily} would write ${unwritten} of them again for about ${dollars(rewrite)} and save about ${dollars(saving)} over ${HORIZON_TURNS} turns`,
  }
}
