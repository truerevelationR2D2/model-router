// `/router doctor`, free of `$`: turns what the router can see about itself
// into a list of checks, each with what is wrong and how to fix it. The
// register module gathers the facts; the tests feed them directly.

import type { PlanInfo } from './policy'

export type Status = 'ok' | 'warn' | 'fail' | 'info'

export type Check = { status: Status; name: string; detail: string; fix?: string }

export type Facts = {
  plan: PlanInfo
  mode: 'auto' | 'off' | 'pinned'
  routeEffort: boolean
  usage: { fiveHour?: number; sevenDay?: number; contextTokens?: number; cacheWarm?: boolean }
  file: { path?: string; openError?: string; writeFailures: number; lastWriteError?: string; waiting: number }
  agentsFailed: readonly string[]
  seen: { steps: number; completes: number; spawns: number; effortSteps: number }
  decisions: number
  bounds: { max?: string; min?: string }
  // Subagent model variables that are set, by name.
  overrides: Readonly<Record<string, string>>
}

const MARKS: Readonly<Record<Status, string>> = { ok: 'ok', warn: 'WARN', fail: 'FAIL', info: 'info' }

const planCheck = ({ plan }: Facts): Check => {
  if (plan.plan !== 'unknown') return { status: 'ok', name: 'Plan', detail: `${plan.plan} (${plan.source})` }
  // Unreadable settings could hide API billing, so the plan option can't
  // stand in for them: the settings file is what needs fixing.
  const unreadable = plan.source.startsWith('settings unreadable')

  return {
    status: 'warn',
    name: 'Plan',
    detail: `not detected (${plan.source}); Fable stays off`,
    fix: unreadable
      ? "Fix your Claude Code settings.json (it can't be read). Until then the plan option isn't used, since the settings could set API billing."
      : 'Set the plan option in the plugin settings to your plan.',
  }
}

const modeCheck = ({ mode }: Facts): Check => {
  if (mode === 'off') {
    return { status: 'warn', name: 'Mode', detail: 'routing is off', fix: 'Run /router auto. A model chosen by hand turns it off.' }
  }

  return { status: mode === 'pinned' ? 'info' : 'ok', name: 'Mode', detail: mode }
}

const usageCheck = ({ usage, plan, seen }: Facts): Check => {
  const hasBoth = usage.fiveHour !== undefined && usage.sevenDay !== undefined
  if (hasBoth) {
    return { status: 'ok', name: 'Usage reading', detail: `5-hour ${usage.fiveHour}%, weekly ${usage.sevenDay}%` }
  }
  if (usage.sevenDay !== undefined) {
    return {
      status: 'ok',
      name: 'Usage reading',
      detail: `weekly ${usage.sevenDay}%; your account reports no 5-hour window, so Fable is held to the weekly ceiling and the per-session turn limit`,
    }
  }
  if (plan.plan === 'api') {
    return { status: 'info', name: 'Usage reading', detail: 'none on API billing; Fable stays off' }
  }

  // The reading comes with the first model response, so before one it is
  // expected to be missing.
  if (seen.steps === 0) {
    return { status: 'info', name: 'Usage reading', detail: 'none until the first reply; Fable stays closed until then' }
  }

  return {
    status: 'warn',
    name: 'Usage reading',
    detail: 'no weekly reading yet, so Fable stays closed',
    fix: 'It appears after the first model response on a subscription. Run /router status after one reply.',
  }
}

const fileCheck = ({ file }: Facts): Check => {
  if (file.openError !== undefined) {
    return {
      status: 'fail',
      name: 'Decision file',
      detail: `could not be opened (${file.openError})`,
      fix: "The router couldn't read or save its session state when the session started. Run /reload-plugins or restart Claude Code.",
    }
  }
  if (file.path === undefined) {
    return { status: 'warn', name: 'Decision file', detail: 'no home folder found, so nothing is logged', fix: 'Set HOME or USERPROFILE.' }
  }
  if (file.writeFailures > 0) {
    return {
      status: 'warn',
      name: 'Decision file',
      detail: `${file.writeFailures} failed write(s), last: ${file.lastWriteError ?? 'unknown'}; ${file.waiting} line(s) waiting`,
      fix: 'Lines are kept and written with the next successful write. Check disk space and permissions.',
    }
  }

  return { status: 'ok', name: 'Decision file', detail: file.path }
}

const agentsCheck = ({ agentsFailed }: Facts): Check =>
  agentsFailed.length > 0
    ? {
        status: 'warn',
        name: 'Agents',
        detail: `not registered: ${agentsFailed.join(', ')}`,
        fix: 'Restart Claude Code. If it persists, run /reload-plugins and check /plugin for errors.',
      }
    : { status: 'ok', name: 'Agents', detail: 'scout, coder, reviewer and architect registered' }

const hooksCheck = ({ seen, mode }: Facts): Check => {
  if (seen.steps === 0 && seen.spawns === 0) {
    return { status: 'info', name: 'Hooks', detail: 'no turn or subagent has gone through the router yet this session' }
  }
  if (mode === 'off') return { status: 'info', name: 'Hooks', detail: 'seen, but routing is off' }

  return {
    status: 'ok',
    name: 'Hooks',
    detail: `${seen.steps} model request(s), ${seen.completes} finished turn(s), ${seen.spawns} subagent spawn(s) seen`,
  }
}

const effortCheck = ({ routeEffort, seen }: Facts): Check => {
  if (!routeEffort) return { status: 'info', name: 'Effort routing', detail: 'off (routeEffort option)' }
  if (seen.steps === 0) return { status: 'info', name: 'Effort routing', detail: 'on; no request seen yet to check' }
  if (seen.effortSteps === 0) {
    return {
      status: 'warn',
      name: 'Effort routing',
      detail: 'on, but no request carried a named effort level, so nothing can be adjusted',
      fix: 'The model in use may not take an effort setting, it may be sent an integer thinking budget, or CLAUDE_CODE_EFFORT_LEVEL is "auto" or "unset".',
    }
  }

  return { status: 'ok', name: 'Effort routing', detail: `on; ${seen.effortSteps} of ${seen.steps} request(s) carried an effort level` }
}

const cacheCheck = ({ usage, seen }: Facts): Check => {
  if (usage.contextTokens === undefined && seen.steps === 0) {
    return { status: 'info', name: 'Cache guard', detail: 'no context size until the first reply' }
  }
  if (usage.contextTokens === undefined) {
    return {
      status: 'warn',
      name: 'Cache guard',
      detail: 'no context size reading, so moves down are never held back',
      fix: 'Run /router status after a reply; if the size stays missing this Claude Code build does not report it.',
    }
  }
  if (usage.cacheWarm === undefined) {
    return {
      status: 'info',
      name: 'Cache guard',
      detail: `context ${usage.contextTokens} tokens; no cache reading yet, so moves down are not held back`,
    }
  }

  return { status: 'ok', name: 'Cache guard', detail: `context ${usage.contextTokens} tokens, cache ${usage.cacheWarm ? 'warm' : 'cold'}` }
}

// Tested on Claude Code 2.1.345: a model set at agent.spawn wins over both
// CLAUDE_CODE_SUBAGENT_MODEL and CLAUDE_CODE_SUBAGENT_MODEL_FORCE, so these
// only reach subagents the router leaves as they are.
const overridesCheck = ({ overrides }: Facts): Check => {
  const set = Object.entries(overrides)
  if (set.length === 0) return { status: 'ok', name: 'Subagent overrides', detail: 'no subagent model variable set' }

  return {
    status: 'info',
    name: 'Subagent overrides',
    detail: `${set.map(([name, value]) => `${name}=${value}`).join(', ')}; the router's choice still wins, so this only sets subagents it leaves alone`,
  }
}

const boundsCheck = ({ bounds }: Facts): Check =>
  bounds.max === undefined && bounds.min === undefined
    ? { status: 'ok', name: 'Model limits', detail: 'none set' }
    : { status: 'info', name: 'Model limits', detail: `strongest ${bounds.max ?? 'any'}, weakest ${bounds.min ?? 'any'}` }

const activityCheck = ({ decisions }: Facts): Check => ({
  status: 'info',
  name: 'Decisions this session',
  detail: `${decisions} routed turn(s) and subagent(s)`,
})

export const runChecks = (facts: Facts): Check[] => [
  planCheck(facts),
  modeCheck(facts),
  usageCheck(facts),
  fileCheck(facts),
  agentsCheck(facts),
  hooksCheck(facts),
  effortCheck(facts),
  cacheCheck(facts),
  overridesCheck(facts),
  boundsCheck(facts),
  activityCheck(facts),
]

const countOf = (checks: readonly Check[], status: Status): number => checks.filter(check => check.status === status).length

export function renderChecks(checks: readonly Check[]): string {
  const lines = checks.flatMap(check => [
    `[${MARKS[check.status]}] ${check.name}: ${check.detail}`,
    ...(check.fix === undefined ? [] : [`       fix: ${check.fix}`]),
  ])
  const summary = `${countOf(checks, 'ok')} ok, ${countOf(checks, 'warn')} warning(s), ${countOf(checks, 'fail')} failure(s)`

  return ['Router doctor', ...lines, summary].join('\n')
}
