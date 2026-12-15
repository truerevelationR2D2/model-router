import { expect, test } from 'claude-code/testing'

import { account, engine, HEADROOM, MAX, spawn, start, status, switchModel, world } from './kit'

test('on Pro a Fable request is moved to Opus and a generic critical task gets Opus', async ($, on) => {
  engine(on, world({ config: account('claude_pro') }))
  await $.session.start(start)

  expect((await $.agent.spawn(spawn('general-purpose', 'review it', 'fable'))).model).toBe('opus')
  expect(
    (await $.agent.spawn(spawn('general-purpose', 'Draft the threat model for the collector credential store'))).model,
  ).toBe('opus')
})

test('on Max with headroom a critical generic task gets Fable and a lookup gets Haiku', async ($, on) => {
  engine(on, world())
  await $.session.start(start)

  expect(
    (await $.agent.spawn(spawn('general-purpose', 'Draft the threat model for the collector credential store'))).model,
  ).toBe('fable')
  expect((await $.agent.spawn(spawn('general-purpose', 'list the ADR files'))).model).toBe('haiku')
})

test('on Max past the weekly ceiling Fable is refused', async ($, on) => {
  engine(on, world({ config: account('claude_max', 'default_claude_max_20x'), limits: [{ kind: 'seven_day', percentUsed: 80 }] }))
  await $.session.start(start)

  expect((await $.agent.spawn(spawn('general-purpose', 'x', 'fable'))).model).toBe('opus')
})

test('on Max with no usage reading yet the architect runs on Opus', async ($, on) => {
  engine(on, world({ limits: [] }))
  await $.session.start(start)

  expect((await $.agent.spawn(spawn('model-router:architect', 'Draft the threat model'))).model).toBe('opus')
})

test('with the router off, an architect spawn still goes through the Fable gate', async ($, on) => {
  engine(on, world({ limits: [{ kind: 'seven_day', percentUsed: 95 }] }))
  await $.session.start(start)

  await switchModel($, 'command')
  expect((await $.agent.spawn(spawn('model-router:architect', 'Draft the threat model'))).model).toBe('opus')
})

test('a subagent type with its own model is left alone', async ($, on) => {
  engine(on, world({ config: account('claude_pro') }))
  await $.session.start(start)

  expect((await $.agent.spawn(spawn('Explore', 'list the ADR files'))).model).toBe('unset')
})

test('subagent decisions show in /router', async ($, on) => {
  engine(on, world())
  await $.session.start(start)

  await $.agent.spawn(spawn('general-purpose', 'list the ADR files'))
  const text = await status($)
  expect(text).toMatch(/subagent\s+haiku/)
  expect(text).toMatch(/"haiku":1/)
})

test('/router reports the detected plan', async ($, on) => {
  engine(on, world({ limits: HEADROOM }))
  await $.session.start(start)

  const text = await status($)
  expect(text).toMatch(/Plan: max5x \(global config\)/)
  expect(text).toMatch(/Fable: available/)
})

test('API billing in settings wins over a Max account record', async ($, on) => {
  engine(on, world({ config: MAX, settings: { apiKeyHelper: 'helper' } }))
  await $.session.start(start)
  expect(await status($)).toMatch(/Plan: api \(apiKeyHelper in settings\)/)
})

test('parallel critical spawns never take the session past its Fable limit', async ($, on) => {
  engine(on, world())
  await $.session.start(start)

  const critical = 'Draft the threat model for the collector credential store'
  for (let i = 0; i < 5; i++) await $.agent.spawn(spawn('general-purpose', critical))
  const parallel = await Promise.all([1, 2, 3].map(() => $.agent.spawn(spawn('general-purpose', critical))))
  const onFable = parallel.filter(result => result.model === 'fable').length
  expect(onFable).toBe(1)
  expect(await status($)).toMatch(/6\/6 uses/)
})

test('a plan set by hand never outranks API billing', async ($, on) => {
  engine(on, world({ config: MAX, settings: { apiKeyHelper: 'helper' } }))
  await $.session.start(start)
  await $.command.run({
    command: 'router',
    args: 'plan',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  expect(await status($)).toMatch(/Plan: api/)
})

test('an API key in the settings env block counts as API billing', async ($, on) => {
  engine(on, world({ config: MAX, settings: { env: { ANTHROPIC_API_KEY: 'present' } } }))
  await $.session.start(start)
  expect(await status($)).toMatch(/Plan: api \(API billing in settings env\)/)
})
