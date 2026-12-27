export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 1_800_000
export const DEFAULT_SESSION_MAX_DURATION_MS = 86_400_000

export interface SessionState {
  readonly sessionId: string
  readonly windowId: string
  readonly startedAtMs: number
  readonly lastActivityAtMs: number
  readonly seq: number
}

export interface SessionConfig {
  readonly idleTimeoutMs: number
  readonly maxDurationMs: number
}

export interface SessionTransitionResult {
  readonly state: SessionState
  readonly rotated: boolean
}

export interface SessionEventRecord {
  readonly sessionId: string
  readonly windowId: string
  readonly seq: number
  readonly rotated: boolean
}

const mk = (
  sessionId: string,
  windowId: string,
  startedAtMs: number,
  lastActivityAtMs: number,
  seq: number,
): SessionState => ({ sessionId, windowId, startedAtMs, lastActivityAtMs, seq })

function stepSession(
  state: SessionState,
  nowMs: number,
  idleTimeoutMs: number,
  maxDurationMs: number,
  nextId: () => string,
  inc = 0,
): readonly [SessionState, boolean] {
  if (nowMs - state.lastActivityAtMs >= idleTimeoutMs || nowMs - state.startedAtMs >= maxDurationMs) {
    return [mk(nextId(), state.windowId, nowMs, nowMs, inc), true]
  }
  return [
    mk(
      state.sessionId,
      state.windowId,
      state.startedAtMs,
      Math.max(state.lastActivityAtMs, nowMs),
      state.seq + inc,
    ),
    false,
  ]
}

export function transitionSession(
  state: SessionState,
  nowMs: number,
  config: SessionConfig,
  nextId: () => string,
): SessionTransitionResult {
  const [next, rotated] = stepSession(state, nowMs, config.idleTimeoutMs, config.maxDurationMs, nextId)
  return { state: next, rotated }
}

export type SessionCoreTuple = readonly [
  () => SessionState,
  (state: SessionState) => void,
  (nowMs: number) => readonly [string, string, number, boolean],
  (nowMs: number) => SessionState,
]

export function createSessionCore(
  idleTimeoutMs: number,
  maxDurationMs: number,
  nextId: () => string,
  initialNowMs: number,
  restored?: SessionState,
): SessionCoreTuple {
  let state = restored ?? mk(nextId(), nextId(), initialNowMs, initialNowMs, 0)
  return [
    () => state,
    (next) => {
      state = next
    },
    (nowMs) => {
      const [s, rotated] = stepSession(state, nowMs, idleTimeoutMs, maxDurationMs, nextId, 1)
      state = s
      return [s.sessionId, s.windowId, s.seq, rotated] as const
    },
    (nowMs) => (state = mk(nextId(), nextId(), nowMs, nowMs, 0)),
  ]
}

export class SessionManager {
  #c: SessionCoreTuple
  #cfg: SessionConfig
  #nextId: () => string

  constructor(
    config: SessionConfig,
    nextId: () => string,
    initialNowMs: number,
    restored?: SessionState,
  ) {
    this.#cfg = config
    this.#nextId = nextId
    this.#c = createSessionCore(
      config.idleTimeoutMs,
      config.maxDurationMs,
      nextId,
      initialNowMs,
      restored,
    )
  }

  getState(): SessionState {
    return this.#c[0]()
  }

  restore(state: SessionState): void {
    this.#c[1](state)
  }

  ensureActiveSession(nowMs: number): SessionTransitionResult {
    const res = transitionSession(this.#c[0](), nowMs, this.#cfg, this.#nextId)
    this.#c[1](res.state)
    return res
  }

  recordEvent(nowMs: number): SessionEventRecord {
    const [sessionId, windowId, seq, rotated] = this.#c[2](nowMs)
    return { sessionId, windowId, seq, rotated }
  }

  reset(nowMs: number): SessionState {
    return this.#c[3](nowMs)
  }
}
