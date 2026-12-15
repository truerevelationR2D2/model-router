// The savings report, free of `$`: reads decision-file lines and works out
// what the main-session turns cost on the models they ran on, and what the
// same tokens would have cost on the model the session started each turn on.

import { missCost, UNKNOWN_CAUSE } from './misses'
import { costOf, familyOf } from './prices'
import type { Tokens } from './prices'

type ModelRow = { turns: number; cost: number }

type MissRow = { count: number; cost: number }

export type Summary = {
  files: number
  turns: number
  routedTurns: number
  actual: number
  baseline: number
  // Turns on a model with no known rate, left out of the money figures.
  unpriced: number
  byModel: Record<string, ModelRow>
  efforts: Record<string, number>
  // Turns that began on another model than the turn before, and what writing
  // the conversation again cost them beyond reading it from the cache.
  switchedTurns: number
  rewriteCost: number
  // Cache tokens written per turn when only the effort changed, and on turns
  // that changed nothing: a large gap would mean effort changes break the cache.
  effortOnlyTurns: number
  effortOnlyWrite: number
  steadyTurns: number
  steadyWrite: number
  // "asked -> ran on": subagents the router moved, with how many.
  moves: Record<string, number>
  // Requests that wrote the conversation again: the router's own model moves,
  // everything else, and each engine-named cause.
  routerMisses: MissRow
  otherMisses: MissRow
  missCauses: Record<string, MissRow>
}

type MissEntry = { causes: string[]; cost: number; byRouter: boolean }

// One line of a decision file, reduced to what the report counts.
type Entry =
  | {
      kind: 'turn'
      family: string
      effort: string
      routed: boolean
      actual?: number
      baseline?: number
      // 'model' or 'effort' when that changed since the turn before.
      change?: 'model' | 'effort'
      rewrite: number
      written: number
      misses: MissEntry[]
    }
  | { kind: 'move'; key: string }

const FILES_MAX = 60
const PERCENT = 100
const CENTS = 100
const DECIMALS = 2

export const emptySummary = (): Summary => ({
  files: 0,
  turns: 0,
  routedTurns: 0,
  actual: 0,
  baseline: 0,
  unpriced: 0,
  byModel: {},
  efforts: {},
  switchedTurns: 0,
  rewriteCost: 0,
  effortOnlyTurns: 0,
  effortOnlyWrite: 0,
  steadyTurns: 0,
  steadyWrite: 0,
  moves: {},
  routerMisses: { count: 0, cost: 0 },
  otherMisses: { count: 0, cost: 0 },
  missCauses: {},
})

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

const tokensOf = (line: Record<string, unknown>): Tokens => ({
  input: count(line.input),
  output: count(line.output),
  cacheRead: count(line.cacheRead),
  cacheWrite5m: count(line.cacheWrite5m),
  cacheWrite1h: count(line.cacheWrite1h),
})

const bump = (record: Record<string, number>, key: string): Record<string, number> => ({
  ...record,
  [key]: (record[key] ?? 0) + 1,
})

const addMiss = (row: MissRow | undefined, cost: number): MissRow => ({
  count: (row?.count ?? 0) + 1,
  cost: (row?.cost ?? 0) + cost,
})

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : []

// Whether the router caused this turn's model switch: it moved this turn off
// the session's model, or moved the last one and this one returns. A switch
// the person made (/model) or a fallback is not the router's. Lines written
// before 0.5.4 carry no such field and fall back to the routed flags.
const routerSwitched = (line: Record<string, unknown>): boolean =>
  line.switched === true &&
  (typeof line.routerSwitch === 'boolean' ? line.routerSwitch : line.routed === true || line.prevRouted === true)

// The misses a usage line carries. One is the router's when the router caused
// the switch and the engine blames the model change (or could not say).
function missesOf(line: Record<string, unknown>, model: string): MissEntry[] {
  if (!Array.isArray(line.misses)) return []
  const routerMoved = routerSwitched(line)

  return line.misses
    .filter((raw): raw is Record<string, unknown> => typeof raw === 'object' && raw !== null)
    .map(raw => {
      const causes = strings(raw.causes)
      const named = causes.length > 0 ? causes : [UNKNOWN_CAUSE]
      const blamesModel = named.includes('model_changed') || named.includes(UNKNOWN_CAUSE)

      return {
        causes: named,
        cost: missCost({ model: text(raw.model) ?? model, written5m: count(raw.written5m), written1h: count(raw.written1h) }),
        byRouter: routerMoved && blamesModel,
      }
    })
}

const changeOf = (line: Record<string, unknown>): 'model' | 'effort' | undefined => {
  if (line.switched === true) return 'model'

  return line.effortChanged === true ? 'effort' : undefined
}

// A usage line is a turn; a subagent line that names the model asked for and
// ran on another is a move. Anything else says nothing to the report.
function entryOf(line: Record<string, unknown>): Entry | undefined {
  if (line.kind === 'usage') {
    const model = text(line.model)
    if (model === undefined) return undefined
    const tokens = tokensOf(line)
    const written = tokens.cacheWrite5m + tokens.cacheWrite1h
    const change = changeOf(line)
    const misses = missesOf(line, model)
    // The rewrite is what the missed requests wrote; the turn's other writes
    // (new tool output) would have been written on any model. A line with no
    // recorded miss counts all of its writes, as before 0.5.0.
    const missed = Array.isArray(line.misses)
      ? line.misses
          .filter((raw): raw is Record<string, unknown> => typeof raw === 'object' && raw !== null)
          .reduce<{ m5: number; h1: number }>((sum, raw) => ({ m5: sum.m5 + count(raw.written5m), h1: sum.h1 + count(raw.written1h) }), { m5: 0, h1: 0 })
      : { m5: 0, h1: 0 }
    const known = missed.m5 + missed.h1 > 0
    const re5m = known ? Math.min(tokens.cacheWrite5m, missed.m5) : tokens.cacheWrite5m
    const re1h = known ? Math.min(tokens.cacheWrite1h, missed.h1) : tokens.cacheWrite1h
    const reread = {
      ...tokens,
      cacheRead: tokens.cacheRead + re5m + re1h,
      cacheWrite5m: tokens.cacheWrite5m - re5m,
      cacheWrite1h: tokens.cacheWrite1h - re1h,
    }
    const actual = costOf(tokens, model)
    const readOnly = costOf(reread, model)
    // On the starting model the conversation would have been read from its
    // cache, not written again, when the router made the switch. A switch the
    // person made would have rewritten it anyway, so its baseline keeps it.
    const baselineTokens = change === 'model' && routerSwitched(line) ? reread : tokens

    return {
      kind: 'turn',
      family: familyOf(model) ?? model,
      effort: text(line.effort) ?? 'default',
      routed: line.routed === true,
      actual,
      baseline: costOf(baselineTokens, text(line.baseline) ?? model),
      change,
      rewrite: change === 'model' && actual !== undefined && readOnly !== undefined ? actual - readOnly : 0,
      written,
      misses,
    }
  }
  // A generic spawn that named no model would have run on its parent's.
  const asked = text(line.asked) ?? text(line.parent)
  const ran = text(line.model)
  if (line.who !== 'subagent' || line.tier === 'kept' || asked === undefined || ran === undefined) return undefined
  const from = familyOf(asked) ?? asked
  const to = familyOf(ran) ?? ran
  // Staying on the family asked for is a decision, not a move.

  return from === to ? undefined : { kind: 'move', key: `${from} -> ${to}` }
}

function merge(summary: Summary, entry: Entry): Summary {
  if (entry.kind === 'move') return { ...summary, moves: bump(summary.moves, entry.key) }
  const row = summary.byModel[entry.family] ?? { turns: 0, cost: 0 }
  const priced = entry.actual !== undefined && entry.baseline !== undefined

  return {
    ...summary,
    turns: summary.turns + 1,
    routedTurns: summary.routedTurns + (entry.routed ? 1 : 0),
    actual: summary.actual + (priced ? (entry.actual ?? 0) : 0),
    baseline: summary.baseline + (priced ? (entry.baseline ?? 0) : 0),
    unpriced: summary.unpriced + (priced ? 0 : 1),
    byModel: {
      ...summary.byModel,
      [entry.family]: { turns: row.turns + 1, cost: row.cost + (priced ? (entry.actual ?? 0) : 0) },
    },
    efforts: bump(summary.efforts, entry.effort),
    switchedTurns: summary.switchedTurns + (entry.change === 'model' ? 1 : 0),
    rewriteCost: summary.rewriteCost + entry.rewrite,
    effortOnlyTurns: summary.effortOnlyTurns + (entry.change === 'effort' ? 1 : 0),
    effortOnlyWrite: summary.effortOnlyWrite + (entry.change === 'effort' ? entry.written : 0),
    steadyTurns: summary.steadyTurns + (entry.change === undefined ? 1 : 0),
    steadyWrite: summary.steadyWrite + (entry.change === undefined ? entry.written : 0),
    ...entry.misses.reduce(mergeMiss, {
      routerMisses: summary.routerMisses,
      otherMisses: summary.otherMisses,
      missCauses: summary.missCauses,
    }),
  }
}

type MissTotals = Pick<Summary, 'routerMisses' | 'otherMisses' | 'missCauses'>

function mergeMiss(totals: MissTotals, miss: MissEntry): MissTotals {
  return {
    routerMisses: miss.byRouter ? addMiss(totals.routerMisses, miss.cost) : totals.routerMisses,
    otherMisses: miss.byRouter ? totals.otherMisses : addMiss(totals.otherMisses, miss.cost),
    // A miss with several causes is split between them, so the rows add up
    // to the misses' total.
    missCauses: miss.causes.reduce(
      (causes, cause) => ({ ...causes, [cause]: addMiss(causes[cause], miss.cost / miss.causes.length) }),
      totals.missCauses,
    ),
  }
}

// A line that is not JSON (a torn write, a foreign line) is skipped.
function parseLine(raw: string): Record<string, unknown>[] {
  try {
    const parsed: unknown = JSON.parse(raw)

    return typeof parsed === 'object' && parsed !== null ? [parsed as Record<string, unknown>] : []
  } catch {
    return []
  }
}

// The summary of these decision files' texts.
export function summarize(texts: readonly string[]): Summary {
  return texts
    .flatMap(fileText => fileText.split('\n').filter(raw => raw.trim() !== ''))
    .flatMap(parseLine)
    .map(entryOf)
    .filter((entry): entry is Entry => entry !== undefined)
    .reduce(merge, { ...emptySummary(), files: texts.length })
}

// Newest by modification time: a file's name holds only its day and a random
// id, so names alone would order one day's sessions at random.
export const newestFiles = <T extends { name: string; mtimeMs?: number }>(entries: readonly T[]): T[] =>
  entries
    .filter(entry => entry.name.endsWith('.jsonl'))
    .sort((a, b) => (a.mtimeMs ?? 0) - (b.mtimeMs ?? 0) || a.name.localeCompare(b.name))
    .slice(-FILES_MAX)

const money = (dollars: number): string =>
  `${dollars < 0 ? '-' : ''}$${(Math.round(Math.abs(dollars) * CENTS) / CENTS).toFixed(DECIMALS)}`

const listOf = (record: Record<string, number>): string =>
  Object.entries(record)
    .sort((a, b) => b[1] - a[1])
    .map(([key, n]) => `${key} ${n}`)
    .join(', ')

export function renderReport(summary: Summary, scope: string): string {
  if (summary.turns === 0 && Object.keys(summary.moves).length === 0) {
    return `Savings report (${scope}): nothing to report yet. Turns are counted once they finish.`
  }
  const saved = summary.baseline - summary.actual
  const share = summary.baseline > 0 ? Math.round((saved / summary.baseline) * PERCENT) : 0
  const average = (total: number, turns: number): number => (turns === 0 ? 0 : Math.round(total / turns))
  const cache = [
    `Cache: ${summary.switchedTurns} turn(s) began on another model; rewriting the conversation cost about ${money(summary.rewriteCost)} more than reading it, and is already in the cost above.`,
    `Cache written per turn: ${average(summary.effortOnlyWrite, summary.effortOnlyTurns)} tokens after an effort-only change (${summary.effortOnlyTurns} turns), ${average(summary.steadyWrite, summary.steadyTurns)} on turns that changed nothing (${summary.steadyTurns}).`,
  ]
  const missCount = summary.routerMisses.count + summary.otherMisses.count
  const missLines =
    missCount === 0
      ? ['Cache misses: none recorded. Requests that write the conversation again are counted from version 0.5.0.']
      : [
          `Cache misses: ${missCount} request(s) wrote the conversation again. From the router's model moves: ${summary.routerMisses.count} (about ${money(summary.routerMisses.cost)}); from anything else: ${summary.otherMisses.count} (about ${money(summary.otherMisses.cost)}).`,
          `Miss causes as the engine names them (a request with several causes is shared between them): ${Object.entries(summary.missCauses)
            .sort((a, b) => b[1].cost - a[1].cost)
            .map(([cause, row]) => `${cause} ${row.count} (${money(row.cost)})`)
            .join(', ')}`,
        ]
  const moved = Object.keys(summary.moves).length > 0 ? [`Subagents moved: ${listOf(summary.moves)}`] : []
  const unpriced =
    summary.unpriced > 0
      ? [`${summary.unpriced} turn(s) on a model with no known price are left out of the money.`]
      : []

  return [
    `Savings report (${scope}; ${summary.files} decision file${summary.files === 1 ? '' : 's'})`,
    `Main-session turns: ${summary.turns} (${summary.routedTurns} routed)`,
    `Estimated cost: ${money(summary.actual)}; the same tokens on the session's own model: ${money(summary.baseline)}`,
    `Estimated saving: ${money(saved)} (${share}%)`,
    `By model: ${Object.entries(summary.byModel)
      .map(([model, row]) => `${model} ${row.turns} turns ${money(row.cost)}`)
      .join('; ')}`,
    `Effort sent: ${listOf(summary.efforts)}`,
    ...cache,
    ...missLines,
    ...moved,
    ...unpriced,
    'These are list-price estimates, not your bill; on a subscription nothing is billed per token.',
    'Counted: main-session turns only. Subagent tokens are not counted, only how many were moved.',
    'The saving is the model change alone. Effort cuts show up as fewer output tokens, which the comparison keeps, so they are not credited here.',
  ].join('\n')
}
