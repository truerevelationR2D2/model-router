import { expect, test } from 'claude-code/testing'

import { renderChecks, runChecks } from '../hooks/doctor'
import type { Facts } from '../hooks/doctor'
import { complete, engine, start, step, submit, world } from './kit'

const healthy: Facts = {
  plan: { plan: 'max20x', source: 'global config' },
  mode: 'auto',
  routeEffort: true,
  usage: { fiveHour: 10, sevenDay: 20, contextTokens: 5_000, cacheWarm: true },
  file: { path: 'C:/u/.claude/model-router/decisions/x.jsonl', writeFailures: 0, waiting: 0 },
  agentsFailed: [],
  seen: { steps: 4, completes: 3, spawns: 1, effortSteps: 4 },
  decisions: 4,
  overrides: {},
  bounds: {},
}

const statusOf = (facts: Facts, name: string) => runChecks(facts).find(check => check.name === name)?.status

test('a healthy router has no warnings or failures', () => {
  const text = renderChecks(runChecks(healthy))
  expect(text).toMatch(/0 warning\(s\), 0 failure\(s\)/)
  expect(text).not.toMatch(/\[WARN\]|\[FAIL\]/)
})

test('each problem is flagged with a fix', () => {
  expect(statusOf({ ...healthy, plan: { plan: 'unknown', source: 'no subscription account in global config' } }, 'Plan')).toBe('warn')
  expect(statusOf({ ...healthy, mode: 'off' }, 'Mode')).toBe('warn')
  expect(statusOf({ ...healthy, usage: { contextTokens: 1 } }, 'Usage reading')).toBe('warn')
  // Weekly alone is how some accounts report: fine, not a warning.
  expect(statusOf({ ...healthy, usage: { ...healthy.usage, fiveHour: undefined } }, 'Usage reading')).toBe('ok')
  expect(statusOf({ ...healthy, file: { writeFailures: 0, waiting: 0, openError: 'EACCES' } }, 'Decision file')).toBe('fail')
  expect(statusOf({ ...healthy, file: { ...healthy.file, writeFailures: 2, lastWriteError: 'EBUSY' } }, 'Decision file')).toBe('warn')
  expect(statusOf({ ...healthy, agentsFailed: ['scout'] }, 'Agents')).toBe('warn')
  expect(statusOf({ ...healthy, seen: { ...healthy.seen, effortSteps: 0 } }, 'Effort routing')).toBe('warn')
  expect(statusOf({ ...healthy, usage: { ...healthy.usage, contextTokens: undefined } }, 'Cache guard')).toBe('warn')
  expect(renderChecks(runChecks({ ...healthy, mode: 'off' }))).toMatch(/fix: Run \/router auto/)
})

test('a subagent model variable is shown as info, never a warning', async ($, on) => {
  expect(statusOf({ ...healthy, overrides: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: 'opus' } }, 'Subagent overrides')).toBe('info')
  const w = world({ env: { CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' } })
  engine(on, w)
  await $.session.start(start)
  const { text } = await $.command.run({
    command: 'router',
    args: 'doctor',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  expect(text).toMatch(/\[info\] Subagent overrides: CLAUDE_CODE_SUBAGENT_MODEL=sonnet/)
})

test('before any turn the checks that need one say so rather than fail', () => {
  const fresh = { ...healthy, seen: { steps: 0, completes: 0, spawns: 0, effortSteps: 0 }, decisions: 0 }
  expect(statusOf(fresh, 'Hooks')).toBe('info')
  expect(statusOf(fresh, 'Effort routing')).toBe('info')
  expect(statusOf({ ...fresh, plan: { plan: 'api', source: 'config' }, usage: {} }, 'Usage reading')).toBe('info')
})

test('/router doctor reports on a live session', async ($, on) => {
  const w = world({ cacheWarm: true })
  engine(on, w)
  await $.session.start(start)

  await submit($, 'thanks')
  await $.turn.start({ text: 'thanks', turnId: 'T1' } as never)
  await step($, 'T1', 0, 'claude-opus-5-5', 'high')
  await complete($, 'T1', 'claude-haiku-5-5')
  const { text } = await $.command.run({
    command: 'router',
    args: 'doctor',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  expect(text).toMatch(/\[ok\] Plan: max5x/)
  expect(text).toMatch(/\[ok\] Hooks: 1 model request\(s\), 1 finished turn\(s\)/)
  expect(text).toMatch(/\[ok\] Effort routing: on; 1 of 1 request\(s\)/)
  expect(text).toMatch(/\[ok\] Decision file:/)
  expect(text).toMatch(/\[ok\] Agents:/)
})

test('before the first reply a subscription session has no usage warning', () => {
  const fresh = { ...healthy, usage: {}, seen: { steps: 0, completes: 0, spawns: 0, effortSteps: 0 }, decisions: 0 }
  expect(statusOf(fresh, 'Usage reading')).toBe('info')
  expect(statusOf({ ...healthy, usage: {} }, 'Usage reading')).toBe('warn')
})

test('an open error points at the session state, not folder permissions', () => {
  const check = runChecks({ ...healthy, file: { ...healthy.file, openError: 'state unavailable' } }).find(c => c.name === 'Decision file')
  expect(check?.status).toBe('fail')
  expect(check?.fix).toMatch(/session state/)
})

test('before the first reply the cache guard has no warning', () => {
  const fresh = { ...healthy, usage: {}, seen: { steps: 0, completes: 0, spawns: 0, effortSteps: 0 }, decisions: 0 }
  expect(statusOf(fresh, 'Cache guard')).toBe('info')
})

test('unreadable settings point at the settings file, not the plan option', () => {
  const check = runChecks({ ...healthy, plan: { plan: 'unknown', source: 'settings unreadable (bad JSON)' } }).find(c => c.name === 'Plan')
  expect(check?.fix).toMatch(/settings\.json/)
})

test('integer thinking budgets are not counted as effort levels', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)
  await submit($, 'thanks')
  await $.turn.start({ text: 'thanks', turnId: 'T1' } as never)
  await step($, 'T1', 0, 'claude-opus-5-5', 12_000)
  const { text } = await $.command.run({
    command: 'router',
    args: 'doctor',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  expect(text).toMatch(/\[WARN\] Effort routing/)
})

test('a provider switch set to false leaves the subscription plan', async ($, on) => {
  engine(on, world({ env: { CLAUDE_CODE_USE_BEDROCK: 'false' } }))
  await $.session.start(start)
  const { text } = await $.command.run({
    command: 'router',
    args: 'doctor',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  expect(text).toMatch(/\[ok\] Plan: max5x/)
})
