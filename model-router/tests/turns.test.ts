import { expect, test } from 'claude-code/testing'

import {
  engine,
  HEADROOM,
  openTurn,
  REFACTOR,
  spawn,
  start,
  status,
  step,
  submit,
  switchModel,
  THREAT,
  turn,
  world,
} from './kit'

test('the first critical prompt, before any usage reading, runs on Opus not Fable', async ($, on) => {
  const w = world({ limits: [] })
  engine(on, w)
  await $.session.start(start)

  await submit($, THREAT)
  await turn($, 'T1', THREAT)
  expect(w.seen).toEqual(['opus'])

  // Once a reading with headroom exists, the next critical prompt may use Fable.
  w.limits = HEADROOM
  await submit($, `${THREAT} again`)
  await turn($, 'T2', `${THREAT} again`)
  expect(w.seen).toEqual(['opus', 'fable'])
})

test('a prompt typed mid-turn does not change the running turn', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await openTurn($, 'T1', REFACTOR)
  await submit($, 'also draft the security review for this module', 'composer', 'T1')
  await step($, 'T1', 1, 'claude-sonnet-5-5')
  expect(w.seen).toEqual(['opus', 'opus'])
})

test('prompts queued during a turn each get their own decision', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await submit($, REFACTOR)
  await $.turn.start({ text: REFACTOR, turnId: 'T1' } as never)
  await submit($, 'Thanks', 'composer', 'T1')
  await submit($, THREAT, 'composer', 'T1')
  await step($, 'T1', 0)
  // 'Thanks' is one downgrade vote of two, so it stays on Opus; the threat
  // model gets Fable; neither borrows the other's decision.
  await turn($, 'T2', 'Thanks')
  await turn($, 'T3', THREAT)
  expect(w.seen).toEqual(['opus', 'opus', 'fable'])
})

test('turns the router does not route run on the session model, not a stale Fable', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await submit($, THREAT)
  await turn($, 'T1', THREAT)
  await submit($, 'background task finished', 'task-notification')
  await turn($, 'T2', 'background task finished')
  await turn($, 'T3', '')
  // T2 and T3 keep the request's own model (the session's).
  expect(w.seen).toEqual(['fable', 'opus', 'opus'])
})

test('a decision left by a prompt delivered into an earlier turn is never reused', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  const summary = 'Summarize the vendor research notes for the call tomorrow'
  await submit($, summary)
  await $.turn.start({ text: summary, turnId: 'T1' } as never)
  // Delivered into T1: it never gets a turn of its own.
  await submit($, 'yes', 'composer', 'T1')
  await step($, 'T1', 0)
  await submit($, REFACTOR)
  await turn($, 'T2', REFACTOR)
  await submit($, 'yes')
  await turn($, 'T3', 'yes')
  // T3's own 'yes' keeps the coding tier; the stale one from T1 is gone.
  expect(w.seen).toEqual(['sonnet', 'opus', 'opus'])
})

test('the Haiku guard reads the context size fresh, not from a cache', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await submit($, 'Thanks')
  await turn($, 'T1', 'Thanks')
  await submit($, 'Thanks!')
  await turn($, 'T2', 'Thanks!')
  w.tokens = 400_000
  await submit($, 'Thanks.')
  await turn($, 'T3', 'Thanks.')
  expect(w.seen).toEqual(['haiku', 'haiku', 'sonnet'])
})

test('a stand-down kept by the host survives a reload', async ($, on) => {
  const w = world()
  engine(on, w)
  // What the module stored before the reload.
  on('state.get', () => ({ value: { value: { mode: 'off', pin: 'code', fableTurns: 0 }, version: 1 } }))
  await $.session.start(start)

  await submit($, THREAT)
  await turn($, 'T1', THREAT)
  expect(w.seen).toEqual(['opus'])
})

test('a model picked in the picker stands the router down', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await switchModel($, 'picker')
  await submit($, THREAT)
  await turn($, 'T1', THREAT)
  expect(w.seen).toEqual(['opus'])
})

test('critical is never held: the turns after a critical one leave Fable at once', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await submit($, THREAT)
  await turn($, 'T1', THREAT)
  await submit($, 'Thanks')
  await turn($, 'T2', 'Thanks')
  await submit($, THREAT)
  await turn($, 'T3', THREAT)
  await submit($, 'refactor the parser')
  await turn($, 'T4', 'refactor the parser')
  await submit($, THREAT)
  await turn($, 'T5', THREAT)
  await submit($, 'yes')
  await turn($, 'T6', 'yes')
  expect(w.seen).toEqual(['fable', 'opus', 'fable', 'opus', 'fable', 'opus'])
})

test("a queued prompt's Haiku choice is checked against the context size when its turn starts", async ($, on) => {
  const w = world({ tokens: 1_000 })
  engine(on, w)
  await $.session.start(start)

  await submit($, 'Thanks')
  await turn($, 'T1', 'Thanks')
  await submit($, 'Thanks!')
  await turn($, 'T2', 'Thanks!')
  await openTurn($, 'T3', 'Thanks.')
  await submit($, 'list the open TODOs', 'composer', 'T3')
  w.tokens = 200_000
  await turn($, 'T4', 'list the open TODOs')
  expect(w.seen[w.seen.length - 1]).toBe('sonnet')
})

test('two queued prompts with the same text each get their own turn routed', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await openTurn($, 'T1', REFACTOR)
  await submit($, 'refactor it again', 'composer', 'T1')
  await submit($, 'refactor it again', 'composer', 'T1')
  await $.turn.start({ text: 'refactor it again', turnId: 'T2' } as never)
  await step($, 'T2', 0, 'claude-sonnet-5-5')
  await $.turn.start({ text: 'refactor it again', turnId: 'T3' } as never)
  await step($, 'T3', 0, 'claude-sonnet-5-5')
  // Both requests arrived on Sonnet; both were routed to Opus.
  expect(w.seen).toEqual(['opus', 'opus', 'opus'])
})

test('a prompt queued behind a long turn keeps its decision', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await $.session.start(start)

  await openTurn($, 'T1', REFACTOR)
  await submit($, THREAT, 'composer', 'T1')
  // Eleven minutes later the long turn ends and the queued prompt's turn starts.
  await clock.advance(11 * 60_000)
  await turn($, 'T2', THREAT)
  expect(w.seen).toEqual(['opus', 'fable'])
})

test('a stale decision with the same text never wins over a fresh one', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await openTurn($, 'T1', REFACTOR)
  // Delivered into T1: its Opus decision never gets a turn of its own.
  await submit($, 'list the ADR files', 'composer', 'T1')
  await openTurn($, 'T2', 'Summarize the vendor research notes for the call tomorrow')
  await submit($, 'Thanks', 'composer', 'T2')
  await submit($, 'list the ADR files', 'composer', 'T2')
  await turn($, 'T3', 'Thanks')
  await turn($, 'T4', 'list the ADR files')
  // T4 runs on the decision made for it during T2 (quick after two lower
  // votes), not the stale Opus one from T1.
  expect(w.seen[w.seen.length - 1]).toBe('haiku')
})

test('identical prompts queued together run in the order they were typed', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await openTurn($, 'T1', REFACTOR)
  // The first "Thanks" is a held downgrade vote (Opus); the second drops to Haiku.
  await submit($, 'Thanks', 'composer', 'T1')
  await submit($, 'Thanks', 'composer', 'T1')
  await turn($, 'T2', 'Thanks')
  await turn($, 'T3', 'Thanks')
  expect(w.seen).toEqual(['opus', 'opus', 'haiku'])
})

test('decisions recorded at the same time all reach the log', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await Promise.all([1, 2, 3, 4].map(() => $.agent.spawn(spawn('general-purpose', 'list the ADR files'))))
  expect(await status($)).toMatch(/"haiku":4/)
})

test('an automatic fallback mid-turn is not overridden, and the next turn is routed again', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await openTurn($, 'T1', REFACTOR)
  await switchModel($, 'auto')
  await step($, 'T1', 1, 'claude-sonnet-5-5')
  await submit($, `${REFACTOR} again`)
  await turn($, 'T2', `${REFACTOR} again`)
  // Step 1 stays on the fallback; T2 is routed to Opus again.
  expect(w.seen).toEqual(['opus', 'sonnet', 'opus'])
})
