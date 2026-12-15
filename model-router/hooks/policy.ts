// The routing policy, free of `$`: classify a prompt, settle the turn's tier
// with hysteresis, gate Fable by plan and budget, and read the plan from the
// global config. register.ts feeds it what the engine knows; the tests feed
// it directly.

export type Tier = 'quick' | 'standard' | 'code' | 'critical'

export const TIERS: readonly Tier[] = ['quick', 'standard', 'code', 'critical']

export type Plan =
  | 'pro'
  | 'max5x'
  | 'max20x'
  | 'ultra'
  | 'team-premium'
  | 'team-standard'
  | 'api'
  | 'unknown'

export const PLANS: readonly Plan[] = [
  'pro',
  'max5x',
  'max20x',
  'ultra',
  'team-premium',
  'team-standard',
  'api',
  'unknown',
]

export type PlanInfo = { plan: Plan; source: string }

export type Verdict =
  | { kind: 'tier'; tier: Tier; reason: string }
  | { kind: 'continue'; reason: string }

export type Budget = { fiveHour?: number; sevenDay?: number }

export type FableLimits = {
  weeklyCeiling: number
  fiveHourCeiling: number
  turnLimit: number
}

export type FableGate = { ok: true } | { ok: false; why: string }

export type RouterState = {
  current?: Tier
  lower?: { tier: Tier; votes: number }
}

export const MODELS: Readonly<Record<Tier, string>> = {
  quick: 'haiku',
  standard: 'sonnet',
  code: 'opus',
  critical: 'fable',
}

// Plans whose limits include Fable; on every other plan Fable bills to usage
// credits from the first token, so the router never picks it there.
const FABLE_PLANS: ReadonlySet<Plan> = new Set<Plan>([
  'max5x',
  'max20x',
  'ultra',
  'team-premium',
])

export const includesFable = (plan: Plan): boolean => FABLE_PLANS.has(plan)

// Above this many input tokens a request stays off Haiku: its window is the
// smallest, and a request that does not fit fails outright.
export const HAIKU_CONTEXT_CAP = 150_000

const RANK: Readonly<Record<Tier, number>> = {
  quick: 0,
  standard: 1,
  code: 2,
  critical: 3,
}

type Rule = readonly [RegExp, string]

// One or more approval phrases and nothing else: "yes", "yes, go ahead", "ok go".
const APPROVAL =
  /^(?:(?:y|yes|yep|yeah|sure|ok|okay|go|go ahead|go for it|do it|please|please do|proceed|continue|keep going|carry on|sounds good|approved?|lgtm|ship it|do that)[\s,.!]*)+$/i

// "ok, now do the same for the parser": more of what the last turn did. Short,
// and checked only after the critical and code rules found nothing.
const FOLLOW_UP =
  /^(?:(?:ok|okay|yes|great|thanks|cool|nice|perfect)[\s,.!]+)?(?:now |also |then )?(?:do|repeat|apply) (?:the same|that|it|this)\b/i

const APPROVAL_MAX = 60
const FOLLOW_UP_MAX = 60

// Paths and file names say where, not what: "fix the typo in
// docs/architecture.md" is not architecture work.
// A path is told by its shape: a leading root, drive, ~, ./ or ../, two or
// more separators, or a file extension. Two words joined by one slash
// ("architecture/design", "and/or") are prose.
const PATHS =
  /(?<!\S)(?:[a-z]:|~|\.{1,2})?[\\/]\S*|\S+[\\/]\S+[\\/]\S*|\S*[\\/]\S*\.[a-z]{1,5}\b|\b[\w-]+\.[a-z]{1,5}\b/gi

// Work on the security package is critical wherever it is named.
const SECURITY_PACKAGE = /packages[\\/]security\b/i

// Critical on their own, checked with paths removed, so a typo fix in
// docs/threat-model.md is not.
const CRITICAL: readonly Rule[] = [
  [/\bthreat[- ]?model/i, 'threat model'],
  // An ADR counts on its own with a number, or with a drafting verb before it
  // ("Draft an ADR for the queue"), so a lookup ("list the ADR files") stays one.
  [/\badr[- ]?\d+\b|\barchitecture decision records?\b|\b(draft|write|propose|author)\w*\b[^.?!]{0,30}\badrs?\b/i, 'ADR'],
  [/\bkey (management|rotation|derivation|exchange)\b/i, 'key management'],
  [/\bsecurity (review|audit|model|design|architecture|baseline|posture)\w*/i, 'security design'],
  [/\battack surface\b|\bsupply[- ]chain (attack|risk|security)\b/i, 'attack surface'],
]

// Critical only alongside design intent, and checked with paths removed.
const CRITICAL_TOPICS: readonly Rule[] = [
  [/\barchitect(ures?|ural)?\b/i, 'architecture'],
  [/\bcrypto(graphy|graphic)?\b|\b(en|de)crypt(ion|ing|ed|s)?\b/i, 'cryptography'],
  [/\b(fips|cmmc|fedramp|zero[- ]trust)\b|\bnist\s*(sp\s*)?800/i, 'compliance control'],
  // Plurals and longer forms too ("design docs", "design document"), so the
  // word "design" in them is never left behind as intent.
  [/\bsystem designs?\b|\bdesign (doc|spec|review)\w*|\bdata models?\b/i, 'system design'],
]

// A surface edit is never critical work, whatever file or topic it names:
// "fix the typo in the threat model" goes to Opus, not Fable.
const SURFACE_EDIT =
  /\b(typos?|spelling|misspell\w*|grammar|wording|punctuation|capitali[sz]ation|formatting|whitespace|indentation|broken links?|dead links?)\b/i

// An edit verb close before a surface word makes the surface edit the task,
// even beside a design word ("fix the wording of the decision in ADR-7").
const SURFACE_FIX = new RegExp(
  `\\b(fix|fixes|fixing|correct|tidy|clean up|proofread|reformat|polish)\\b[^.?!]{0,40}?${SURFACE_EDIT.source}`,
  'i',
)

const DESIGN_INTENT =
  /\b(design|propose|proposal|decide|decision|evaluate|compare|trade-?offs?|draft|choose|recommend|should (we|i)|assess|strategy)\b/i

// A short question that names a critical topic without design intent ("what
// is zero trust?") is answered on Opus.
const CRITICAL_QUESTION_MAX = 80

// A run of this many characters with no space (minified code, base64, a
// pasted blob) is no word or path any rule looks for, and the path rules
// backtrack on one; it is blanked before any rule runs. Everything else in the
// prompt is read, however long.
const LONG_TOKEN = /\S{200,}/g

const CODE: readonly Rule[] = [
  [/```/, 'code block'],
  [/\b[\w.\/\\-]+\.(tsx?|jsx?|mjs|cjs|rs|go|py|cs|java|kt|swift|cpp|hpp|sql|ps1|sh|toml|ya?ml)\b/i, 'source file'],
  [/\b(implement|refactor|debug|fix|patch|compile|scaffold|rewrite)\w*\b/i, 'code change'],
  [/\b(write|add|create|update)\s+(a |an |the )?(unit )?(tests?|function|script|class|module|hook|endpoint|query|migration|component)\b/i, 'code change'],
  [/\b(stack ?trace|traceback|exception|segfault|type ?error|compiler error|build (error|failure)|failing tests?|lint|deadlocks?|race condition|memory leak|crash(es|ing)?)\b/i, 'failure to diagnose'],
  // Security is a floor: anything naming it is never answered below Opus.
  // "author" and "how many tokens did that use" are not security work.
  [/\b(security|auth|authn|authz|authenticat\w*|authori[sz]\w*|oauth|oidc|saml|sso|mfa|secrets?|credentials?|passwords?|permissions?|vulnerab\w*|cve-\d+|injection|xss|csrf)\b/i, 'security-sensitive'],
  // Key material and certificates are secrets too: "the private key is
  // committed" and "show me the private key" are never answered below Opus.
  [/\b(private|public|ssh|api|signing|access|secret|encryption|gpg|pgp|deploy|master|root) keys?\b|\bkey ?(pairs?|stores?|chains?)\b|\bcertificates?\b|\bcerts?\b|\bid_(rsa|ed25519|ecdsa)\b|\.pem\b|(?<![\w.])\.env\b/i, 'security-sensitive'],
  [/\b(access|auth|bearer|refresh|api|session|csrf|jwt|id) tokens?\b|\btokens? (leak\w*|theft|storage|rotation|expir\w*|validation|signing)\b|\bjwts?\b/i, 'security-sensitive'],
]

// The whole prompt, not its first word.
const ACKNOWLEDGEMENT =
  /^(?:(?:thanks|thank you|thx|ty|cool|great|nice|got it|perfect|awesome)[\s,.!]*)+$/i

// Whole words only: "listen to this" is not a lookup.
const LOOKUP =
  /^(list|show( me)?|where is|where are|which files?|how many|what time|what's the date|status|pwd|ls)\b/i

// A lookup that asks why something is wrong, or goes on to ask for more, is
// not a lookup.
const NOT_A_LOOKUP =
  /\b(why|how come|fail\w*|error\w*|bugs?|broken|wrong|crash\w*|deadlock\w*|race|hang\w*|leak\w*|slow|caus\w*|coming from|then|now|and|plan|so|delete|remove|rm|kill|drop|rename|move|edit|change|fix)\b|[,;:&+]\s*\w|\.\s+\w/i

const LOOKUP_MAX = 80

const firstRule = (rules: readonly Rule[], text: string): Rule | undefined =>
  rules.find(([pattern]) => pattern.test(text))

const firstMatch = (rules: readonly Rule[], text: string): string | undefined =>
  firstRule(rules, text)?.[1]

// The prompt with every critical topic's own words taken out, so "design doc"
// or "architecture design doc" never counts as design intent for itself.
const withoutTopics = (text: string): string =>
  [...CRITICAL, ...CRITICAL_TOPICS].reduce(
    (rest, [pattern]) => rest.replace(new RegExp(pattern.source, 'gi'), ' '),
    text,
  )

const tierVerdict = (tier: Tier, reason: string): Verdict => ({
  kind: 'tier',
  tier,
  reason,
})

export function classify(input: string): Verdict {
  const text = input.trim().replace(LONG_TOKEN, ' ')
  if (text === '') return { kind: 'continue', reason: 'empty prompt' }
  if (text.length <= APPROVAL_MAX && APPROVAL.test(text)) {
    return { kind: 'continue', reason: 'approval' }
  }
  const prose = text.replace(PATHS, ' ')
  const strong = firstRule(CRITICAL, prose)
  const topic = firstRule(CRITICAL_TOPICS, prose)
  const hasIntent = DESIGN_INTENT.test(withoutTopics(prose))
  // Only an explicit edit ("fix the typo", "correct the wording") makes a
  // surface edit. A surface word anywhere else ("the log formatting
  // service") is part of the subject, so critical work is never demoted by
  // the words it happens to mention: when in doubt the turn stays up.
  const surface = SURFACE_FIX.test(prose)
  const critical = surface
    ? undefined
    : ((SECURITY_PACKAGE.test(text) ? 'security package' : undefined) ??
      strong?.[1] ??
      (topic !== undefined && hasIntent ? topic[1] : undefined))
  if (critical !== undefined) {
    const isShortQuestion =
      text.length <= CRITICAL_QUESTION_MAX && text.endsWith('?') && !hasIntent

    return isShortQuestion
      ? tierVerdict('code', `${critical} (short question)`)
      : tierVerdict('critical', critical)
  }

  // A surface edit to critical material, a critical topic without design
  // intent, or one named only in a path ("Draft docs/threat-model.md") is still
  // never answered below Opus.
  const touched =
    (SECURITY_PACKAGE.test(text) ? 'security package' : undefined) ?? strong?.[1] ?? topic?.[1]
  if (touched !== undefined && surface) {
    return tierVerdict('code', `${touched} (surface edit)`)
  }
  if (topic !== undefined) return tierVerdict('code', `${topic[1]} (no design intent)`)
  const inPath = firstMatch(CRITICAL, text) ?? firstMatch(CRITICAL_TOPICS, text)
  if (inPath !== undefined) return tierVerdict('code', `${inPath} (named in a path)`)

  const code = firstMatch(CODE, text)
  if (code !== undefined) return tierVerdict('code', code)

  if (text.length <= FOLLOW_UP_MAX && FOLLOW_UP.test(text)) {
    return { kind: 'continue', reason: 'follow-up' }
  }
  if (ACKNOWLEDGEMENT.test(text)) return tierVerdict('quick', 'acknowledgement')
  const isLookup =
    text.length <= LOOKUP_MAX && LOOKUP.test(text) && !NOT_A_LOOKUP.test(text)
  if (isLookup) return tierVerdict('quick', 'lookup')

  return tierVerdict('standard', 'general request')
}

// Upgrades apply at once; a downgrade waits for `downgradeVotes` lower
// verdicts in a row, landing on the highest of them, so one "thanks" in the
// middle of a coding run does not throw away the warm cache. Critical is never
// held: Fable is for the critical prompt itself, so whatever follows it drops
// to code at once (an approval of the design is the work that implements it).
export function settle(
  state: RouterState,
  verdict: Verdict,
  downgradeVotes: number,
): { state: RouterState; tier: Tier; reason: string } {
  if (verdict.kind === 'continue') {
    if (state.current === 'critical') {
      return { state: { current: 'code' }, tier: 'code', reason: `${verdict.reason}: critical is not held` }
    }
    const tier = state.current ?? 'standard'

    return { state, tier, reason: `${verdict.reason}: stays ${tier}` }
  }

  const { tier, reason } = verdict
  if (state.current === undefined || RANK[tier] >= RANK[state.current]) {
    return { state: { current: tier }, tier, reason }
  }
  if (state.current === 'critical') {
    // Leave critical for code now; a lower verdict counts one vote from there.
    const lower = RANK[tier] < RANK.code ? { tier, votes: 1 } : undefined
    const settled: RouterState = lower === undefined ? { current: 'code' } : { current: 'code', lower }
    if (lower !== undefined && lower.votes >= downgradeVotes) {
      return { state: { current: tier }, tier, reason }
    }

    return { state: settled, tier: 'code', reason: `${reason}: critical is not held` }
  }

  const held = state.lower
  const target =
    held !== undefined && RANK[held.tier] > RANK[tier] ? held.tier : tier
  const votes = (held?.votes ?? 0) + 1
  if (votes >= downgradeVotes) {
    return { state: { current: target }, tier: target, reason }
  }

  return {
    state: { current: state.current, lower: { tier: target, votes } },
    tier: state.current,
    reason: `${reason}: holding ${state.current} (${votes}/${downgradeVotes} to drop)`,
  }
}

export function fableGate(
  plan: Plan,
  budget: Budget,
  fableTurns: number,
  limits: FableLimits,
): FableGate {
  if (!FABLE_PLANS.has(plan)) {
    return { ok: false, why: `plan ${plan} does not include Fable` }
  }
  // No reading (before the session's first response, or when usage can't be
  // read) is no proof of headroom, so Fable waits for one.
  if (budget.sevenDay === undefined) {
    return { ok: false, why: 'no weekly usage reading yet' }
  }
  if (budget.sevenDay >= limits.weeklyCeiling) {
    return { ok: false, why: `weekly usage ${budget.sevenDay}% is at the Fable ceiling` }
  }
  // Some accounts' responses carry only the weekly window. With no 5-hour
  // window reported, the weekly ceiling and the per-session turn limit stand
  // guard; a 5-hour reading, once one comes, is held to its own ceiling.
  if (budget.fiveHour !== undefined && budget.fiveHour >= limits.fiveHourCeiling) {
    return { ok: false, why: `5-hour usage ${budget.fiveHour}% is at the Fable ceiling` }
  }
  if (fableTurns >= limits.turnLimit) {
    return { ok: false, why: `${fableTurns} Fable turns used this session` }
  }

  return { ok: true }
}

export function modelFor(
  tier: Tier,
  fable: FableGate,
  contextTokens: number | undefined,
): { model: string; note?: string } {
  if (tier === 'critical' && !fable.ok) {
    return { model: MODELS.code, note: fable.why }
  }
  // An unknown size (a resumed session before its first response) may be
  // any size, so it stays off Haiku.
  if (tier === 'quick' && (contextTokens === undefined || contextTokens > HAIKU_CONTEXT_CAP)) {
    return { model: MODELS.standard, note: 'context too large or unknown for Haiku' }
  }

  return { model: MODELS[tier] }
}

// A turn on Haiku has to fit Haiku's window, whatever put it there (the
// classifier or maxTier): past the cap, or at an unknown size, the request
// would fail outright, so the next model up is used instead.
export function fitHaiku(
  model: string,
  contextTokens: number | undefined,
): { model: string; note?: string } {
  if (!isFamily(model, 'haiku')) return { model }
  if (contextTokens !== undefined && contextTokens <= HAIKU_CONTEXT_CAP) return { model }

  return { model: MODELS.standard, note: 'kept off Haiku: context too large or unknown for it' }
}

// The request names a full id (`claude-opus-5-5`) or an alias (`opus`).
export const isFamily = (model: string, alias: string): boolean =>
  model.toLowerCase().includes(alias.toLowerCase())

const field = (record: Record<string, unknown>, key: string): string => {
  const value = record[key]

  return typeof value === 'string' ? value.toLowerCase() : ''
}

// Reads only the plan fields of `oauthAccount` in ~/.claude.json. The file is
// undocumented, so every miss lands on 'unknown', which the router treats as
// a plan without Fable.
export function parsePlan(json: string | undefined, missing = 'global config not found'): PlanInfo {
  const unknown = (source: string): PlanInfo => ({ plan: 'unknown', source })
  if (json === undefined) return unknown(missing)

  let account: unknown
  try {
    account = (JSON.parse(json) as { oauthAccount?: unknown }).oauthAccount
  } catch {
    return unknown('global config is not valid JSON')
  }
  if (typeof account !== 'object' || account === null) {
    return unknown('no subscription account in global config')
  }

  const record = account as Record<string, unknown>
  const type = field(record, 'organizationType')
  const seat = field(record, 'seatTier')
  const limits = `${field(record, 'organizationRateLimitTier')} ${field(record, 'userRateLimitTier')}`
  const found = (plan: Plan): PlanInfo => ({ plan, source: 'global config' })

  if (/ultra/.test(type) || /ultra/.test(limits)) return found('ultra')
  if (/20x/.test(limits)) return found('max20x')
  if (/5x/.test(limits)) return found('max5x')
  if (/max/.test(type)) return found('max5x')
  if (/premium/.test(seat)) return found('team-premium')
  if (/standard/.test(seat)) return found('team-standard')
  if (/team|enterprise/.test(type)) return found('team-standard')
  if (/pro/.test(type)) return found('pro')

  return unknown(`unrecognised plan "${type || 'none'}"`)
}

// Model families from weakest to strongest, for maxTier and minTier.
export const LEVELS = ['haiku', 'sonnet', 'opus', 'fable'] as const
export type Level = (typeof LEVELS)[number]

export type Bounds = { max?: Level; min?: Level }

export const isLevel = (value: unknown): value is Level =>
  typeof value === 'string' && (LEVELS as readonly string[]).includes(value)

const rankOf = (model: string): number => LEVELS.findIndex(level => isFamily(model, level))

// Whether a cap keeps Fable out altogether.
export const capsBelowFable = (bounds: Bounds): boolean =>
  bounds.max !== undefined && rankOf(bounds.max) < rankOf('fable')

// Holds a model inside the person's bounds: raised to the floor, then lowered
// to the cap, so a cap below the floor wins. A model of no known family is
// left as it is.
export function clampModel(model: string, bounds: Bounds): { model: string; note?: string } {
  const rank = rankOf(model)
  if (rank < 0) return { model }
  const floor = bounds.min === undefined ? rank : Math.max(rank, rankOf(bounds.min))
  const held = bounds.max === undefined ? floor : Math.min(floor, rankOf(bounds.max))
  if (held === rank) return { model }
  const level = LEVELS[held] ?? model
  // Named by the step that set the result: the cap whenever it lowered the
  // floored rank, the floor only when the floor is the final value.
  const which = held < floor ? `maxTier ${bounds.max}` : `minTier ${bounds.min}`

  return { model: level, note: `held to ${which}` }
}
