import { expect, test } from 'claude-code/testing'

import {
  classify,
  fableGate,
  HAIKU_CONTEXT_CAP,
  modelFor,
  parsePlan,
  settle,
} from '../hooks/policy'
import type { Verdict } from '../hooks/policy'

const tierOf = (text: string) => {
  const verdict = classify(text)

  return verdict.kind === 'tier' ? verdict.tier : 'continue'
}

const LIMITS = { weeklyCeiling: 50, fiveHourCeiling: 70, turnLimit: 6 }

const THREAT_DRAFT = 'Draft the threat model for the collector and its credential store'

test('security and architecture are checked before cheap lookups', async () => {
  expect(tierOf('find the security bug in the auth flow')).toBe('code')
  expect(tierOf('list the files that handle oauth tokens')).toBe('code')
  expect(tierOf('Draft the threat model for the collector and its credential store')).toBe('critical')
  expect(tierOf('Write ADR-0011 on how the edge collector talks to the central service')).toBe('critical')
  expect(tierOf('review the change to packages/security/src/logger.ts')).toBe('critical')
})

test('a short question that only names a critical topic stays on Opus', async () => {
  expect(tierOf('what is zero trust?')).toBe('code')
})

test('a critical topic needs design intent, and paths do not count', async () => {
  expect(tierOf('fix the typo in docs/architecture.md')).toBe('code')
  expect(tierOf('update the heading in the data model section')).toBe('code')
  expect(tierOf('Propose an architecture for the alerting service and compare two options')).toBe('critical')
})

test('a design topic is never its own design intent', async () => {
  expect(tierOf('fix the typo in the design doc')).toBe('code')
  expect(tierOf('fix the typo in the system design')).toBe('code')
  expect(tierOf('Fix the typo in the architecture design doc')).toBe('code')
  expect(tierOf('Fix the typo in the architecture design docs')).toBe('code')
  expect(tierOf('Fix the typo in the architecture design document')).toBe('code')
  expect(tierOf('Draft the design doc for the alerting service')).toBe('critical')
})

test('a surface edit to critical material runs on Opus, never Fable', async () => {
  expect(classify('Fix the typo in the security review')).toEqual({
    kind: 'tier',
    tier: 'code',
    reason: 'security design (surface edit)',
  })
  expect(tierOf('Fix the spelling in the threat model for the collector')).toBe('code')
  expect(tierOf('Correct the grammar in ADR-0011')).toBe('code')
  expect(tierOf('fix the broken links in packages/security/README.md')).toBe('code')
  expect(tierOf('Fix the formatting of the key rotation section')).toBe('code')
  // Real critical work is untouched.
  expect(tierOf(THREAT_DRAFT)).toBe('critical')
  expect(tierOf('Write ADR-0011 on how the edge collector talks to the central service')).toBe('critical')
  expect(tierOf('review the change to packages/security/src/logger.ts')).toBe('critical')
})

test('a short question with design intent stays critical; one without drops to Opus', async () => {
  expect(tierOf('Should we use a microservice architecture or a modular monolith?')).toBe('critical')
  expect(tierOf('what is a threat model?')).toBe('code')
})

test('a huge prompt is classified quickly', async () => {
  const started = Date.now()
  classify('a'.repeat(200_000))
  classify(`${'x,'.repeat(50_000)}refactor`)
  classify('a.'.repeat(100_000))
  classify(`${'word '.repeat(100_000)}done`)
  expect(Date.now() - started).toBeLessThan(500)
})

test('the middle of a long prompt is still read', async () => {
  const filler = 'Here are the notes from the call. '.repeat(100)
  expect(tierOf(`${filler}Then rotate the passwords and credentials for the service. ${filler}`)).toBe('code')
  expect(tierOf(`${filler}\n\`\`\`\nconst x = 1\n\`\`\`\n${filler}`)).toBe('code')
})

test('critical is never held', async () => {
  const critical: Verdict = { kind: 'tier', tier: 'critical', reason: 'r' }
  const quick: Verdict = { kind: 'tier', tier: 'quick', reason: 'r' }
  const after = settle({}, critical, 2)
  expect(settle(after.state, quick, 2).tier).toBe('code')
  expect(settle(after.state, { kind: 'continue', reason: 'approval' }, 2).tier).toBe('code')
})

test('critical rules ignore paths, and topic words need real design intent', async () => {
  expect(tierOf('fix the typo in docs/threat-model.md')).toBe('code')
  expect(tierOf('Add a function that decrypts the backup file; use whichever approach is simplest')).toBe('code')
})

test('a follow-up opener never hides code or security work', async () => {
  expect(tierOf('do this for me: refactor the auth middleware in src/auth.ts and rotate the leaked secrets')).toBe('code')
})

test('diagnostic questions and follow-on requests are never quick', async () => {
  expect(tierOf('list the untracked files and delete them')).toBe('standard')
  expect(tierOf('list the untracked files & delete them')).toBe('standard')
  expect(tierOf('show me the untracked files so I can remove them')).toBe('standard')
  expect(tierOf('Draft docs/threat-model.md for the edge collector')).toBe('code')
  expect(tierOf('where is the deadlock in the worker pool coming from')).toBe('code')
  expect(tierOf('show me why the deploy keeps failing in prod')).toBe('standard')
  expect(tierOf('Thanks, now plan how we should split the monolith into services')).toBe('standard')
})

test('ordinary words that only look like security terms stay where they belong', async () => {
  expect(tierOf('Summarize what the author says in chapter two')).toBe('standard')
  expect(tierOf('how many tokens did that last answer use')).toBe('quick')
  expect(tierOf('listen, can you summarize the meeting notes for me')).toBe('standard')
  expect(tierOf('rotate the refresh tokens on logout')).toBe('code')
  expect(tierOf('check the SSO login flow')).toBe('code')
})

test('code work goes to the code tier', async () => {
  expect(tierOf('refactor the topology loader')).toBe('code')
  expect(tierOf('why does src/graph.ts throw a TypeError on load')).toBe('code')
  expect(tierOf('```\nconst x = 1\n```')).toBe('code')
})

test('acknowledgements and lookups are quick, the rest standard', async () => {
  expect(tierOf('Thanks')).toBe('quick')
  expect(tierOf('list the ADRs in docs')).toBe('quick')
  expect(tierOf('Summarize the vendor research notes for the call tomorrow')).toBe('standard')
})

test('approvals keep the current tier', async () => {
  expect(tierOf('yes')).toBe('continue')
  expect(tierOf('Go ahead.')).toBe('continue')
  expect(tierOf('yes, go ahead')).toBe('continue')
  expect(tierOf('ok, now do the same for the parser')).toBe('continue')
  expect(tierOf('yes, but also rename the module')).toBe('standard')
})

test('upgrades apply at once, downgrades wait for two votes', async () => {
  const code: Verdict = { kind: 'tier', tier: 'code', reason: 'r' }
  const quick: Verdict = { kind: 'tier', tier: 'quick', reason: 'r' }
  const standard: Verdict = { kind: 'tier', tier: 'standard', reason: 'r' }

  const first = settle({}, code, 2)
  expect(first.tier).toBe('code')
  const second = settle(first.state, quick, 2)
  expect(second.tier).toBe('code')
  const third = settle(second.state, standard, 2)
  // The higher of the two lower votes wins.
  expect(third.tier).toBe('standard')
  const back = settle(third.state, code, 2)
  expect(back.tier).toBe('code')
  expect(settle(back.state, { kind: 'continue', reason: 'approval' }, 2).tier).toBe('code')
})

test('Fable only on plans that include it and under every ceiling', async () => {
  expect(fableGate('pro', {}, 0, LIMITS).ok).toBe(false)
  expect(fableGate('unknown', {}, 0, LIMITS).ok).toBe(false)
  expect(fableGate('api', {}, 0, LIMITS).ok).toBe(false)
  expect(fableGate('max5x', { sevenDay: 10, fiveHour: 10 }, 0, LIMITS).ok).toBe(true)
  // No weekly reading yet is not headroom.
  expect(fableGate('max5x', {}, 0, LIMITS).ok).toBe(false)
  expect(fableGate('max5x', { fiveHour: 10 }, 0, LIMITS).ok).toBe(false)
  // An account that reports only the weekly window keeps Fable under it.
  expect(fableGate('max5x', { sevenDay: 10 }, 0, LIMITS).ok).toBe(true)
  expect(fableGate('max5x', { sevenDay: 50 }, 0, LIMITS).ok).toBe(false)
  expect(fableGate('max5x', { sevenDay: 50, fiveHour: 10 }, 0, LIMITS).ok).toBe(false)
  expect(fableGate('max20x', { sevenDay: 10, fiveHour: 70 }, 0, LIMITS).ok).toBe(false)
  expect(fableGate('max20x', { sevenDay: 10, fiveHour: 10 }, 6, LIMITS).ok).toBe(false)
})

test('a critical turn without Fable runs on Opus; Haiku is skipped when context is large or unknown', async () => {
  expect(modelFor('critical', { ok: true }, 0).model).toBe('fable')
  expect(modelFor('critical', { ok: false, why: 'plan' }, 0).model).toBe('opus')
  expect(modelFor('quick', { ok: true }, HAIKU_CONTEXT_CAP + 1).model).toBe('sonnet')
  expect(modelFor('quick', { ok: true }, undefined).model).toBe('sonnet')
  expect(modelFor('quick', { ok: true }, 1000).model).toBe('haiku')
})

test('the plan is read from oauthAccount, and anything odd is unknown', async () => {
  const config = (account: object) => JSON.stringify({ oauthAccount: account })

  expect(parsePlan(config({ organizationType: 'claude_max', organizationRateLimitTier: 'default_claude_max_5x' })).plan).toBe('max5x')
  expect(parsePlan(config({ organizationType: 'claude_max', organizationRateLimitTier: 'default_claude_max_20x' })).plan).toBe('max20x')
  expect(parsePlan(config({ organizationType: 'claude_pro' })).plan).toBe('pro')
  expect(parsePlan(config({ organizationType: 'claude_team', seatTier: 'premium' })).plan).toBe('team-premium')
  expect(parsePlan(config({ organizationType: 'claude_enterprise' })).plan).toBe('team-standard')
  expect(parsePlan(undefined).plan).toBe('unknown')
  expect(parsePlan('{not json').plan).toBe('unknown')
  expect(parsePlan('{}').plan).toBe('unknown')
})

test('unnumbered and plural ADRs, plural architectures and slash-joined words are found', () => {
  expect(tierOf('Draft an ADR for the message queue choice')).toBe('critical')
  expect(tierOf('Draft ADRs for the queue and the cache choices')).toBe('critical')
  expect(tierOf('Compare two architectures for the alerting service')).toBe('critical')
  expect(tierOf('Propose an architecture/design for the alerting service')).toBe('critical')
  expect(tierOf('fix the typo in docs/design/architecture')).toBe('code')
})

test('a surface word in a design request does not demote it', () => {
  expect(tierOf('Draft the threat model for the template engine, including injection through log formatting')).toBe('critical')
  expect(tierOf('Fix the wording of the decision section in ADR-7')).toBe('code')
})

test('key material and certificates are never answered below Opus', () => {
  expect(tierOf('the private key is committed to the repo')).toBe('code')
  expect(tierOf('show me the private key')).toBe('code')
  expect(tierOf('where is the api key')).toBe('code')
  expect(tierOf('our ssh key was leaked')).toBe('code')
  expect(tierOf('the TLS certificate expired, renew it')).toBe('code')
})

test('critical work is not demoted by a surface word it only mentions', () => {
  expect(tierOf('Write the threat model for the log formatting service')).toBe('critical')
  expect(tierOf('Do a security review of the markdown formatting library')).toBe('critical')
  expect(tierOf('Fix the typo in the threat model')).toBe('code')
})
