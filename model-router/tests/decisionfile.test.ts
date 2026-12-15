import { expect, test } from 'claude-code/testing'

import { newDecisionFile, openDecisionFile, writeDecision } from '../hooks/log'
import type { DecisionFile } from '../hooks/log'

// log.ts on a stand-in engine: just the calls it makes.
type Stub = {
  files: Record<string, string>
  state: Record<string, unknown>
  // Calls to fs.write that throw, by 1-based call number.
  failOn: Set<number>
  // Calls to fs.write that wait until released, by 1-based call number.
  holdOn: Map<number, Promise<void>>
  writes: number
}

const stub = (): { $: never; s: Stub } => {
  const s: Stub = { files: {}, state: {}, failOn: new Set(), holdOn: new Map(), writes: 0 }
  const $ = {
    fs: {
      exists: async (p: string) => p in s.files,
      read: async (p: string) => s.files[p] ?? '',
      write: async (p: string, text: string) => {
        s.writes += 1
        const hold = s.holdOn.get(s.writes)
        if (hold) await hold
        if (s.failOn.has(s.writes)) throw new Error('EBUSY')
        s.files[p] = text
      },
    },
    state: {
      get: async (ref: { key: string }) => ({ value: s.state[ref.key] }),
      set: async (ref: { key: string }, value: unknown) => {
        s.state[ref.key] = value
      },
    },
    env: { get: async (name: string) => (name === 'USERPROFILE' ? 'C:/Users/test' : undefined) },
    clock: { now: async () => 1_000 },
    ui: { log: () => undefined },
  }

  return { $: $ as never, s }
}

const decision = (n: number) => ({ at: 1_000, who: 'subagent' as const, tier: 'kept', model: `m${n}`, reason: 'r' })

const models = (s: Stub, path: string) =>
  (s.files[path] ?? '').trim().split('\n').filter(Boolean).map(l => (JSON.parse(l) as { model: string }).model)

test('a decision that arrives during the first good write after a full backlog is not lost', async () => {
  const { $, s } = stub()
  const file: DecisionFile = newDecisionFile()
  file.max = 3
  await openDecisionFile($, file)
  const path = file.path as string
  s.failOn = new Set([1, 2, 3])
  for (const n of [1, 2, 3]) await writeDecision($, file, decision(n))
  expect(file.pending.length).toBe(3)

  // Write 4 waits; decision 5 arrives while it is in flight.
  let release = () => undefined as void
  s.holdOn.set(4, new Promise<void>(resolve => (release = resolve)))
  const four = writeDecision($, file, decision(4))
  const five = writeDecision($, file, decision(5))
  release()
  await Promise.all([four, five])

  expect(models(s, path)).toEqual(['m3', 'm4', 'm5'])
  expect(file.pending).toEqual([])
})

test('failed writes and their waiting lines are restored after a reload, and the next write carries them', async () => {
  const { $, s } = stub()
  const first = newDecisionFile()
  await openDecisionFile($, first)
  const path = first.path as string
  await writeDecision($, first, decision(1))
  s.failOn = new Set([2])
  await writeDecision($, first, decision(2))
  expect(first.writeFailures).toBe(1)

  // A reload builds a new object over the same state.
  const second = newDecisionFile()
  await openDecisionFile($, second)
  expect(second.path).toBe(path)
  expect(second.writeFailures).toBe(1)
  expect(second.pending.length).toBe(1)
  await writeDecision($, second, decision(3))
  expect(models(s, path)).toEqual(['m1', 'm2', 'm3'])
  expect(second.writeFailures).toBe(1)
})

test('switching to another decision file starts it clean', async () => {
  const { $, s } = stub()
  const file = newDecisionFile()
  await openDecisionFile($, file)
  const a = file.path as string
  s.failOn = new Set([2])
  await writeDecision($, file, decision(1))
  await writeDecision($, file, decision(2))
  expect(file.pending.length).toBe(1)

  // A second session on the same object: another stored path, its own lines.
  const b = 'C:/Users/test/.claude/model-router/decisions/other.jsonl'
  s.state.logFile = b
  s.state.logQueue = undefined
  s.files[b] = '{"model":"own"}\n'
  await openDecisionFile($, file)
  await writeDecision($, file, decision(3))

  expect(file.path).toBe(b)
  expect(models(s, b)).toEqual(['own', 'm3'])
  expect(models(s, a)).toEqual(['m1'])
  expect(file.writeFailures).toBe(0)
})
