// Which plan the session bills to. API billing in any form wins over a
// subscription record, because a stale oauthAccount can outlive a switch to
// an API key, a key helper or a cloud provider.

import type { EngineInterface } from 'claude-code'

import { parsePlan, PLANS } from './policy'
import type { Plan, PlanInfo } from './policy'

const isPlan = (value: string): value is Plan =>
  (PLANS as readonly string[]).includes(value)

export const isSet = (value: unknown): boolean =>
  typeof value === 'string' && value !== '' && value !== '0'

// A provider switch is on only when truthy, the way Claude Code reads it:
// CLAUDE_CODE_USE_BEDROCK=false (or off, no) leaves the session on its
// subscription.
export const isOn = (value: unknown): boolean =>
  typeof value === 'string' && /^(1|true|yes|on)$/i.test(value.trim())

export const reasonOf = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 80)

// The settings' own `env` block and key helper; presence only, the values are
// never kept.
async function settingsBillApi($: EngineInterface): Promise<string | undefined> {
  const helper = await $.settings.read({ key: 'apiKeyHelper' })
  if (isSet(helper)) return 'apiKeyHelper in settings'

  const env = await $.settings.read({ key: 'env' })
  if (typeof env !== 'object' || env === null) return undefined
  const vars = env as Record<string, unknown>
  const keys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']
  const switches = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']
  const billed = keys.some(name => isSet(vars[name])) || switches.some(name => isOn(vars[name]))

  return billed ? 'API billing in settings env' : undefined
}

// API billing is checked first, so a plan set by hand before a switch to an API
// key can never turn Fable back on; then the setting; then the global config.
export async function detectPlan($: EngineInterface, setting: string): Promise<PlanInfo> {
  const billed = await apiBilling($)
  if (billed !== undefined) return billed

  if (setting !== 'auto' && isPlan(setting)) {
    return { plan: setting, source: 'plugin setting' }
  }
  const detected = await subscriptionPlan($)
  if (setting === 'auto') return detected

  return { ...detected, source: `${detected.source}; plan setting "${setting.slice(0, 20)}" not recognised` }
}

async function apiBilling($: EngineInterface): Promise<PlanInfo | undefined> {
  const thirdParty =
    isOn(await $.env.get('CLAUDE_CODE_USE_BEDROCK')) ||
    isOn(await $.env.get('CLAUDE_CODE_USE_VERTEX')) ||
    isOn(await $.env.get('CLAUDE_CODE_USE_FOUNDRY'))
  if (thirdParty) return { plan: 'api', source: 'third-party provider' }

  // Presence only: the values are never kept.
  const hasKey =
    isSet(await $.env.get('ANTHROPIC_API_KEY')) ||
    isSet(await $.env.get('ANTHROPIC_AUTH_TOKEN'))
  if (hasKey) return { plan: 'api', source: 'API key in environment' }

  try {
    const billed = await settingsBillApi($)

    return billed === undefined ? undefined : { plan: 'api', source: billed }
  } catch (error) {
    // Unreadable settings can't prove a subscription either.
    return { plan: 'unknown', source: `settings unreadable (${reasonOf(error)})` }
  }
}

async function subscriptionPlan($: EngineInterface): Promise<PlanInfo> {
  const configDir = await $.env.get('CLAUDE_CONFIG_DIR')
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  const path = isSet(configDir)
    ? `${configDir}/.claude.json`
    : home !== undefined
      ? `${home}/.claude.json`
      : undefined
  if (path === undefined) return { plan: 'unknown', source: 'no home directory' }

  try {
    if (!(await $.fs.exists(path))) {
      return { plan: 'unknown', source: 'global config not found' }
    }
    const text = await $.fs.read(path)

    return parsePlan(typeof text === 'string' ? text : undefined, 'global config is not text')
  } catch (error) {
    return { plan: 'unknown', source: `global config unreadable (${reasonOf(error)})` }
  }
}
