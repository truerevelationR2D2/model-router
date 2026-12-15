import { expect, test } from 'claude-code/testing'

import { capsBelowFable, clampModel, fitHaiku } from '../hooks/policy'
import { engine, logLines, REFACTOR, spawn, start, status, step, submit, THREAT, world } from './kit'

test('a model is raised to the floor and lowered to the cap', () => {
  expect(clampModel('claude-opus-5-5', { max: 'sonnet' })).toEqual({ model: 'sonnet', note: 'held to maxTier sonnet' })
  expect(clampModel('haiku', { min: 'sonnet' })).toEqual({ model: 'sonnet', note: 'held to minTier sonnet' })
  expect(clampModel('sonnet', { max: 'opus', min: 'haiku' })).toEqual({ model: 'sonnet' })
  // A cap below the floor wins.
  expect(clampModel('opus', { max: 'haiku', min: 'sonnet' }).model).toBe('haiku')
  expect(clampModel('some-other-model', { max: 'haiku' })).toEqual({ model: 'some-other-model' })
  expect(capsBelowFable({ max: 'opus' })).toBe(true)
  expect(capsBelowFable({ max: 'fable' })).toBe(false)
  expect(capsBelowFable({})).toBe(false)
})

test('maxTier caps a critical turn and keeps Fable off', { options: { maxTier: 'sonnet' } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)
  await submit($, THREAT)
  await $.turn.start({ text: THREAT, turnId: 'T1' } as never)
  await step($, 'T1', 0)
  expect(w.seen).toEqual(['sonnet'])
  expect(await status($)).toMatch(/Fable: off, maxTier is sonnet/)
  expect(await status($)).toMatch(/Model limits: max sonnet, min none/)
})

test('maxTier holds subagents, including one asked for by name', { options: { maxTier: 'sonnet' } }, async ($, on) => {
  engine(on, world())
  await $.session.start(start)
  expect((await $.agent.spawn(spawn('general-purpose', 'Draft the threat model for the collector credential store'))).model).toBe('sonnet')
  expect((await $.agent.spawn(spawn('Explore', 'find the config', 'opus'))).model).toBe('sonnet')
})

test('minTier raises a quick turn and a quick subagent', { options: { minTier: 'sonnet' } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)
  await submit($, 'thanks')
  await $.turn.start({ text: 'thanks', turnId: 'T1' } as never)
  await step($, 'T1', 0)
  expect(w.seen).toEqual(['sonnet'])
  expect((await $.agent.spawn(spawn('Explore', 'find the config file', 'haiku'))).model).toBe('sonnet')
})

test('a minTier of fable is not taken', { options: { minTier: 'fable' } }, async ($, on) => {
  engine(on, world())
  await $.session.start(start)
  expect(await status($)).toMatch(/Model limits: max none, min none/)
})

test('routing off lifts the limits', { options: { maxTier: 'haiku' } }, async ($, on) => {
  engine(on, world())
  await $.session.start(start)
  await $.command.run({ command: 'router', args: 'off', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect((await $.agent.spawn(spawn('Explore', 'find it', 'opus'))).model).toBe('opus')
})

test('the note names the limit that set the result', () => {
  expect(clampModel('haiku', { min: 'opus', max: 'sonnet' })).toEqual({ model: 'sonnet', note: 'held to maxTier sonnet' })
  expect(clampModel('haiku', { min: 'sonnet', max: 'opus' })).toEqual({ model: 'sonnet', note: 'held to minTier sonnet' })
})

test('Haiku gives way when the conversation is too large for it', () => {
  expect(fitHaiku('haiku', 1_000)).toEqual({ model: 'haiku' })
  expect(fitHaiku('haiku', 250_000).model).toBe('sonnet')
  expect(fitHaiku('haiku', undefined).model).toBe('sonnet')
  expect(fitHaiku('opus', 250_000)).toEqual({ model: 'opus' })
})

test('the scout is held by its own model, not its parent\'s', { options: { minTier: 'sonnet' } }, async ($, on) => {
  engine(on, world())
  await $.session.start(start)
  expect((await $.agent.spawn(spawn('model-router:scout', 'find the config file'))).model).toBe('sonnet')
})

test('a cap never raises the scout from Haiku', { options: { maxTier: 'sonnet' } }, async ($, on) => {
  engine(on, world())
  await $.session.start(start)
  expect((await $.agent.spawn(spawn('model-router:scout', 'find the config file'))).model).toBe('unset')
  expect((await $.agent.spawn(spawn('model-router:coder', 'refactor the loader'))).model).toBe('sonnet')
})

test('an agent whose model can\'t be seen is left as defined, and the file says so', { options: { maxTier: 'sonnet' } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)
  expect((await $.agent.spawn(spawn('Plan', 'plan the change'))).model).toBe('unset')
  expect(logLines(w).some(line => String(line.reason).includes("can't be seen"))).toBe(true)
})

test('a turn the router did not decide is held to the limits', { options: { maxTier: 'sonnet' } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)
  // A task notification: no prompt was routed for it.
  await $.turn.start({ text: 'task finished', turnId: 'T1' } as never)
  await step($, 'T1', 0)
  await step($, 'T1', 1)
  expect(w.seen).toEqual(['sonnet', 'sonnet'])
})

test('maxTier haiku gives way on a conversation too large for Haiku', { options: { maxTier: 'haiku' } }, async ($, on) => {
  const big = world({ tokens: 250_000 })
  engine(on, big)
  await $.session.start(start)
  await submit($, REFACTOR)
  await $.turn.start({ text: REFACTOR, turnId: 'T1' } as never)
  await step($, 'T1', 0)
  expect(big.seen).toEqual(['sonnet'])
})

test('maxTier haiku holds a small conversation to Haiku', { options: { maxTier: 'haiku' } }, async ($, on) => {
  const small = world()
  engine(on, small)
  await $.session.start(start)
  await submit($, REFACTOR)
  await $.turn.start({ text: REFACTOR, turnId: 'T1' } as never)
  await step($, 'T1', 0)
  expect(small.seen).toEqual(['haiku'])
})
