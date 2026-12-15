// The session's log of what each turn and subagent ran on. The copy in memory
// is the record: each decision is added to it synchronously, then the whole log
// is mirrored into the host's session state, so two hooks recording at once
// both land, and the log survives a hot reload.

import type { EngineInterface } from 'claude-code'
import type { Miss } from './misses'

import type { ModelRouterDecision, ModelRouterLog } from '../types'

const RECENT_MAX = 25

export const emptyLog = (): ModelRouterLog => ({ recent: [], counts: {} })

const isDecision = (value: unknown): value is ModelRouterDecision => {
  if (typeof value !== 'object' || value === null) return false
  const { at, who, tier, model, reason } = value as Record<string, unknown>

  return (
    typeof at === 'number' &&
    (who === 'turn' || who === 'subagent') &&
    typeof tier === 'string' &&
    typeof model === 'string' &&
    typeof reason === 'string'
  )
}

// What an earlier version stored is kept only where it has today's shape.
const sanitize = (value: unknown): ModelRouterLog => {
  if (typeof value !== 'object' || value === null) return emptyLog()
  const { recent, counts } = value as Record<string, unknown>
  const tally: Record<string, number> = {}
  if (typeof counts === 'object' && counts !== null) {
    for (const [model, count] of Object.entries(counts)) {
      if (typeof count === 'number' && Number.isFinite(count)) tally[model] = count
    }
  }

  return {
    recent: Array.isArray(recent) ? recent.filter(isDecision).slice(-RECENT_MAX) : [],
    counts: tally,
  }
}

export async function loadLog($: EngineInterface): Promise<ModelRouterLog> {
  const { value } = await $.state.get({ plugin: 'model-router', key: 'log' })

  return sanitize(value)
}

export const withDecision = (log: ModelRouterLog, decision: ModelRouterDecision): ModelRouterLog => ({
  recent: [...log.recent, decision].slice(-RECENT_MAX),
  counts: { ...log.counts, [decision.model]: (log.counts[decision.model] ?? 0) + 1 },
})

export async function saveLog($: EngineInterface, log: ModelRouterLog): Promise<void> {
  await $.state.set({ plugin: 'model-router', key: 'log' }, log)
}

// The decision file: one JSON line per turn and spawn, in
// ~/.claude/model-router/decisions/, one file per session so sessions running
// at once never write the same file. It outlives the session, so a later
// audit can see what each spawn asked for and what it ran on. Model, tier,
// reason and agent type only, never prompt text.

export type SpawnDetail = {
  type?: string
  asked?: string
  parent?: string
  workflow?: string
  kind?: 'fork' | 'resume'
}

// A line waiting for disk, numbered in the order it was added so a write can
// remove exactly the lines it carried.
export type PendingLine = { n: number; line: string }

export type DecisionFile = {
  path?: string
  // The file's text as last written; undefined until read.
  text?: string
  // Lines not yet on disk. A failed write leaves its lines here, and the next
  // write carries them, so a passing failure costs no line.
  pending: PendingLine[]
  seq: number
  // Writes run one at a time, so lines added at once all land.
  queue: Promise<void>
  // Why the file could not be opened; shown by /router status.
  openError?: string
  // Failed writes this session and the last one's error; never cleared by a
  // later good write, so /router status still shows that one happened.
  writeFailures: number
  lastWriteError?: string
  // Line cap; FILE_LINES_MAX unless a test sets one.
  max?: number
}

// Past this many lines the oldest go, so a runaway session can't grow the
// file (and each rewrite of it) without bound.
const FILE_LINES_MAX = 5_000

export const newDecisionFile = (): DecisionFile => ({
  queue: Promise.resolve(),
  pending: [],
  seq: 0,
  writeFailures: 0,
})

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

// Another file starts clean: nothing cached, waiting or counted carries over.
const startOver = (file: DecisionFile, path: string): void => {
  file.path = path
  file.text = undefined
  file.pending = []
  file.writeFailures = 0
  file.lastWriteError = undefined
  file.openError = undefined
}

// What a reload needs to carry on: the lines still waiting and the failure
// count, kept beside the path they belong to.
async function saveQueue($: EngineInterface, file: DecisionFile): Promise<void> {
  if (file.path === undefined) return
  await $.state.set(
    { plugin: 'model-router', key: 'logQueue' },
    {
      path: file.path,
      pending: file.pending.map(p => p.line),
      writeFailures: file.writeFailures,
      lastWriteError: file.lastWriteError,
    },
  )
}

async function restoreQueue($: EngineInterface, file: DecisionFile, path: string): Promise<void> {
  const { value } = await $.state.get({ plugin: 'model-router', key: 'logQueue' })
  if (typeof value !== 'object' || value === null) return
  const saved = value as { path?: unknown; pending?: unknown; writeFailures?: unknown; lastWriteError?: unknown }
  if (saved.path !== path) return
  const lines = Array.isArray(saved.pending) ? saved.pending.filter((l): l is string => typeof l === 'string') : []
  file.pending = lines.map(line => ({ n: ++file.seq, line }))
  file.writeFailures = typeof saved.writeFailures === 'number' ? saved.writeFailures : 0
  file.lastWriteError = typeof saved.lastWriteError === 'string' ? saved.lastWriteError : undefined
}

// Picks this session's file, or takes back the one it already had (the path
// is kept in the host's state, so a hot reload keeps writing the same file).
export async function openDecisionFile($: EngineInterface, file: DecisionFile): Promise<void> {
  try {
    const { value } = await $.state.get({ plugin: 'model-router', key: 'logFile' })
    if (typeof value === 'string' && value !== '') {
      if (file.path !== value) {
        startOver(file, value)
        await restoreQueue($, file, value)
      }

      return
    }
    const configDir = await $.env.get('CLAUDE_CONFIG_DIR')
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
    const base =
      typeof configDir === 'string' && configDir !== '' ? configDir : home !== undefined ? `${home}/.claude` : undefined
    if (base === undefined) return
    const id = Math.random().toString(36).slice(2, 10)
    const path = `${base}/model-router/decisions/${day(await $.clock.now())}-${id}.jsonl`
    startOver(file, path)
    await $.state.set({ plugin: 'model-router', key: 'logFile' }, path)
  } catch (error) {
    file.openError = String(error).slice(0, 80)
    $.ui.log(`model-router: no decision file: ${file.openError}`, { to: 'debug' })
  }
}

// Adds one line. A failed write is counted and logged to debug, its line is
// kept for the next write, and it never fails the hook.
export async function writeDecision(
  $: EngineInterface,
  file: DecisionFile,
  decision: ModelRouterDecision,
  detail: SpawnDetail = {},
): Promise<void> {
  const line = JSON.stringify({ ...decision, at: new Date(decision.at).toISOString(), ...detail })
  await appendLine($, file, line)
}

// What a finished main-session turn used, for the savings report: tokens by
// kind, the model it ran on and the one the session had started it on.
export type UsageLine = {
  at: number
  tier: string
  model: string
  baseline: string
  routed: boolean
  effort?: string
  // This turn began on another model, or on another effort, than the one before.
  switched: boolean
  effortChanged: boolean
  // Whether the router moved the turn before this one off the session's model.
  prevRouted?: boolean
  // Whether the router caused this turn's model switch (it moved this turn or
  // the last one); a switch the person made is not the router's.
  routerSwitch?: boolean
  input: number
  output: number
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
  // Requests in this turn that wrote the conversation again, with causes.
  misses?: readonly Miss[]
}

export async function writeUsage($: EngineInterface, file: DecisionFile, usage: UsageLine): Promise<void> {
  await appendLine($, file, JSON.stringify({ kind: 'usage', who: 'turn', ...usage, at: new Date(usage.at).toISOString() }))
}

async function appendLine($: EngineInterface, file: DecisionFile, line: string): Promise<void> {
  const path = file.path
  if (path === undefined) return
  const max = file.max ?? FILE_LINES_MAX
  file.pending = [...file.pending, { n: ++file.seq, line }].slice(-max)
  file.queue = file.queue
    .then(async () => {
      // An earlier write in the queue may already have carried this line.
      if (file.pending.length === 0) return
      if (file.text === undefined) {
        const existing = (await $.fs.exists(path)) ? await $.fs.read(path) : ''
        file.text = typeof existing === 'string' ? existing : ''
      }
      const batch = file.pending
      const lines = [...file.text.split('\n'), ...batch.map(p => p.line)].filter(Boolean).slice(-max)
      const text = `${lines.join('\n')}\n`
      await $.fs.write(path, text)
      file.text = text
      // Only the lines this write carried go; one that arrived meanwhile stays.
      const last = batch[batch.length - 1]?.n ?? 0
      const wasSaved = file.writeFailures > 0
      file.pending = file.pending.filter(p => p.n > last)
      // The saved queue is rewritten only once a failure has put one there.
      if (wasSaved) await saveQueue($, file).catch(() => undefined)
    })
    .catch(async error => {
      file.writeFailures += 1
      file.lastWriteError = String(error).slice(0, 80)
      $.ui.log(`model-router: decision not written yet: ${file.lastWriteError}`, { to: 'debug' })
      await saveQueue($, file).catch(() => undefined)
    })
  await file.queue
}
