// Effort routing, free of `$`: how hard a turn should think, given its tier
// and the level the session already carries. The router moves the level only
// where the task clearly calls for it. The caps never raise a lower level;
// critical work is the one exception, floored at high whatever was set.

import type { Tier } from './policy'

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

const LEVELS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

const rank = (level: Effort): number => LEVELS.indexOf(level)

export const isEffort = (value: unknown): value is Effort =>
  typeof value === 'string' && (LEVELS as readonly string[]).includes(value)

// quick and standard work is capped: a session set to high or max does not
// need that to answer a one-line question. Critical work is floored at high.
// Code work keeps the session's own level.
const RULES: Readonly<Record<Tier, { kind: 'cap' | 'floor' | 'keep'; level: Effort }>> = {
  quick: { kind: 'cap', level: 'low' },
  standard: { kind: 'cap', level: 'medium' },
  code: { kind: 'keep', level: 'medium' },
  critical: { kind: 'floor', level: 'high' },
}

// A person who asks for deep thinking in the prompt gets it: routing leaves
// the level alone for such a turn. Matches "ultrathink on this" and "think
// harder about the schema"; rejects "think of a name" and "a quick question".
// Try it: https://regex101.com/?regex=%5Cbultra%5Cs%3Fthink%5Cb%7C%5Cbthink%5Cs%2B(hard%7Charder%7Cdeeply%7Ccarefully)%5Cb%7C%5Cbmaxthink%5Cb%7C%5Cbhighthink%5Cb&flags=i
const ASKS_DEEP = /\bultra\s?think\b|\bthink\s+(hard|harder|deeply|carefully)\b|\bmaxthink\b|\bhighthink\b/i

export const asksForDeepThought = (text: string): boolean => ASKS_DEEP.test(text)

// The level to send instead of `current`, or undefined to leave it. A number
// (an integer budget) or a missing level (a model without effort) is left alone.
export function effortFor(tier: Tier, current: unknown): Effort | undefined {
  if (!isEffort(current)) return undefined
  const rule = RULES[tier]
  if (rule.kind === 'cap' && rank(current) > rank(rule.level)) return rule.level
  if (rule.kind === 'floor' && rank(current) < rank(rule.level)) return rule.level

  return undefined
}
