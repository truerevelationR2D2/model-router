// Routes each turn of the main session to the model its prompt needs, and
// each generic or workflow subagent that names no model, or arrives set to
// Opus, to one, with Fable kept to plans that include it and to critical work
// under the usage ceilings.

import type { EngineInterface, Register, TurnUsage } from 'claude-code'

import type { ModelRouterDecision, ModelRouterLog, ModelRouterSession } from '../types'
import { agentSpecs, ARCHITECT_TYPE } from './agents'
import { cacheGuard, DEFAULT_RECENT } from './cache'
import type { Recent } from './cache'
import { familyOf } from './prices'
import { runChecks, renderChecks } from './doctor'
import { missOf } from './misses'
import type { Miss } from './misses'
import { asksForDeepThought, effortFor } from './effort'
import {
  emptyLog,
  loadLog,
  newDecisionFile,
  openDecisionFile,
  saveLog,
  withDecision,
  writeDecision,
  writeUsage,
} from './log'
import type { DecisionFile, SpawnDetail } from './log'
import { detectPlan, reasonOf } from './plan'
import {
  classify,
  fableGate,
  includesFable,
  isFamily,
  MODELS,
  modelFor,
  settle,
  TIERS,
  capsBelowFable,
  clampModel,
  fitHaiku,
  isLevel,
} from './policy'
import type { Bounds, Budget, FableGate, FableLimits, PlanInfo, RouterState, Tier } from './policy'
import { newestFiles, renderReport, summarize } from './report'

// A decision waiting for its turn. `queued` is a prompt typed over a running
// turn: it starts a turn later, in order, or is delivered into the running one.
// `during` is the turn it was typed over; undefined when sent while idle.
type Pending = {
  text: string
  tier: Tier
  model: string
  reason: string
  during?: string
  // The prompt asked for deep thinking: its effort is left as the session has it.
  keepEffort: boolean
}

type Reading = { budget: Budget; contextTokens?: number; cacheWarm?: boolean; cacheTtl?: '5m' | '1h' }

// What the router knows for the session. `session` and `log` are mirrored into
// the host's state so they survive a hot reload; the rest starts over.
type Router = {
  planSetting: string
  downgradeVotes: number
  limits: FableLimits
  plan: PlanInfo
  session: ModelRouterSession
  log: ModelRouterLog
  state: RouterState
  // Decided at prompt.submit and taken by the turn.start whose text matches,
  // so a prompt typed mid-turn never changes the running turn, and a turn
  // nobody decided (a notification, a scheduled task) runs on the session's.
  pending: Pending[]
  // The running main turn's model and tier; undefined runs it on the session's own.
  turnModel?: string
  turnTier?: Tier
  // The model the session had the running turn on before any rewrite, the
  // effort last sent for it, and whether the prompt asked to keep its effort.
  turnBaseline?: string
  turnEffort?: string
  turnKeepEffort: boolean
  // Whether this turn has been held to the bounds yet: a turn the router did
  // not decide is checked once, at its first main request.
  turnBoundsChecked: boolean
  // Whether the router moved the last finished main turn off the session's model.
  lastTurnRouted: boolean
  // Whether a main request has been seen on this session yet: the first one
  // writes the prompt with nothing to read, which is a cold start, not a miss.
  requested: boolean
  // Main-loop requests made in the running turn, for the cache guard.
  turnSteps: number
  // Cache misses seen on this turn's requests, written with its usage line.
  turnMisses: Miss[]
  // The model the prompt cache is on (the last main request's), what the last
  // finished turn ran on and with, and what a turn typically adds.
  cacheModel?: string
  lastTurnModel?: string
  lastTurnEffort?: string
  recent: Recent
  // Agents that failed to register, and how much has gone through each hook
  // this session, for /router doctor.
  agentsFailed: string[]
  seen: { steps: number; completes: number; spawns: number; effortSteps: number }
  // Per model family: when this session last finished a turn on it and how
  // big the conversation was then, so a move back to a model whose cache is
  // still warm is priced at the new part only.
  modelCaches: Record<string, { at: number; context: number }>
  architectModel: string
  // The person's maxTier and minTier.
  bounds: Bounds
  // Move the effort of routed turns, not only the model.
  routeEffort: boolean
  // Re-route generic spawns that arrive already set to Opus.
  rerouteOpus: boolean
  file: DecisionFile
}

// Generic subagent types, whose model says nothing about the task: the router
// picks one for them. Workflow agents are among them.
const ROUTED_TYPES = new Set(['general-purpose', 'claude', 'workflow-subagent'])

// Decisions for prompts that never get a turn of their own (delivered into a
// running one) go once this many are waiting.
const PENDING_MAX = 8

// How long a prompt cache entry lives after its last use.
const MINUTE_MS = 60_000
const TTL_MS = { '5m': 5 * MINUTE_MS, '1h': 60 * MINUTE_MS } as const

const num = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

const isTier = (value: string): value is Tier =>
  (TIERS as readonly string[]).includes(value)

// A value an earlier version stored may not have today's shape.
const isSession = (value: unknown): value is ModelRouterSession => {
  if (typeof value !== 'object' || value === null) return false
  const { mode, pin, fableTurns } = value as Record<string, unknown>

  return (
    (mode === 'auto' || mode === 'off' || mode === 'pinned') &&
    typeof pin === 'string' &&
    isTier(pin) &&
    typeof fableTurns === 'number' &&
    Number.isFinite(fableTurns)
  )
}

// Read fresh every time: the engine answers from memory, and a cached context
// size would let a turn that just grew past Haiku's cap through the guard.
async function readUsage($: EngineInterface): Promise<Reading> {
  try {
    const usage = await $.session.usage()
    const percent = (kind: string) =>
      usage.rateLimits.find(limit => limit.kind === kind)?.percentUsed

    return {
      budget: { fiveHour: percent('five_hour'), sevenDay: percent('seven_day') },
      contextTokens: usage.context.tokens,
      cacheWarm: usage.promptCache?.isWarm,
      cacheTtl: usage.promptCache?.ttl,
    }
  } catch {
    // No reading: fableGate keeps Fable closed and modelFor keeps off Haiku.
    return { budget: {} }
  }
}

const gateFor = (router: Router, budget: Budget): FableGate =>
  capsBelowFable(router.bounds)
    ? { ok: false, why: `maxTier is ${router.bounds.max}` }
    : fableGate(router.plan.plan, budget, router.session.fableTurns, router.limits)

// Spends one Fable use. Callers check the gate and call this in the same
// synchronous stretch, with no await between, so parallel spawns can't all
// pass the limit before any of them counts.
const spendFable = (router: Router): void => {
  router.session = { ...router.session, fableTurns: router.session.fableTurns + 1 }
}

// Saving is best effort: a decision is applied whether or not it could be
// stored, so a failing state store never lets a refused model through or
// drops a limit. Only its survival across a reload is lost.
export async function saveSession($: EngineInterface, router: Pick<Router, 'session'>): Promise<void> {
  try {
    await $.state.set({ plugin: 'model-router', key: 'session' }, router.session)
  } catch (error) {
    $.ui.log(`model-router: session not saved: ${reasonOf(error)}`, { to: 'debug' })
  }
}

// What a session starts from. A new session on the same plugin object (after
// /clear, say) has no stored values, and must not inherit the last one's
// Fable count, mode or turn state.
function resetSession(router: Router): void {
  router.session = { mode: 'auto', pin: 'code', fableTurns: 0 }
  router.state = {}
  router.pending = []
  router.turnModel = undefined
  router.turnTier = undefined
  router.turnBaseline = undefined
  router.turnEffort = undefined
  router.turnKeepEffort = false
  router.turnBoundsChecked = false
  router.turnMisses = []
  router.cacheModel = undefined
  router.lastTurnModel = undefined
  router.lastTurnEffort = undefined
  router.lastTurnRouted = false
  router.requested = false
  router.turnSteps = 0
  router.recent = DEFAULT_RECENT
  router.seen = { steps: 0, completes: 0, spawns: 0, effortSteps: 0 }
  router.modelCaches = {}
}

// `detail` goes to the decision file only, never to the session log.
async function record(
  $: EngineInterface,
  router: Router,
  decision: ModelRouterDecision,
  detail: SpawnDetail = {},
): Promise<void> {
  router.log = withDecision(router.log, decision)
  try {
    await saveLog($, router.log)
  } catch (error) {
    $.ui.log(`model-router: session log not saved: ${reasonOf(error)}`, { to: 'debug' })
  }
  await writeDecision($, router.file, decision, detail)
}

// Where decisions go, and what went wrong: an open failure and failed writes
// are told apart, and failed writes stay listed after a later good one.
function decisionFileText(file: DecisionFile): string {
  if (file.path === undefined) {
    return file.openError !== undefined
      ? `Decision file: not opened (${file.openError})`
      : 'Decision file: none (no home folder found)'
  }
  if (file.writeFailures === 0) return `Decision file: ${file.path}`
  const waiting = file.pending.length > 0 ? `; ${file.pending.length} line(s) waiting for the next write` : ''
  const plural = file.writeFailures === 1 ? '' : 's'

  return `Decision file: ${file.path}; ${file.writeFailures} failed write${plural} this session (last: ${file.lastWriteError ?? 'unknown'})${waiting}`
}

async function statusText($: EngineInterface, router: Router): Promise<string> {
  const { budget } = await readUsage($)
  const fable = gateFor(router, budget)
  const { limits, session, log } = router

  return [
    `Plan: ${router.plan.plan} (${router.plan.source})`,
    `Mode: ${session.mode}${session.mode === 'pinned' ? ` to ${session.pin}` : ''}`,
    `Last turn: ${router.turnModel ?? 'session model'}${router.turnTier ? ` (${router.turnTier})` : ''}`,
    `Fable: ${fable.ok ? 'available' : `off, ${fable.why}`}; ${session.fableTurns}/${limits.turnLimit} uses this session`,
    `Usage: 5-hour ${budget.fiveHour === undefined ? 'not reported' : `${budget.fiveHour}%`}, weekly ${budget.sevenDay ?? '?'}% (Fable ceilings ${limits.fiveHourCeiling}% / ${limits.weeklyCeiling}%)`,
    `Effort routing: ${router.routeEffort ? 'on' : 'off'}`,
    `Model limits: max ${router.bounds.max ?? 'none'}, min ${router.bounds.min ?? 'none'}`,
    ...Object.entries(await overridesOf($)).map(([name, value]) => `Set: ${name}=${value} (subagents the router leaves alone)`),
    decisionFileText(router.file),
    `Routed this session, by model: ${JSON.stringify(log.counts)}`,
    ...log.recent
      .slice(-5)
      .map(d => `  ${d.who.padEnd(8)} ${d.model.padEnd(6)} ${d.tier.padEnd(8)} ${d.reason}`),
  ].join('\n')
}

// A main-session request that wrote the conversation again: kept with the
// engine's likely causes for the turn's usage line. Observe only; a failure
// here never touches the request.
async function noteMiss($: EngineInterface, router: Router, usage: TurnUsage | null): Promise<void> {
  if (usage === null) return
  const first = !router.requested
  router.requested = true
  if (first) return
  try {
    const causes = missOf(usage, undefined) === undefined ? undefined : (await $.session.usage()).promptCache?.lastMissCauses
    const miss = missOf(usage, causes)
    if (miss !== undefined) router.turnMisses = [...router.turnMisses, miss]
  } catch (error) {
    $.ui.log(`model-router: cache miss not recorded: ${reasonOf(error)}`, { to: 'debug' })
  }
}

// The subagent model variables that are set, by name. The engine lists the
// variables a module reads, so each name is spelled out.
async function overridesOf($: EngineInterface): Promise<Record<string, string>> {
  const pairs: [string, string | undefined][] = [
    ['CLAUDE_CODE_SUBAGENT_MODEL', await $.env.get('CLAUDE_CODE_SUBAGENT_MODEL')],
    ['CLAUDE_CODE_SUBAGENT_MODEL_FORCE', await $.env.get('CLAUDE_CODE_SUBAGENT_MODEL_FORCE')],
    ['CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL', await $.env.get('CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL')],
  ]

  return Object.fromEntries(pairs.filter((pair): pair is [string, string] => pair[1] !== undefined && pair[1] !== ''))
}

// What the router can see about itself, as checks with a fix for each problem.
async function doctorText($: EngineInterface, router: Router): Promise<string> {
  const { budget, contextTokens, cacheWarm } = await readUsage($)
  const { file } = router

  return renderChecks(
    runChecks({
      plan: router.plan,
      mode: router.session.mode,
      routeEffort: router.routeEffort,
      usage: { fiveHour: budget.fiveHour, sevenDay: budget.sevenDay, contextTokens, cacheWarm },
      file: {
        path: file.path,
        openError: file.openError,
        writeFailures: file.writeFailures,
        lastWriteError: file.lastWriteError,
        waiting: file.pending.length,
      },
      agentsFailed: router.agentsFailed,
      seen: router.seen,
      decisions: Object.values(router.log.counts).reduce((sum, n) => sum + n, 0),
      overrides: await overridesOf($),
      bounds: router.bounds,
    }),
  )
}

// The savings report: this session's decision file, or with `all` every file
// in its folder. Waits for lines still being written first.
async function reportText($: EngineInterface, router: Router, all: boolean): Promise<string> {
  const path = router.file.path
  if (path === undefined) return 'Savings report: no decision file this session, so nothing was recorded.'
  try {
    await router.file.queue
    const readOne = async (file: string): Promise<string[]> => {
      if (!(await $.fs.exists(file))) return []
      const body = await $.fs.read(file)

      return typeof body === 'string' ? [body] : []
    }
    if (!all) return renderReport(summarize(await readOne(path)), 'this session')

    // Drops the file name: "C:/u/.claude/model-router/decisions/a.jsonl" gives
    // "C:/u/.claude/model-router/decisions"; a bare "a.jsonl" is left whole.
    // Try it: https://regex101.com/?regex=%5B%5C%5C%2F%5D%5B%5E%5C%5C%2F%5D*%24
    const folder = path.replace(/[\\/][^\\/]*$/, '')
    const entries = newestFiles(await $.fs.list(folder))
    const texts = (await Promise.all(entries.map(entry => readOne(`${folder}/${entry.name}`)))).flat()

    return renderReport(summarize(texts), 'recent sessions')
  } catch (error) {
    return `Savings report: could not read the decision files (${reasonOf(error)}).`
  }
}

// The architect is Fable wherever the plan includes it; agent.spawn moves each
// spawn to Opus while the gate is closed.
async function registerAgents($: EngineInterface, router: Router): Promise<void> {
  router.architectModel = includesFable(router.plan.plan) ? 'fable' : 'opus'
  router.agentsFailed = []
  for (const spec of agentSpecs(router.architectModel)) {
    await $.agent.register(spec).catch(error => {
      router.agentsFailed = [...router.agentsFailed, spec.name]
      $.ui.log(`model-router: agent ${spec.name} not registered: ${reasonOf(error)}`, {
        to: 'debug',
      })
    })
  }
}

async function routePrompt(
  $: EngineInterface,
  router: Router,
  text: string,
  during: string | undefined,
): Promise<Pending> {
  const { mode, pin } = router.session
  // A pin applies at once; it does not wait for downgrade votes.
  const settled =
    mode === 'pinned'
      ? { state: { current: pin }, tier: pin, reason: 'pinned' }
      : settle(router.state, classify(text), router.downgradeVotes)
  router.state = settled.state

  const { budget, contextTokens, cacheWarm, cacheTtl } = await readUsage($)
  // The guard prices the move that will really happen: inside the bounds,
  // and off Haiku when the conversation is too large for it.
  const picked = modelFor(settled.tier, gateFor(router, budget), contextTokens)
  const bounded = clampModel(picked.model, router.bounds)
  const fitted = fitHaiku(bounded.model, contextTokens)
  const wanted = {
    model: fitted.model,
    note: [picked.note, bounded.note, fitted.note].filter(note => note !== undefined).join('; ') || undefined,
  }
  const now = await $.clock.now()
  const held = router.modelCaches[familyOf(wanted.model) ?? wanted.model]
  const targetCached = held !== undefined && now - held.at < TTL_MS[cacheTtl ?? '5m'] ? held.context : 0
  // A move down that would cost more to rewrite the cache than it saves waits
  // for the cache to go cold. A pin applies at once.
  const hold =
    mode === 'pinned'
      ? { stay: false, note: undefined }
      : cacheGuard({
          from: router.cacheModel,
          to: wanted.model,
          context: contextTokens,
          warm: cacheWarm,
          recent: router.recent,
          ttl: cacheTtl,
          targetCached,
        })
  // A held turn is recorded by its family, like every other decision.
  const choice =
    hold.stay && router.cacheModel !== undefined
      ? { model: familyOf(router.cacheModel) ?? router.cacheModel, note: hold.note }
      : wanted
  const reason = choice.note ? `${settled.reason}; ${choice.note}` : settled.reason

  return { text, tier: settled.tier, model: choice.model, reason, during, keepEffort: asksForDeepThought(text) }
}

// The decision made for this turn's prompt.
// - Sent while idle: the newest entry with its text, since it starts its turn
//   at once. Everything decided before it either ran or was delivered into a
//   running turn, so all of that goes too.
// - Queued: among the entries with its text, those typed over the same turn as
//   the newest one, oldest first. A stale entry left by a prompt delivered into
//   an earlier turn never wins, and two identical prompts queued together run
//   in the order they were typed.
// Only the taken entry goes otherwise, so each queued prompt keeps its decision.
function takePending(router: Router, text: string): Pending | undefined {
  const newest = router.pending.findLastIndex(pending => pending.text === text)
  const latest = router.pending[newest]
  if (latest === undefined) return undefined
  if (latest.during === undefined) {
    router.pending = router.pending.slice(newest + 1)

    return latest
  }

  const index = router.pending.findIndex(
    pending => pending.text === text && pending.during === latest.during,
  )
  const taken = router.pending[index]
  router.pending = router.pending.filter((_, at) => at !== index)

  return taken
}

// Takes the decision made for this turn, checks it again against what is true
// now (a queued prompt may start long after it was decided), and records it.
async function startTurn($: EngineInterface, router: Router, text: string): Promise<void> {
  router.turnBaseline = undefined
  router.turnEffort = undefined
  router.turnKeepEffort = false
  router.turnBoundsChecked = false
  router.turnMisses = []
  router.turnSteps = 0
  const taken = takePending(router, text)
  if (taken === undefined || router.session.mode === 'off') {
    router.turnModel = undefined
    router.turnTier = undefined

    return
  }

  const { budget, contextTokens } = await readUsage($)
  let { model, reason } = taken
  if (isFamily(model, 'fable')) {
    // Checked and spent with no await between.
    const fable = gateFor(router, budget)
    if (fable.ok) {
      spendFable(router)
    } else {
      model = MODELS.code
      reason = `${reason}; ${fable.why}`
    }
  } else if (isFamily(model, 'haiku')) {
    const choice = modelFor('quick', { ok: false, why: 'not critical' }, contextTokens)
    if (choice.note !== undefined) reason = `${reason}; ${choice.note}`
    model = choice.model
  }
  const held = clampModel(model, router.bounds)
  if (held.note !== undefined) {
    model = held.model
    reason = `${reason}; ${held.note}`
  }
  const fit = fitHaiku(model, contextTokens)
  if (fit.note !== undefined) {
    model = fit.model
    reason = `${reason}; ${fit.note}`
  }
  router.turnBoundsChecked = true
  router.turnModel = model
  router.turnTier = taken.tier
  router.turnKeepEffort = taken.keepEffort
  $.ui.status(`router: ${model} (${taken.tier})`)
  await saveSession($, router)
  await record($, router, { at: await $.clock.now(), who: 'turn', tier: taken.tier, model, reason })
}

// The model a spawn would run on if left alone and named none: its
// definition's model for the router's own agents, the parent's for the
// generic types, which inherit it. Any other type's definition can't be seen
// from a spawn, so its model is unknown.
function definedModel(router: Router, type: string, parent: string): string | undefined {
  const own = agentSpecs(router.architectModel).find(spec => `model-router:${spec.name}` === type)
  if (own !== undefined) return own.model

  return ROUTED_TYPES.has(type) ? parent : undefined
}

const bounded = (bounds: Bounds): boolean => bounds.max !== undefined || bounds.min !== undefined

// A turn the router did not decide (a slash command, a notification, a
// scheduled task, a prompt whose routing failed) still runs inside the bounds:
// its session model is held to them at its first main request.
async function holdUnrouted($: EngineInterface, router: Router, sessionModel: string): Promise<void> {
  const held = clampModel(sessionModel, router.bounds)
  if (held.note === undefined) return

  let { model } = held
  let reason = `undecided turn on ${sessionModel}; ${held.note}`
  const { contextTokens } = await readUsage($)
  const fit = fitHaiku(model, contextTokens)
  if (fit.note !== undefined) {
    model = fit.model
    reason = `${reason}; ${fit.note}`
  }
  if (isFamily(sessionModel, model)) return
  router.turnModel = model
  $.ui.status(`router: ${model} (held)`)
  await saveSession($, router)
  await record($, router, { at: await $.clock.now(), who: 'turn', tier: 'capped', model, reason })
}

// The model a spawn should run on, or undefined to leave it as asked.
// A generic spawn is routed when it names no model, or when it arrives set to
// Opus: the logs showed most generic and workflow spawns reach this hook
// already on Opus though nobody named it, so Opus there is a default, not a
// choice. Such a spawn is only ever moved down: never to Fable. A pinned
// session leaves it on Opus, and one that stays in the Opus family keeps the
// exact id it asked for.
async function spawnModel(
  $: EngineInterface,
  router: Router,
  spawn: { model?: string; subagentType: string; description: string; prompt: string },
): Promise<{ model?: string; tier: string; reason: string } | undefined> {
  const named =
    spawn.model ??
    (spawn.subagentType === ARCHITECT_TYPE ? router.architectModel : undefined)
  const asksFable = named !== undefined && isFamily(named, 'fable')
  const setToOpus = spawn.model !== undefined && isFamily(spawn.model, 'opus')
  // With the router off only the Fable check applies.
  const routes =
    router.session.mode !== 'off' &&
    ROUTED_TYPES.has(spawn.subagentType) &&
    (spawn.model === undefined || (setToOpus && router.rerouteOpus && router.session.mode !== 'pinned'))
  if (!asksFable && !routes) return undefined

  const { budget } = await readUsage($)
  // From here to the spend there is no await: check and spend are one step.
  const fable = gateFor(router, budget)
  if (asksFable) {
    if (!fable.ok) {
      return { model: MODELS.code, tier: 'critical', reason: `${spawn.subagentType} off Fable: ${fable.why}` }
    }
    spendFable(router)

    return { tier: 'critical', reason: `${spawn.subagentType} on Fable` }
  }

  // The prompt leads: the quick rules read the start of the text.
  const verdict = classify(`${spawn.prompt}\n${spawn.description}`)
  const classified: Tier = verdict.kind === 'tier' ? verdict.tier : 'standard'
  const tier: Tier = setToOpus && classified === 'critical' ? 'code' : classified
  // A subagent starts with an empty context, so Haiku's cap never binds here.
  const choice = modelFor(tier, fable, 0)
  if (choice.model === MODELS.critical) spendFable(router)
  const asked = setToOpus ? ' (asked opus)' : ''
  // Staying in the family asked for keeps the exact id asked for.
  const keep = spawn.model !== undefined && isFamily(spawn.model, choice.model)

  return {
    model: keep ? undefined : choice.model,
    tier,
    reason: `${spawn.subagentType}: ${verdict.reason}${asked}`,
  }
}

export const register: Register = (on, options) => {
  const router: Router = {
    planSetting: typeof options.plan === 'string' ? options.plan : 'auto',
    downgradeVotes: Math.max(1, num(options.downgradeVotes, 2)),
    limits: {
      weeklyCeiling: num(options.fableWeeklyCeiling, 50),
      fiveHourCeiling: num(options.fableFiveHourCeiling, 70),
      turnLimit: num(options.fableTurnLimit, 6),
    },
    plan: { plan: 'unknown', source: 'not detected yet' },
    session: { mode: 'auto', pin: 'code', fableTurns: 0 },
    log: emptyLog(),
    state: {},
    pending: [],
    turnKeepEffort: false,
    turnBoundsChecked: false,
    lastTurnRouted: false,
    requested: false,
    turnSteps: 0,
    turnMisses: [],
    recent: DEFAULT_RECENT,
    agentsFailed: [],
    seen: { steps: 0, completes: 0, spawns: 0, effortSteps: 0 },
    modelCaches: {},
    architectModel: 'opus',
    // Fable is too dear to be a floor, so minTier stops at Opus.
    bounds: {
      ...(isLevel(options.maxTier) ? { max: options.maxTier } : {}),
      ...(isLevel(options.minTier) && options.minTier !== 'fable' ? { min: options.minTier } : {}),
    },
    routeEffort: options.routeEffort !== false,
    rerouteOpus: options.rerouteOpusSubagents !== false,
    file: newDecisionFile(),
  }

  // Also runs after a hot reload: the session values come back from the host.
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // A failed read is a session with nothing stored: setup goes on, so the
    // command, agents and plan are there for /router doctor to report from.
    const stored = await $.state
      .get({ plugin: 'model-router', key: 'session' })
      .then(({ value }) => value)
      .catch((error: unknown) => {
        $.ui.log(`model-router: session not read: ${reasonOf(error)}`, { to: 'debug' })

        return undefined
      })
    if (isSession(stored)) router.session = stored
    else resetSession(router)
    router.log = await loadLog($).catch(() => emptyLog())
    await openDecisionFile($, router.file)
    router.plan = await detectPlan($, router.planSetting)
    await registerAgents($, router)
    await $.command.register({
      name: 'router',
      description:
        'Model router: status | doctor | report [all] | auto | off | pin <quick|standard|code|critical> | plan',
    })
    $.ui.status(`router: ${router.session.mode === 'off' ? 'off' : router.plan.plan}`)

    return started
  })

  on('prompt.submit', async ($, e, next) => {
    const isPersons = ['composer', 'bridge', 'sdk'].includes(e.origin.kind)
    const skip =
      e.command !== undefined ||
      e.isMeta === true ||
      !isPersons ||
      router.session.mode === 'off'
    if (!skip) {
      try {
        const pending = await routePrompt($, router, e.text, e.turnId)
        router.pending = [...router.pending, pending].slice(-PENDING_MAX)
      } catch (error) {
        // Routing fails open: the turn runs on the session's own model.
        $.ui.log(`model-router: routing skipped: ${reasonOf(error)}`, { to: 'debug' })
      }
    }

    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      try {
        await startTurn($, router, e.text)
      } catch (error) {
        router.turnModel = undefined
        router.turnTier = undefined
        // Still held to the bounds at its first request.
        router.turnBoundsChecked = false
        $.ui.log(`model-router: turn not routed: ${reasonOf(error)}`, { to: 'debug' })
      }
    }

    return next(e)
  })

  // Every model request of the main loop in this turn goes to the turn's
  // model, so a turn never switches mid-way and its cache stays warm. The
  // effort is moved the same way, a step at a time (a rewrite lasts one step).
  on('turn.step', async function* ($, e, next) {
    const isMain = e.agentId === undefined
    if (isMain) {
      router.turnSteps += 1
      router.turnBaseline ??= e.model
      router.seen = {
        ...router.seen,
        steps: router.seen.steps + 1,
        // Only a named level can be routed; an integer budget can't.
        effortSteps: router.seen.effortSteps + (typeof e.effort === 'string' ? 1 : 0),
      }
    }
    if (isMain && !router.turnBoundsChecked && router.session.mode !== 'off') {
      router.turnBoundsChecked = true
      await holdUnrouted($, router, e.model)
    }
    // A Haiku turn whose conversation grows past Haiku's window mid-turn (a
    // large file read, say) moves to the next model for the rest of the turn.
    const onHaiku = router.turnModel
    if (isMain && router.session.mode !== 'off' && onHaiku !== undefined && isFamily(onHaiku, 'haiku')) {
      const fit = fitHaiku(onHaiku, (await readUsage($)).contextTokens)
      if (fit.note !== undefined) {
        router.turnModel = fit.model
        await record($, router, {
          at: await $.clock.now(),
          who: 'turn',
          tier: router.turnTier ?? 'capped',
          model: fit.model,
          reason: `mid-turn: ${fit.note}`,
        })
      }
    }
    const model = router.turnModel
    const skip = !isMain || router.session.mode === 'off' || model === undefined
    if (isMain && skip) {
      router.cacheModel = e.model
      // The effort actually sent, so the usage line never reads a turn the
      // router left alone as an effort change.
      router.turnEffort = typeof e.effort === 'string' ? e.effort : router.turnEffort
    }
    if (skip) {
      const result = yield* next(e)
      if (isMain) await noteMiss($, router, result.usage)

      return result
    }

    const swap = !isFamily(e.model, model)
    router.cacheModel = swap ? model : e.model
    const level =
      // Asking for deep thought lifts the caps but never drops a critical
      // turn below its floor.
      router.routeEffort && router.turnTier !== undefined && (!router.turnKeepEffort || router.turnTier === 'critical')
        ? effortFor(router.turnTier, e.effort)
        : undefined
    router.turnEffort = level ?? (typeof e.effort === 'string' ? e.effort : undefined)
    const forwarded =
      !swap && level === undefined
        ? e
        : { ...e, ...(swap ? { model } : {}), ...(level === undefined ? {} : { effort: level }) }
    const result = yield* next(forwarded)
    await noteMiss($, router, result.usage)

    return result
  })

  // What a finished main-session turn used, for the savings report. Observe
  // only: the answer passes through untouched, and a failure here never
  // touches the turn.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined) router.seen = { ...router.seen, completes: router.seen.completes + 1 }
    if (e.agentId === undefined && e.usage !== undefined) {
      try {
        const usage = e.usage
        // The router moved this turn when it ran on a model it set, other than
        // the one the session had the turn on.
        const moved =
          router.turnModel !== undefined && !isFamily(usage.model, familyOf(router.turnBaseline ?? usage.model) ?? usage.model)
        const written = usage.cache_creation_input_tokens
        const hour = usage.ephemeral_1h_input_tokens ?? 0
        await writeUsage($, router.file, {
          at: await $.clock.now(),
          tier: router.turnTier ?? 'unrouted',
          model: usage.model,
          baseline: router.turnBaseline ?? usage.model,
          routed: router.turnModel !== undefined,
          prevRouted: router.lastTurnRouted,
          routerSwitch: moved || router.lastTurnRouted,
          effort: router.turnEffort,
          switched: router.lastTurnModel !== undefined && !isFamily(usage.model, router.lastTurnModel),
          effortChanged:
            router.lastTurnEffort !== undefined &&
            router.turnEffort !== undefined &&
            router.lastTurnEffort !== router.turnEffort,
          input: usage.input_tokens,
          output: usage.output_tokens,
          cacheRead: usage.cache_read_input_tokens,
          cacheWrite5m: Math.max(0, written - hour),
          cacheWrite1h: hour,
          ...(router.turnMisses.length > 0 ? { misses: router.turnMisses } : {}),
        })
        router.lastTurnModel = usage.model
        router.lastTurnEffort = router.turnEffort
        router.lastTurnRouted = moved
        router.recent = { output: usage.output_tokens, fresh: usage.input_tokens, requests: Math.max(1, router.turnSteps) }
        const { contextTokens } = await readUsage($)
        if (contextTokens !== undefined) {
          router.modelCaches = {
            ...router.modelCaches,
            [familyOf(usage.model) ?? usage.model]: { at: await $.clock.now(), context: contextTokens },
          }
        }
      } catch (error) {
        $.ui.log(`model-router: usage not recorded: ${reasonOf(error)}`, { to: 'debug' })
      }
    }

    return done
  })

  // The Fable check runs even with the router off: turning routing off is
  // never a way past the plan, the ceilings or the limit. A hook that throws
  // here is skipped by the engine and the spawn starts as asked.
  on('agent.spawn', async ($, e, next) => {
    router.seen = { ...router.seen, spawns: router.seen.spawns + 1 }
    const detail: SpawnDetail = {
      type: e.subagentType,
      asked: e.model,
      parent: e.parentModel,
      workflow: e.workflow?.runId,
    }
    // A resumed agent keeps its model; the engine ignores a rewrite of it.
    if (e.resume !== undefined) {
      await writeDecision($, router.file, {
        at: await $.clock.now(),
        who: 'subagent',
        tier: 'kept',
        model: e.model ?? 'unset',
        reason: `${e.subagentType}: resumed, keeps its model`,
      }, { ...detail, kind: 'resume' })

      return next(e)
    }
    // A fork always runs on its parent's model; one taken from a Fable main
    // turn still counts against the session's Fable limit, and is recorded in
    // the session log too so the Fable count can be explained.
    if (e.fork) {
      const fromMain = e.parentAgentId === undefined
      const spends = fromMain && router.turnModel !== undefined && isFamily(router.turnModel, 'fable')
      if (spends) spendFable(router)
      const decision = {
        at: await $.clock.now(),
        who: 'subagent' as const,
        tier: 'kept',
        model: e.parentModel,
        reason: spends ? 'fork of a Fable turn: one Fable use' : 'fork: runs on its parent model',
      }
      if (spends) {
        await saveSession($, router)
        await record($, router, decision, { ...detail, kind: 'fork' })
      } else {
        await writeDecision($, router.file, decision, { ...detail, kind: 'fork' })
      }

      return next(e)
    }

    const found = await spawnModel($, router, e)
    // The bounds hold every new subagent but forks and resumes, which the
    // engine keeps on their model; routing off leaves them as asked too.
    const base = found?.model ?? e.model ?? definedModel(router, e.subagentType, e.parentModel)
    const held = router.session.mode === 'off' || base === undefined ? undefined : clampModel(base, router.bounds)
    const routed =
      held?.note === undefined
        ? found
        : {
            model: held.model,
            tier: found?.tier ?? 'capped',
            reason: `${found?.reason ?? `${e.subagentType}: asked ${base}`}; ${held.note}`,
          }
    if (routed === undefined) {
      // Not routed, but logged to the file, so the log shows every model's source.
      await writeDecision($, router.file, {
        at: await $.clock.now(),
        who: 'subagent',
        tier: 'kept',
        model: e.model ?? 'unset',
        reason: base === undefined && bounded(router.bounds)
          ? `${e.subagentType}: left as asked; its definition's model can't be seen, so the limits don't apply`
          : `${e.subagentType}: left as asked`,
      }, detail)

      return next(e)
    }
    await saveSession($, router)
    await record($, router, {
      at: await $.clock.now(),
      who: 'subagent',
      tier: routed.tier,
      model: routed.model ?? e.model ?? router.architectModel,
      reason: routed.reason,
    }, detail)

    return next(routed.model === undefined ? e : { ...e, model: routed.model })
  })

  // A model the person picks (/model, the picker, /config, the SDK) wins: the
  // router stands down until /router auto. An automatic fallback ends the
  // routing of the running turn only, so later steps stay on the fallback;
  // the next turn is decided afresh.
  on('classic.PostModelSwitch', async ($, e, next) => {
    if (e.source === 'command' || e.source === 'picker' || e.source === 'sdk') {
      router.session = { ...router.session, mode: 'off' }
      router.pending = []
      router.turnModel = undefined
      router.turnTier = undefined
      await saveSession($, router)
      $.ui.status('router: off (model set by hand)')
    } else if (e.source === 'auto') {
      router.turnModel = undefined
      $.ui.status('router: fallback in effect for this turn')
    }

    return next(e)
  })

  on('command.run', { command: 'router' }, async ($, e) => {
    const [verb = 'status', arg = ''] = e.args.trim().toLowerCase().split(/\s+/)

    if (verb === 'auto' || verb === 'off') {
      router.session = { ...router.session, mode: verb }
      if (verb === 'off') {
        router.pending = []
        router.turnModel = undefined
        router.turnTier = undefined
      }
      await saveSession($, router)
      $.ui.status(`router: ${verb}`)

      return { text: `Router ${verb === 'auto' ? 'on' : 'off'}.` }
    }
    if (verb === 'pin') {
      if (!isTier(arg)) return { text: `Pin to one of: ${TIERS.join(', ')}.` }
      router.session = { ...router.session, mode: 'pinned', pin: arg }
      await saveSession($, router)

      return { text: `Router pinned to ${arg} from the next turn; Fable rules still apply.` }
    }
    if (verb === 'plan') {
      router.plan = await detectPlan($, router.planSetting)
      await registerAgents($, router)

      return { text: `Plan: ${router.plan.plan} (${router.plan.source}); architect on ${router.architectModel}.` }
    }
    if (verb === 'doctor') return { text: await doctorText($, router) }
    if (verb === 'report') return { text: await reportText($, router, arg === 'all') }
    if (verb !== 'status' && verb !== '') {
      return { text: `Unknown /router command "${verb.slice(0, 20)}". Use status, doctor, report [all], auto, off, pin <tier> or plan.` }
    }

    return { text: await statusText($, router) }
  })
}
