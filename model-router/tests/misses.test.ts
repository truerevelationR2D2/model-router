import { expect, test } from 'claude-code/testing'

import { MISS_MIN_WRITE, missCost, missOf } from '../hooks/misses'
import { newestFiles, renderReport, summarize } from '../hooks/report'
import { complete, engine, logLines, start, step, submit, world } from './kit'

const usage = (read: number, write: number, hour = 0) => ({
  model: 'claude-opus-5-5',
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write,
  ephemeral_1h_input_tokens: hour,
})

test('a large write with little read is a miss; a normal turn is not', () => {
  expect(missOf(usage(0, 138_056, 138_056), ['model_changed'])?.causes).toEqual(['model_changed'])
  expect(missOf(usage(137_966, 16), undefined)).toBeUndefined()
  expect(missOf(usage(0, MISS_MIN_WRITE - 1), undefined)).toBeUndefined()
  // A read of a tenth or more is the prefix kept, not a miss.
  expect(missOf(usage(20_000, 100_000), undefined)).toBeUndefined()
  expect(missOf(usage(0, 50_000), undefined)?.causes).toEqual(['unknown'])
})

test('a miss costs the write minus the read it replaced', () => {
  // 100K on Opus for an hour: 100K x $4 x 2 - 100K x $0.2 = $0.78.
  expect(Math.round(missCost({ model: 'claude-opus-5-5', written5m: 0, written1h: 100_000 }) * 100)).toBe(78)
  expect(missCost({ model: 'no-such-model', written5m: 1, written1h: 1 })).toBe(0)
})

test('the report splits the router\'s misses from the rest, by cause', () => {
  const line = (extra: Record<string, unknown>) =>
    JSON.stringify({ kind: 'usage', model: 'claude-opus-5-5', baseline: 'claude-opus-5-5', input: 1, output: 1, cacheRead: 0, cacheWrite1h: 100_000, ...extra })
  const text = [
    line({ routed: true, switched: true, misses: [{ model: 'claude-opus-5-5', written5m: 0, written1h: 100_000, causes: ['model_changed'] }] }),
    line({ routed: false, switched: false, misses: [{ model: 'claude-opus-5-5', written5m: 0, written1h: 100_000, causes: ['ttl_expired_1h'] }] }),
    line({ routed: true, switched: false, misses: [{ model: 'claude-opus-5-5', written5m: 0, written1h: 100_000, causes: ['messages_rewritten'] }] }),
  ].join('\n')
  const summary = summarize([text])
  expect(summary.routerMisses.count).toBe(1)
  expect(summary.otherMisses.count).toBe(2)
  expect(Object.keys(summary.missCauses).sort()).toEqual(['messages_rewritten', 'model_changed', 'ttl_expired_1h'])
  const report = renderReport(summary, 'test')
  expect(report).toMatch(/Cache misses: 3 request\(s\).*router's model moves: 1 \(about \$0\.78\).*anything else: 2 \(about \$1\.56\)/)
  expect(report).toMatch(/ttl_expired_1h 1 \(\$0\.78\)/)
})

test('a missed request is written with the engine\'s causes on the turn\'s usage line', async ($, on) => {
  const w = world({ stepCache: { read: 0, write: 90_000, hour: 90_000 }, missCauses: ['ttl_expired_1h'] })
  engine(on, w)
  await $.session.start(start)
  await submit($, 'refactor the loader')
  await $.turn.start({ text: 'refactor the loader', turnId: 'T1' } as never)
  // The session's first request is a cold start, not a miss; the second is.
  await step($, 'T1', 0)
  await step($, 'T1', 1)
  await complete($, 'T1', 'claude-opus-5-5', { write: 90_000, hour: 90_000 })
  const line = logLines(w).find(entry => entry.kind === 'usage')
  expect(line?.misses).toEqual([{ model: 'claude-opus-5-5', written5m: 0, written1h: 90_000, causes: ['ttl_expired_1h'] }])
})

test('a request that reads its cache leaves no miss on the line', async ($, on) => {
  const w = world({ stepCache: { read: 90_000, write: 200 }, missCauses: ['ttl_expired_1h'] })
  engine(on, w)
  await $.session.start(start)
  await submit($, 'refactor the loader')
  await $.turn.start({ text: 'refactor the loader', turnId: 'T1' } as never)
  await step($, 'T1', 0)
  await complete($, 'T1', 'claude-opus-5-5', { read: 90_000, write: 200 })
  expect(logLines(w).find(entry => entry.kind === 'usage')?.misses).toBeUndefined()
})

test('a rewrite on the way back from a router move is the router\'s', () => {
  const text = JSON.stringify({
    kind: 'usage', model: 'claude-opus-5-5', baseline: 'claude-opus-5-5', input: 1, output: 1, cacheRead: 0, cacheWrite1h: 100_000,
    routed: false, prevRouted: true, switched: true,
    misses: [{ model: 'claude-opus-5-5', written5m: 0, written1h: 100_000, causes: ['model_changed'] }],
  })
  expect(summarize([text]).routerMisses.count).toBe(1)
})

test('the report keeps the most recently changed files', () => {
  const files = Array.from({ length: 70 }, (_, at) => ({ name: `2026-12-15-${(1000 - at).toString(36)}.jsonl`, mtimeMs: at }))
  const kept = newestFiles(files)
  expect(kept.length).toBe(60)
  expect(kept.some(file => file.mtimeMs === 69)).toBe(true)
  expect(kept.some(file => file.mtimeMs === 9)).toBe(false)
})

const usageLine = (extra: Record<string, unknown>) =>
  JSON.stringify({ kind: 'usage', model: 'claude-opus-5-5', baseline: 'claude-opus-5-5', input: 1, output: 1, cacheRead: 0, cacheWrite1h: 100_000, ...extra })
const miss = (causes: string[]) => [{ model: 'claude-opus-5-5', written5m: 0, written1h: 100_000, causes }]

test('the split checks both the switch and the cause', () => {
  // Routed but not switched, and switched by the router for another cause: neither is the router's.
  const summary = summarize([
    [
      usageLine({ routed: true, switched: false, misses: miss(['unknown']) }),
      usageLine({ routed: true, switched: true, routerSwitch: true, misses: miss(['ttl_expired_1h']) }),
      usageLine({ routed: true, switched: true, routerSwitch: true, misses: miss([]) }),
    ].join('\n'),
  ])
  expect(summary.otherMisses.count).toBe(2)
  expect(summary.routerMisses.count).toBe(1)
})

test('a switch the person made is not the router\'s, and costs the router nothing', () => {
  const line = usageLine({
    model: 'claude-sonnet-5-5', baseline: 'claude-sonnet-5-5', routed: false, prevRouted: false, switched: true, routerSwitch: false,
    misses: [{ model: 'claude-sonnet-5-5', written5m: 0, written1h: 100_000, causes: ['model_changed'] }],
  })
  const summary = summarize([line])
  expect(summary.routerMisses.count).toBe(0)
  expect(Math.round(summary.baseline * 1e6)).toBe(Math.round(summary.actual * 1e6))
})

test('a switched turn\'s rewrite is what its missed request wrote, not its new tool output', () => {
  const summary = summarize([usageLine({ routed: true, switched: true, routerSwitch: true, cacheWrite1h: 145_000, misses: miss(['model_changed']) })])
  expect(Math.round(summary.rewriteCost * 100)).toBe(78)
  expect(Math.round(summary.routerMisses.cost * 100)).toBe(78)
})

test('a miss with two causes is shared between them', () => {
  const summary = summarize([usageLine({ routed: true, switched: true, routerSwitch: true, misses: miss(['model_changed', 'effort_changed']) })])
  expect(Math.round((summary.missCauses.model_changed?.cost ?? 0) * 100)).toBe(39)
  expect(Math.round((summary.missCauses.effort_changed?.cost ?? 0) * 100)).toBe(39)
})

test('a generic subagent moved off its parent\'s model is listed', () => {
  const line = JSON.stringify({ who: 'subagent', tier: 'standard', model: 'haiku', parent: 'claude-opus-5-5', type: 'general-purpose' })
  expect(summarize([line]).moves).toEqual({ 'opus -> haiku': 1 })
  expect(renderReport(summarize([line]), 'test')).toMatch(/Subagents moved: opus -> haiku/)
})

test('negative amounts print with the sign first', () => {
  const line = usageLine({ model: 'claude-opus-5-5', baseline: 'claude-sonnet-5-5', cacheWrite1h: 0, input: 1_000_000 })
  expect(renderReport(summarize([line]), 'test')).toMatch(/Estimated saving: -\$/)
})

test('a session\'s first request is a cold start, not a miss', async ($, on) => {
  const w = world({ stepCache: { read: 0, write: 60_000, hour: 60_000 } })
  engine(on, w)
  await $.session.start(start)
  await submit($, 'refactor the loader')
  await $.turn.start({ text: 'refactor the loader', turnId: 'T1' } as never)
  await step($, 'T1', 0)
  await complete($, 'T1', 'claude-opus-5-5', { write: 60_000, hour: 60_000 })
  expect(logLines(w).find(entry => entry.kind === 'usage')?.misses).toBeUndefined()
})
