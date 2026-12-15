// List prices in US dollars per million tokens, for the savings report only.
// An estimate: Anthropic's price pages are the authority, and these rates
// change with each release, so they live in this one block.

import { isFamily } from './policy'

export type Family = 'haiku' | 'sonnet' | 'opus' | 'fable'

type Rate = { input: number; output: number; read: number }

const HAIKU_INPUT = 0.1
const HAIKU_OUTPUT = 0.5
const HAIKU_READ = 0.01
const SONNET_INPUT = 2
const SONNET_OUTPUT = 10
const SONNET_READ = 0.1
const OPUS_INPUT = 4
const OPUS_OUTPUT = 20
const OPUS_READ = 0.2
const FABLE_INPUT = 8
const FABLE_OUTPUT = 40
const FABLE_READ = 0.2

// A cache write costs this many times the input rate, by how long the entry
// lives. Claude Code writes one-hour entries; measured 2026-12-15 (cache-exp
// A1..A8). The cache guard prices moves from these same factors.
export const WRITE_FACTOR = { '5m': 1.25, '1h': 2 } as const
const TOKENS_PER_RATE = 1_000_000

export const RATES: Readonly<Record<Family, Rate>> = {
  haiku: { input: HAIKU_INPUT, output: HAIKU_OUTPUT, read: HAIKU_READ },
  sonnet: { input: SONNET_INPUT, output: SONNET_OUTPUT, read: SONNET_READ },
  opus: { input: OPUS_INPUT, output: OPUS_OUTPUT, read: OPUS_READ },
  fable: { input: FABLE_INPUT, output: FABLE_OUTPUT, read: FABLE_READ },
}

const FAMILIES: readonly Family[] = ['haiku', 'sonnet', 'opus', 'fable']

export type Tokens = {
  input: number
  output: number
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
}

export const familyOf = (model: string): Family | undefined =>
  FAMILIES.find(family => isFamily(model, family))

// Dollars for these tokens on `model`, or undefined for a model with no rate.
export function costOf(tokens: Tokens, model: string): number | undefined {
  const family = familyOf(model)
  if (family === undefined) return undefined
  const rate = RATES[family]
  const total =
    tokens.input * rate.input +
    tokens.output * rate.output +
    tokens.cacheRead * rate.read +
    tokens.cacheWrite5m * rate.input * WRITE_FACTOR['5m'] +
    tokens.cacheWrite1h * rate.input * WRITE_FACTOR['1h']

  return total / TOKENS_PER_RATE
}
