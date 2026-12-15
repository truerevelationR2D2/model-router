// The router's session values, kept by the host for the session and through a
// hot reload: the stand-down after /model, the Fable count, and the log of
// what each turn and subagent ran on.
export type ModelRouterSession = {
  mode: 'auto' | 'off' | 'pinned'
  pin: 'quick' | 'standard' | 'code' | 'critical'
  fableTurns: number
}

export type ModelRouterDecision = {
  at: number
  who: 'turn' | 'subagent'
  tier: string
  model: string
  reason: string
}

export type ModelRouterLog = {
  recent: ModelRouterDecision[]
  counts: Record<string, number>
}

export type ModelRouterQueue = {
  path: string
  pending: string[]
  writeFailures: number
  lastWriteError?: string
}

declare module 'claude-code' {
  interface PluginState {
    // logFile: this session's decision file, so a hot reload keeps writing it.
    // logQueue: decision lines still waiting after a failed write, and the
    // failure count, so a hot reload keeps them.
    'model-router': {
      session: ModelRouterSession
      log: ModelRouterLog
      logFile: string
      logQueue: ModelRouterQueue
    }
  }
}
