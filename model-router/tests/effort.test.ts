import { expect, test } from 'claude-code/testing'

import { cacheGuard } from '../hooks/cache'
import { asksForDeepThought, effortFor } from '../hooks/effort'
import { costOf } from '../hooks/prices'
import { renderReport, summarize } from '../hooks/report'
import { complete, engine, logLines, openTurn, REFACTOR, start, step, submit, THREAT, turn, world } from './kit'

test('quick work is capped at low and standard at medium, never raised', () => {
  expect(effortFor('quick', 'high')).toBe('low')
  expect(effortFor('quick', 'low')).toBeUndefined()
  expect(effortFor('standard', 'max')).toBe('medium')
  expect(effortFor('standard', 'medium')).toBeUndefined()
  expect(effortFor('standard', 'low')).toBeUndefined()
})

test('code work keeps the session level and critical work is raised to high', () => {
  expect(effortFor('code', 'max')).toBeUndefined()
  expect(effortFor('code', 'low')).toBeUndefined()
  expect(effortFor('critical', 'medium')).toBe('high')
  expect(effortFor('critical', 'xhigh')).toBeUndefined()
})

test('a number or a missing level is left alone', () => {
  expect(effortFor('quick', 12_000)).toBeUndefined()
  expect(effortFor('critical', undefined)).toBeUndefined()
})

test('a prompt that asks for deep thinking is recognised', () => {
  expect(asksForDeepThought('ultrathink about the schema')).toBe(true)
  expect(asksForDeepThought('please think harder on this')).toBe(true)
  expect(asksForDeepThought('think of a name for it')).toBe(false)
})

test('costs follow the list rates, with cache writes priced above input', () => {
  const cost = costOf({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }, 'claude-opus-5-5')
  expect(Math.round((cost ?? 0) * 1e4)).toBe(60_000)
  const write = costOf({ input: 0, output: 0, cacheRead: 0, cacheWrite5m: 1_000_000, cacheWrite1h: 1_000_000 }, 'claude-sonnet-5-5')
  expect(Math.round((write ?? 0) * 1e4)).toBe(65_000)
  expect(costOf({ input: 1, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }, 'gpt-x')).toBeUndefined()
})

test('a quick turn in a high-effort session is sent at low effort on Haiku', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await submit($, 'thanks')
  await $.turn.start({ text: 'thanks', turnId: 'T1' } as never)
  await step($, 'T1', 0, 'claude-opus-5-5', 'high')
  expect(w.seen).toEqual(['haiku'])
  expect(w.efforts).toEqual(['low'])
})

test('a code turn keeps the session effort', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await submit($, REFACTOR)
  await $.turn.start({ text: REFACTOR, turnId: 'T1' } as never)
  await step($, 'T1', 0, 'claude-opus-5-5', 'xhigh')
  expect(w.efforts).toEqual(['xhigh'])
})

test('a prompt that asks for deep thought keeps its level', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)
  await submit($, 'ultrathink: thanks')
  await $.turn.start({ text: 'ultrathink: thanks', turnId: 'T1' } as never)
  await step($, 'T1', 0, 'claude-opus-5-5', 'max')
  expect(w.efforts).toEqual(['max'])
})

test('a critical turn is raised to high effort', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await submit($, THREAT)
  await $.turn.start({ text: THREAT, turnId: 'T1' } as never)
  await step($, 'T1', 0, 'claude-opus-5-5', 'medium')
  expect(w.seen).toEqual(['fable'])
  expect(w.efforts).toEqual(['high'])
})

test('a finished turn writes a usage line with the model it ran on and the one it started on', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await submit($, 'thanks')
  await $.turn.start({ text: 'thanks', turnId: 'T1' } as never)
  await step($, 'T1', 0, 'claude-opus-5-5', 'high')
  await complete($, 'T1', 'claude-haiku-5-5')
  const usage = logLines(w).find(line => line.kind === 'usage')
  expect(usage).toMatchObject({ model: 'claude-haiku-5-5', baseline: 'claude-opus-5-5', routed: true, effort: 'low', input: 1_000_000 })
})

test('the report prices the same tokens on the starting model and shows the saving', () => {
  const lines = [
    { kind: 'usage', model: 'claude-haiku-5-5', baseline: 'claude-opus-5-5', routed: true, effort: 'low', input: 1_000_000, output: 100_000 },
    { kind: 'usage', model: 'claude-opus-5-5', baseline: 'claude-opus-5-5', routed: false, input: 1_000_000, output: 100_000 },
    { who: 'subagent', tier: 'standard', model: 'sonnet', asked: 'opus', reason: 'x' },
    { who: 'subagent', tier: 'kept', model: 'opus', asked: 'opus', reason: 'x' },
  ].map(line => JSON.stringify(line)).join('\n')
  const summary = summarize([lines, 'not json'])
  expect(summary.turns).toBe(2)
  expect(summary.routedTurns).toBe(1)
  expect(summary.moves).toEqual({ 'opus -> sonnet': 1 })
  expect(Math.round((summary.baseline - summary.actual) * 1e4)).toBe(58_500)
  const text = renderReport(summary, 'this session')
  expect(text).toMatch(/Estimated saving: \$5\.85/)
  expect(text).toMatch(/Subagents moved: opus -> sonnet 1/)
})

test('/router report reads this session', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await submit($, 'thanks')
  await $.turn.start({ text: 'thanks', turnId: 'T1' } as never)
  await step($, 'T1', 0, 'claude-opus-5-5', 'high')
  await complete($, 'T1', 'claude-haiku-5-5')
  await turn($, 'T2', 'unrouted notification')
  const { text } = await $.command.run({
    command: 'router',
    args: 'report',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  expect(text).toMatch(/Main-session turns: 1 \(1 routed\)/)
  expect(text).toMatch(/Estimated saving: \$5\.85/)
  void openTurn
})

test('a long warm conversation is not moved to a cheaper model when the rewrite costs more than it saves', () => {
  const big = { from: 'claude-opus-5-5', to: 'sonnet', context: 200_000, warm: true }
  expect(cacheGuard(big).stay).toBe(true)
  expect(cacheGuard(big).note).toMatch(/for about \$0\.46/)
  // Small conversations, cold caches, moves up and moves off Fable are never held.
  expect(cacheGuard({ ...big, context: 10_000 }).stay).toBe(false)
  expect(cacheGuard({ ...big, warm: false }).stay).toBe(false)
  expect(cacheGuard({ ...big, warm: undefined }).stay).toBe(false)
  expect(cacheGuard({ ...big, from: 'claude-haiku-5-5', to: 'opus' }).stay).toBe(false)
  expect(cacheGuard({ ...big, from: 'claude-fable-5-2', to: 'opus' }).stay).toBe(false)
  expect(cacheGuard({ ...big, context: 40_000 }).stay).toBe(false)
})

// Runs one main-loop turn on whichever model the session is on.
async function run($: Parameters<typeof turn>[0], id: string, text: string, model: string) {
  await submit($, text)
  await $.turn.start({ text, turnId: id } as never)
  await step($, id, 0, model, 'medium')
  await complete($, id, model, { input: 5_000, output: 2_000 })
}

test('the router stays on Opus through a lull in a big warm conversation, and drops once the cache is cold', async ($, on) => {
  const w = world({ tokens: 200_000, cacheWarm: true })
  engine(on, w)
  await $.session.start(start)

  await run($, 'T1', REFACTOR, 'claude-opus-5-5')
  await run($, 'T2', 'thanks', 'claude-opus-5-5')
  await run($, 'T3', 'thanks', 'claude-opus-5-5')
  expect(w.seen).toEqual(['opus', 'opus', 'opus'])
  expect(logLines(w).some(line => String(line.reason ?? '').includes('stayed on opus'))).toBe(true)

  w.cacheWarm = false
  await run($, 'T4', 'thanks', 'claude-opus-5-5')
  expect(w.seen.at(-1)).toBe('sonnet')
})

test('a turn after a model change is marked, and its cache rewrite is priced out of the saving', () => {
  const lines = [
    { kind: 'usage', model: 'claude-opus-5-5', baseline: 'claude-opus-5-5', routed: true, input: 0, output: 0, cacheRead: 1_000_000 },
    { kind: 'usage', model: 'claude-sonnet-5-5', baseline: 'claude-opus-5-5', routed: true, switched: true, input: 0, output: 0, cacheWrite5m: 1_000_000 },
    { kind: 'usage', model: 'claude-sonnet-5-5', baseline: 'claude-opus-5-5', routed: true, effortChanged: true, input: 0, output: 0, cacheRead: 1_000_000, cacheWrite5m: 1_000 },
    { kind: 'usage', model: 'claude-sonnet-5-5', baseline: 'claude-opus-5-5', routed: true, input: 0, output: 0, cacheRead: 1_000_000 },
  ].map(line => JSON.stringify(line)).join('\n')
  const summary = summarize([lines])
  expect(summary.switchedTurns).toBe(1)
  expect(Math.round(summary.rewriteCost * 1e4)).toBe(24_000)
  // The router's switch is priced as a cache read on the session's model.
  expect(Math.round(summary.baseline * 1e4)).toBe(8_050)
  expect(summary.effortOnlyTurns).toBe(1)
  expect(summary.steadyTurns).toBe(2)
  const text = renderReport(summary, 'this session')
  expect(text).toMatch(/1 turn\(s\) began on another model; rewriting the conversation cost about \$2\.40/)
  expect(text).toMatch(/Cache written per turn: 1000 tokens after an effort-only change/)
})

test('one-hour cache writes cost twice the input rate, and a warm target cache only needs the new part', () => {
  const big = { from: 'claude-opus-5-5', to: 'sonnet', context: 200_000, warm: true }
  expect(cacheGuard({ ...big, ttl: '1h' }).note).toMatch(/about \$0\.76/)
  // Sonnet already holds 195K of the 200K from an hour-cache entry still warm: the move is cheap.
  expect(cacheGuard({ ...big, ttl: '1h', targetCached: 195_000 }).stay).toBe(false)
  // Only 40K of it: still too dear.
  expect(cacheGuard({ ...big, ttl: '1h', targetCached: 40_000 }).stay).toBe(true)
})

test('the routeEffort option set off leaves every level as it was', { options: { routeEffort: false } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)
  await submit($, 'thanks')
  await $.turn.start({ text: 'thanks', turnId: 'T1' } as never)
  await step($, 'T1', 0, 'claude-opus-5-5', 'high')
  expect(w.seen).toEqual(['haiku'])
  expect(w.efforts).toEqual(['high'])
})

test('an undecided turn after a routed one is not logged as an effort change', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)
  await submit($, REFACTOR)
  await $.turn.start({ text: REFACTOR, turnId: 'T1' } as never)
  await step($, 'T1', 0, 'claude-opus-5-5', 'xhigh')
  await complete($, 'T1', 'claude-opus-5-5')
  // A task notification: no prompt was routed for it.
  await $.turn.start({ text: 'task finished', turnId: 'T2' } as never)
  await step($, 'T2', 0, 'claude-opus-5-5', 'xhigh')
  await complete($, 'T2', 'claude-opus-5-5')
  const usage = logLines(w).filter(line => line.kind === 'usage')
  expect(usage[1]?.effort).toBe('xhigh')
  expect(usage[1]?.effortChanged).toBe(false)
})

test('the guard counts every request of a turn reading the cache', () => {
  const move = { from: 'claude-opus-5-5', to: 'sonnet', context: 100_000, warm: true, ttl: '1h' as const }
  expect(cacheGuard({ ...move, recent: { output: 3_000, fresh: 3_000 } }).stay).toBe(true)
  expect(cacheGuard({ ...move, recent: { output: 3_000, fresh: 3_000, requests: 10 } }).stay).toBe(false)
})

test('a small conversation is never held, even with short turns', () => {
  const small = { from: 'claude-opus-5-5', to: 'sonnet', warm: true, ttl: '1h' as const, recent: { output: 100, fresh: 100 } }
  expect(cacheGuard({ ...small, context: 15_000 }).stay).toBe(false)
  // Above the floor the same short turns are held.
  expect(cacheGuard({ ...small, context: 25_000 }).stay).toBe(true)
})

test('asking to think carefully never drops a critical turn below high', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)
  const text = `Think carefully and ${THREAT.charAt(0).toLowerCase()}${THREAT.slice(1)}`
  await submit($, text)
  await $.turn.start({ text, turnId: 'T1' } as never)
  await step($, 'T1', 0, 'claude-opus-5-5', 'medium')
  expect(w.efforts).toEqual(['high'])
})
