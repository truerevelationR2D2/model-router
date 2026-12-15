import { expect, test } from 'claude-code/testing'

import { engine, logLines, REFACTOR, spawn, start, status, submit, THREAT, turn, world } from './kit'

const ORDINARY = 'Summarise what the vendor docs say about release cadence'
const CRITICAL = 'Draft the threat model for the collector credential store'

// Fix 1: a generic spawn that arrives already set to Opus is classified like
// one that names no model, and only ever moved down.

test('a generic spawn set to Opus with an ordinary task moves to Sonnet', async ($, on) => {
  engine(on, world())
  await $.session.start(start)

  expect((await $.agent.spawn(spawn('general-purpose', ORDINARY, 'opus'))).model).toBe('sonnet')
  expect((await $.agent.spawn(spawn('claude', ORDINARY, 'claude-opus-5-5'))).model).toBe('sonnet')
})

test('a generic spawn set to Opus with a code task stays on Opus', async ($, on) => {
  engine(on, world())
  await $.session.start(start)

  expect((await $.agent.spawn(spawn('general-purpose', REFACTOR, 'opus'))).model).toBe('opus')
})

test('a spawn set to Opus is never moved up to Fable and spends no Fable use', async ($, on) => {
  engine(on, world())
  await $.session.start(start)

  expect((await $.agent.spawn(spawn('general-purpose', CRITICAL, 'opus'))).model).toBe('opus')
  expect(await status($)).toMatch(/0\/6 uses/)
})

test('a spawn set to Sonnet or Haiku is left as asked', async ($, on) => {
  engine(on, world())
  await $.session.start(start)

  expect((await $.agent.spawn(spawn('general-purpose', REFACTOR, 'sonnet'))).model).toBe('sonnet')
  expect((await $.agent.spawn(spawn('general-purpose', CRITICAL, 'haiku'))).model).toBe('haiku')
})

test('a plugin agent set to Opus keeps its own model', async ($, on) => {
  engine(on, world())
  await $.session.start(start)

  expect((await $.agent.spawn(spawn('model-router:coder', ORDINARY, 'opus'))).model).toBe('opus')
})

test('with rerouteOpusSubagents off a spawn set to Opus stays on Opus', { options: { rerouteOpusSubagents: false } }, async ($, on) => {
  engine(on, world())
  await $.session.start(start)

  expect((await $.agent.spawn(spawn('general-purpose', ORDINARY, 'opus'))).model).toBe('opus')
  // A spawn naming no model is still routed.
  expect((await $.agent.spawn(spawn('general-purpose', ORDINARY))).model).toBe('sonnet')
})

// Fix 2: workflow agents are routed like generic ones.

test('a workflow agent is routed by its task', async ($, on) => {
  engine(on, world())
  await $.session.start(start)
  const wf = { workflow: { runId: 'wf_test', index: 1 } }

  expect((await $.agent.spawn(spawn('workflow-subagent', ORDINARY, undefined, wf))).model).toBe('sonnet')
  expect((await $.agent.spawn(spawn('workflow-subagent', ORDINARY, 'opus', wf))).model).toBe('sonnet')
  expect((await $.agent.spawn(spawn('workflow-subagent', REFACTOR, undefined, wf))).model).toBe('opus')
})

// Fix 3: every decision lands in a file that outlives the session.

test('turns and spawns are written to the decision log file with what was asked', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await $.agent.spawn(spawn('general-purpose', ORDINARY, 'opus', { workflow: { runId: 'wf_1', index: 2 } }))
  await $.agent.spawn(spawn('Explore', 'list the ADR files'))

  const lines = logLines(w)
  expect(lines.length).toBe(2)
  expect(lines[0]).toMatchObject({
    who: 'subagent',
    type: 'general-purpose',
    asked: 'opus',
    model: 'sonnet',
    workflow: 'wf_1',
  })
  // A spawn the router leaves alone is logged too, so the log shows every model source.
  expect(lines[1]).toMatchObject({ who: 'subagent', type: 'Explore', model: 'unset', tier: 'kept' })
  // Never the prompt text.
  expect(JSON.stringify(lines)).not.toContain('vendor docs')
})

test('the decision log keeps earlier lines when new ones are added', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await Promise.all([1, 2, 3].map(() => $.agent.spawn(spawn('general-purpose', ORDINARY))))
  expect(logLines(w).length).toBe(3)
})

// Review fixes.

test('a spawn asked for a specific Opus id with a code task keeps that id', async ($, on) => {
  engine(on, world())
  await $.session.start(start)

  expect((await $.agent.spawn(spawn('general-purpose', REFACTOR, 'claude-opus-4-1'))).model).toBe('claude-opus-4-1')
  // Moved down it still is.
  expect((await $.agent.spawn(spawn('general-purpose', ORDINARY, 'claude-opus-4-1'))).model).toBe('sonnet')
})

test('a pinned session leaves spawns set to Opus on Opus', async ($, on) => {
  engine(on, world())
  await $.session.start(start)
  await $.command.run({
    command: 'router',
    args: 'pin code',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })

  expect((await $.agent.spawn(spawn('general-purpose', 'list the ADR files', 'opus'))).model).toBe('opus')
})

test('a turn is written to the decision file', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await submit($, REFACTOR)
  await turn($, 'T1', REFACTOR)
  expect(logLines(w)).toEqual([expect.objectContaining({ who: 'turn', tier: 'code', model: 'opus' })])
})

test('forks and resumed agents are written to the decision file, with a Fable fork counted', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)
  // A first response gives the usage reading Fable needs.
  await submit($, 'hello there')
  await turn($, 'T0', 'hello there')
  await submit($, THREAT)
  await turn($, 'T1', THREAT)

  await $.agent.spawn(spawn('fork', 'carry on', undefined, { fork: true, parentModel: 'claude-fable-5-2' }))
  await $.agent.spawn(spawn('general-purpose', 'carry on', 'sonnet', { resume: { agentId: 'a1' } }))

  const lines = logLines(w)
  expect(lines.find(l => l.kind === 'fork')).toMatchObject({ who: 'subagent', model: 'claude-fable-5-2', tier: 'kept' })
  expect(lines.find(l => l.kind === 'resume')).toMatchObject({ who: 'subagent', model: 'sonnet', tier: 'kept' })
  // The Fable the fork spent shows in the session log too, and is counted:
  // one use for the Fable turn, one for its fork.
  const text = await status($)
  expect(text).toMatch(/subagent\s+claude-fable-5-2|subagent\s+fable/)
  expect(text).toMatch(/2\/6 uses/)
})

test("a decision file left by the session before a reload keeps its lines", async ($, on) => {
  const path = 'C:/Users/test/.claude/model-router/decisions/2026-11-20-seeded.jsonl'
  const w = world({ files: { [path]: '{"who":"turn","tier":"code","model":"opus","reason":"earlier"}\n' } })
  engine(on, w)
  on('state.get', (_, e, next) =>
    e.key === 'logFile' ? { value: { value: path, version: 1 } } : next(e))
  await $.session.start(start)

  await $.agent.spawn(spawn('general-purpose', ORDINARY))
  // The seeded file itself, not every decision file merged: a new file would
  // leave this one at its single seeded line.
  expect(Object.keys(w.files)).toEqual([path])
  const own = (w.files[path] ?? '').trim().split('\n')
  expect(own.length).toBe(2)
  expect(JSON.parse(own[0] ?? '{}')).toMatchObject({ reason: 'earlier' })
})

test('a decision whose write fails is kept for the next write, and the failure stays in status', async ($, on) => {
  const w = world()
  engine(on, w)
  await $.session.start(start)

  await $.agent.spawn(spawn('general-purpose', ORDINARY))
  w.failNext = 1
  await $.agent.spawn(spawn('Explore', 'list the ADR files'))
  await $.agent.spawn(spawn('general-purpose', REFACTOR))

  expect(logLines(w).map(l => l.type)).toEqual(['general-purpose', 'Explore', 'general-purpose'])
  expect(await status($)).toMatch(/1 failed write/)
})

test('/router status says the decision file could not be opened, not that a write failed', async ($, on) => {
  engine(on, world())
  // A hook that throws is skipped by the engine, so the failure is a reading
  // with no value record, which the plugin can't destructure.
  on('state.get', (_, e, next) => (e.key === 'logFile' ? ({ value: undefined } as never) : next(e)))
  await $.session.start(start)

  const text = await status($)
  expect(text).toMatch(/Decision file: not opened/)
  expect(text).not.toMatch(/no home folder/)
  expect(text).not.toMatch(/failed write/)
})

test('/router status names the decision file and its last write failure', async ($, on) => {
  engine(on, world({ failWrites: 'EACCES: permission denied' }))
  await $.session.start(start)

  await $.agent.spawn(spawn('general-purpose', ORDINARY))
  const text = await status($)
  expect(text).toMatch(/Decision file: .*model-router[\/]decisions[\/].*\.jsonl/)
  // The test engine reports a throwing fs mock as its own error, not the mock's message.
  expect(text).toMatch(/1 failed write this session \(last: (?!unknown)\S/)
  expect(text).toMatch(/1 line\(s\) waiting for the next write/)
})
