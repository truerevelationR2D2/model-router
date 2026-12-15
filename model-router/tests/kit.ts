// The engine the tests stand on. Nothing sits beneath the plugin under test:
// these hooks answer for the engine, so each test states the world it needs.

import { mock } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, PromptCacheMissCause } from 'claude-code'

export type Limits = { kind: string; percentUsed: number }[]

export type World = {
  // ~/.claude.json's text.
  config: string
  limits: Limits
  tokens?: number
  // Whether the prompt cache is warm; undefined leaves it out of the reading.
  cacheWarm?: boolean
  // What the merged settings hold (apiKeyHelper, env).
  settings?: Record<string, unknown>
  // The model family each main-loop step was sent to.
  seen: string[]
  // The effort each main-loop step was sent with (undefined: none).
  efforts: (string | undefined)[]
  // Files the plugin wrote, by path (the decision log).
  files: Record<string, string>
  // When set, every fs.write throws this message.
  failWrites?: string
  // This many of the next fs.write calls throw, then writes succeed again.
  failNext?: number
  // What each request reports reading and writing, and the engine's causes
  // for the latest cache miss.
  stepCache?: { read: number; write: number; hour?: number }
  missCauses?: PromptCacheMissCause[]
  // Environment variables beyond the profile folder.
  env?: Record<string, string>
  // Set (to false) to watch the session value; once true the host has no
  // stored session, as at the start of a new one.
  noSession?: boolean
}

export const account = (organizationType: string, organizationRateLimitTier = '') =>
  JSON.stringify({ oauthAccount: { organizationType, organizationRateLimitTier } })

export const MAX = account('claude_max', 'default_claude_max_5x')

// Both windows, as most accounts report them.
export const HEADROOM: Limits = [
  { kind: 'seven_day', percentUsed: 10 },
  { kind: 'five_hour', percentUsed: 10 },
]

export const THREAT = 'Draft the threat model for the edge collector and its key rotation'

export const REFACTOR = 'refactor the topology loader in src/topology.ts'

export const start = { cwd: 'C:/work', surface: null, isInteractive: false }

export const world = (partial: Partial<World> = {}): World => ({
  config: MAX,
  limits: HEADROOM,
  seen: [],
  efforts: [],
  files: {},
  ...partial,
})

// Returns the mock clock, for tests that move time on.
export function engine(on: On, w: World) {
  mock.env(on, { USERPROFILE: 'C:/Users/test', ...w.env })
  const clock = mock.clock(on, { now: 1_000 })
  on('settings.read', () => ({ value: w.settings ?? {} }))
  if (w.noSession !== undefined) {
    on('state.get', async (_, e, next) => (w.noSession === true && e.key === 'session' ? { value: { value: undefined, version: 0 } } : await next(e)))
  }
  // The engine hands paths over in the platform's own spelling (backslashes on
  // Windows); files are kept under one spelling so a reload finds its file.
  const norm = (path: string) => path.replace(/\\/g, '/')
  // The global config always exists; any other file only once written.
  on('fs.exists', (_, e) => ({ value: e.path.endsWith('.claude.json') || norm(e.path) in w.files }))
  on('fs.read', (_, e) => ({ value: w.files[norm(e.path)] ?? w.config }))
  on('fs.write', (_, e) => {
    if (w.failWrites !== undefined) throw new Error(w.failWrites)
    if ((w.failNext ?? 0) > 0) {
      w.failNext = (w.failNext ?? 0) - 1
      throw new Error('EBUSY: resource busy')
    }
    w.files[norm(e.path)] = e.text

    return { value: undefined }
  })
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: w.tokens ?? 1_000, window: 1_000_000 },
      rateLimits: w.limits,
      ...(w.cacheWarm === undefined && w.missCauses === undefined
        ? {}
        : { promptCache: { isWarm: w.cacheWarm ?? true, ttl: '1h', ...(w.missCauses ? { lastMissCauses: w.missCauses } : {}) } }),
    },
  }))
  on('agent.register', (_, e) => ({ value: { agent: `model-router:${e.name}` } }))
  on('command.register', () => ({ value: { command: 'router' } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    // The family only: a request already on the right family keeps its full id.
    w.seen.push(['haiku', 'sonnet', 'opus', 'fable'].find(f => e.model.includes(f)) ?? e.model)
    w.efforts.push(e.effort === undefined ? undefined : String(e.effort))

    const usage =
      w.stepCache === undefined
        ? null
        : {
            model: e.model,
            input_tokens: 10,
            output_tokens: 10,
            cache_read_input_tokens: w.stepCache.read,
            cache_creation_input_tokens: w.stepCache.write,
            ephemeral_1h_input_tokens: w.stepCache.hour ?? 0,
          }

    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('agent.spawn', (_, e) => ({ model: e.model ?? 'unset' }))
  on('classic.PostModelSwitch', () => ({}))

  return clock
}

type Kind = 'composer' | 'sdk' | 'task-notification' | 'scheduled-trigger'

export async function submit($: Engine, text: string, kind: Kind = 'composer', turnId?: string) {
  await $.prompt.submit({ text, origin: { kind }, wait: false, ...(turnId ? { turnId } : {}) } as never)
}

// Requests arrive on the session's model, Opus, unless `model` says otherwise.
export async function step(
  $: Engine,
  turnId: string,
  index: number,
  model = 'claude-opus-5-5',
  effort?: string | number,
) {
  for await (const _ of $.turn.step({ turnId, index, model, messageCount: 3, effort } as never)) {
    // drain
  }
}

// Ends a main-loop turn with the tokens the API reported for it.
export async function complete(
  $: Engine,
  turnId: string,
  model: string,
  tokens: { input?: number; output?: number; read?: number; write?: number; hour?: number } = {},
) {
  await $.turn.complete({
    turnId,
    answer: 'done',
    durationMs: 10,
    isAborted: false,
    reason: 'answer',
    usage: {
      model,
      input_tokens: tokens.input ?? 1_000_000,
      output_tokens: tokens.output ?? 100_000,
      cache_read_input_tokens: tokens.read ?? 0,
      cache_creation_input_tokens: tokens.write ?? 0,
      ...(tokens.hour === undefined ? {} : { ephemeral_5m_input_tokens: (tokens.write ?? 0) - tokens.hour, ephemeral_1h_input_tokens: tokens.hour }),
    },
  } as never)
}

// Submits `text`, starts its turn and runs its first step on Sonnet, so a
// rewrite to another family shows; the turn is left open for more steps.
export async function openTurn($: Engine, turnId: string, text: string) {
  await submit($, text)
  await $.turn.start({ text, turnId } as never)
  await step($, turnId, 0, 'claude-sonnet-5-5')
}

export async function turn($: Engine, turnId: string, text: string) {
  await $.turn.start({ text, turnId } as never)
  await step($, turnId, 0)
}

export const spawn = (subagentType: string, prompt: string, model?: string, extra: Record<string, unknown> = {}) =>
  ({
    tool_use_id: 't1',
    prompt,
    description: 'task',
    subagentType,
    provider: { plugin: 'engine', tier: 'core' },
    model,
    parentModel: 'claude-opus-5-5',
    background: false,
    fork: false,
    ...extra,
  }) as never

// The decision log's lines, parsed, from whichever file the plugin wrote it to.
export const logLines = (w: World): Record<string, unknown>[] =>
  Object.entries(w.files)
    .filter(([path]) => path.includes('model-router') && path.endsWith('.jsonl'))
    .flatMap(([, text]) => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)))

export async function switchModel($: Engine, source: 'command' | 'picker' | 'sdk' | 'auto') {
  await $.classic.PostModelSwitch({
    from_model: 'claude-opus-5-5',
    to_model: 'claude-sonnet-5-5',
    requested_model: source === 'auto' ? null : 'sonnet',
    source,
  } as never)
}

export async function status($: Engine): Promise<string> {
  const { text } = await $.command.run({
    command: 'router',
    args: 'status',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })

  return text ?? ''
}
