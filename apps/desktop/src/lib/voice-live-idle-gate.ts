/**
 * GPT-Live idle gate: the billed-session lifecycle for silent stretches.
 *
 * GPT-Live bills per second of the OPEN session — including the time when both sides are
 * silent (vendor: "Active session time includes time when the user speaks, the assistant
 * speaks, both are silent, or the backend is working"). Muting does not close the session,
 * so the only billing lever is closing it. The gate closes the session after a sustained
 * lull (default 3 minutes: the vendor also bills a 15-second initialization charge per
 * session creation, so shorter cycles lose money) and reopens it on speech.
 *
 * Close conditions (all required, per the vendor's "Close idle sessions and resume"
 * workflow — `developers.openai.com/api/docs/guides/live-conversations`):
 *  - genuine mic silence for `silenceMs` (local VAD, never transcript gaps);
 *  - assistant playback finished;
 *  - no pending delegation / in-flight Hermes turn.
 *
 * While closed, mic capture and the VAD stay live. Speech reopens the session; the
 * opening words are buffered as pre-roll by the VAD (see `voice-live-vad.ts`) so the
 * reconnection does not clip them. The conversation itself stays active the whole time —
 * the user experience is a short reconnect, not a dropped call.
 *
 * This module is pure: no DOM, no React, no VAD — the caller polls `poll(now, signals)`
 * from a ticker and feeds state through `notifyOpened` / `notifyClosed`.
 */

/** Sustained true silence before the session closes. The vendor's own guidance weighs the
 *  avoided idle billing against the 15-second WebRTC session-creation charge; David's GO
 *  fixed this at ≥3 minutes. */
export const DEFAULT_IDLE_SILENCE_MS = 180_000

export interface IdleGateSignals {
  /** Local VAD: the user is speaking right now. */
  userSpeaking: boolean
  /** Assistant audio is flowing right now (playback not finished). */
  assistantSpeaking: boolean
  /** A delegation / Hermes turn is pending that may still need this voice session. */
  pendingWork: boolean
}

export interface LiveIdleGateCallbacks {
  /** Close the billed session now (graceful `session.close`). */
  onClose: () => void
  /** Speech was detected while closed — mint the new session. */
  onReopen: () => void
}

/**
 * `open` → `closing` (close sent, `session.closed` not yet confirmed — the vendor session
 * still exists, so a reopen here would double-bill) → `closed` (billed session gone; VAD
 * listening) → `reopening` (speech armed the replacement start) → `open`.
 * A stale `session.closed` ack that lands after a reopen was armed is ignored.
 */
export type IdleGateState = 'closed' | 'closing' | 'open' | 'reopening'

export class LiveIdleGate {
  state: IdleGateState = 'open'
  private disposed = false
  private readonly silenceMs: number
  private readonly callbacks: LiveIdleGateCallbacks
  private silenceSince: null | number = null

  constructor(
    callbacks: LiveIdleGateCallbacks,
    options?: { silenceMs?: number }
  ) {
    this.callbacks = callbacks
    // A 5 s floor keeps a mis-tuned window from churning sessions (each create bills
    // ~15 s of voice duration at the vendor).
    this.silenceMs = Math.max(5_000, options?.silenceMs ?? DEFAULT_IDLE_SILENCE_MS)
  }

  /**
   * Advance the state machine. While open, tracks a silence window that resets whenever
   * the user speaks, the assistant plays back, or work is pending. Once the window
   * reaches `silenceMs`, fires `onClose` exactly once and waits for `notifyClosed`.
   * While closed, any speech fires `onReopen` exactly once and waits for `notifyOpened`.
   */
  poll(now: number, signals: IdleGateSignals): void {
    if (this.disposed || this.state === 'reopening' || this.state === 'closing') {
      return
    }

    if (this.state === 'open') {
      const busy =
        signals.userSpeaking || signals.assistantSpeaking || signals.pendingWork

      if (busy) {
        this.silenceSince = null

        return
      }

      this.silenceSince ??= now

      if (now - this.silenceSince >= this.silenceMs) {
        this.silenceSince = null
        this.state = 'closing'
        this.callbacks.onClose()
      }

      return
    }

    // closed: speech is the wake trigger. No extra debounce — the VAD already judged
    // sustained speech, and the pre-roll keeps the opening words.
    if (signals.userSpeaking) {
      this.state = 'reopening'
      this.callbacks.onReopen()
    }
  }

  /** The replacement session is up — resume the normal (billable, listening) state. */
  notifyOpened(now: number): void {
    if (this.disposed || this.state === 'open') {
      return
    }

    this.state = 'open'
    this.silenceSince = now
  }

  /** The close finished (the vendor confirmed `session.closed`) — stay listening via the VAD. */
  notifyClosed(): void {
    if (this.disposed || this.state !== 'closing') {
      // A close ack for a session we already replaced (stale) or never asked to close.
      return
    }

    this.state = 'closed'
    this.silenceSince = null
  }

  /** A reopen armed from `closed` failed to start: return to closed so the next
   *  speech retries it (a fresh `session.closed` ack must not be required first). */
  recoverFromFailedReopen(): void {
    if (this.disposed || this.state !== 'reopening') {
      return
    }

    this.state = 'closed'
  }

  /** The conversation ended for real — the gate goes inert (polling stops). */
  disarm(): void {
    this.disposed = true
    this.silenceSince = null
  }

  /** Testing/diagnostics: how long the current open-session silence window has run. */
  silenceFor(now: number): number {
    return this.state === 'open' && this.silenceSince !== null ? now - this.silenceSince : 0
  }
}