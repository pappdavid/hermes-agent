import { useCallback, useEffect, useRef, useState } from 'react'

import { useI18n } from '@/i18n'
import { sanitizeTextForSpeech } from '@/lib/speech-text'
import { type LiveHistoryMessage, type LiveTranscriptFragment, VoiceLiveSession } from '@/lib/voice-live'
import { LiveIdleGate } from '@/lib/voice-live-idle-gate'
import { createMicVad, type MicVadHandle } from '@/lib/voice-live-vad'
import { isVoiceStopCommand } from '@/lib/voice-stop-word'
import { notify, notifyError } from '@/store/notifications'

import { useComposerScope } from '../scope'

import { micError } from './use-mic-recorder'
import type { ConversationStatus } from './use-voice-conversation'

/** How long an accepted delegation may sit before the gateway shows the turn running. */
const SUBMIT_SETTLE_GRACE_MS = 15_000
/** Quiet after the last user transcript fragment before the utterance is judged
 *  as a whole ("stop" ends the chat; "stop the container" is a request). */
const UTTERANCE_SETTLE_MS = 1_500

interface PendingVoiceResponse {
  id: string
  pending: boolean
  text: string
}

interface VoiceLiveConversationOptions {
  busy: boolean
  enabled: boolean
  onFatalError?: () => void
  /** Interrupt the in-flight Hermes turn (Stop-button seam). Fired when a new
   *  delegation supersedes one still running. */
  onInterrupt?: () => Promise<void> | void
  onStopWord?: () => void
  /** Submit a Hermes turn: `text` is the user's last words (the bubble and the
   *  persisted row), `voiceContext` the recent spoken exchange for the model. */
  onSubmit: (text: string, voiceContext: string) => Promise<void> | void
  pendingResponse: () => PendingVoiceResponse | null
  consumePendingResponse: () => void
  /** Text turns to seed the live model with when the session opens. */
  seedHistory: () => LiveHistoryMessage[]
  /** Names of tools currently running in the turn (quiet progress for the voice). */
  activeToolLabel?: () => null | string
  beforeMicOpen?: () => Promise<void> | void
  /** Transcribes buffered audio through the backend STT seam. Used to deliver the
   *  pre-roll opening words to the replacement session after an idle-gate reopen. */
  onTranscribeAudio?: (audio: Blob) => Promise<string>
  /** Idle-gate settings from the backend status (`voice.gpt_live.idle_gate` /
   *  `idle_silence_ms`). Default: on, 3 minutes of genuine silence. */
  gateConfig?: { enabled: boolean; silenceMs: number }
}

/** Turn transcript fragments into the Hermes turn: `prompt` is what the user
 *  last said (the persisted user row), `context` the recent spoken exchange
 *  that rides the model input only (see tools/voice_live.py). */
export function delegationPrompt(context: LiveTranscriptFragment[]): { context: string; prompt: string } {
  const turns: Array<{ speaker: 'assistant' | 'user'; text: string }> = []

  for (const fragment of context) {
    const last = turns.at(-1)

    if (last && last.speaker === fragment.speaker) {
      last.text += fragment.text
    } else {
      turns.push({ speaker: fragment.speaker, text: fragment.text })
    }
  }

  const lastUser = [...turns].reverse().find(turn => turn.speaker === 'user')
  const prompt = (lastUser?.text ?? '').replace(/\s+/g, ' ').trim()

  const transcript = turns
    .map(turn => `${turn.speaker === 'user' ? 'User' : 'Voice assistant'}: ${turn.text.replace(/\s+/g, ' ').trim()}`)
    .filter(line => !line.endsWith(': '))
    .join('\n')

  return { context: transcript, prompt: prompt || transcript.slice(-400) }
}

/**
 * Body of the session-end toast. `connection_lost` and `closed` are our own
 * machine reasons (`lib/voice-live.ts`) and get i18n copy; so does a blank
 * reason, which has no wording of its own. Any other reason is server-sent and
 * unbounded, so it passes through verbatim (issue #111987 — no redaction claim
 * for vendor strings).
 */
export function liveEndedMessage(
  reason: string,
  usageSeconds: null | number,
  copy: { liveEndedClosed: string; liveEndedConnectionLost: string }
): string {
  let text = reason?.trim() ?? ''

  if (text === 'connection_lost') {
    text = copy.liveEndedConnectionLost
  } else if (text === 'closed' || !text) {
    text = copy.liveEndedClosed
  }

  return usageSeconds != null ? `${text} (${Math.round(usageSeconds)}s)` : text
}

/**
 * GPT-Live conversation engine — same public shape as `useVoiceConversation`
 * so the composer can mount either from `voice.voice_chat_mode`.
 *
 * Status mapping: `listening` = session up, voice idle; `speaking` = the
 * remote track is producing audio; `thinking` = a delegation is in flight in
 * Hermes. There is no `transcribing` phase: the voice model owns speech.
 */
export function useVoiceLiveConversation({
  busy,
  enabled,
  onFatalError,
  onInterrupt,
  onStopWord,
  onSubmit,
  pendingResponse,
  consumePendingResponse,
  seedHistory,
  activeToolLabel,
  beforeMicOpen,
  onTranscribeAudio,
  gateConfig
}: VoiceLiveConversationOptions) {
  const { t } = useI18n()
  const voiceCopy = t.notifications.voice
  const [status, setStatus] = useState<ConversationStatus>('idle')
  const [muted, setMuted] = useState(false)
  const [level, setLevel] = useState(0)
  // Mirrors delegationRef for the reply-drive effect: a new delegation must
  // restart the feed loop, and a ref write alone does not re-render.
  const [activeDelegation, setActiveDelegation] = useState<null | string>(null)
  const sessionRef = useRef<null | VoiceLiveSession>(null)
  // The scope's session owner (a Bot's own connection + profile) picks the
  // GPT-Live backend and voice; a ref keeps the long-lived start closures
  // reading the current value.
  const { connectionId: ownerConnectionId, profile: ownerProfile } = useComposerScope()
  const ownerRef = useRef({ connectionId: ownerConnectionId, profile: ownerProfile })
  ownerRef.current = { connectionId: ownerConnectionId, profile: ownerProfile }
  // Bumped by every start/end so an in-flight start() that lost the race
  // (StrictMode double-effect, quick toggle) closes its session instead of
  // leaving a second billed one running.
  const startEpochRef = useRef(0)
  const startingRef = useRef(false)
  // Set at delegation submit; a turn is only "settled" once it has been seen
  // running (busy) or produced a reply — the gateway ack lags the submit.
  const turnObservedRef = useRef(false)
  const submittedAtRef = useRef(0)
  const enabledRef = useRef(enabled)
  const busyRef = useRef(busy)
  const speakingRef = useRef(false)
  const userUtteranceRef = useRef('')
  const utteranceTimerRef = useRef<null | number>(null)
  const delegationRef = useRef<null | string>(null)
  const spokenLengthRef = useRef(0)
  const spokenResponseIdRef = useRef<null | string>(null)
  const lastToolLabelRef = useRef<null | string>(null)
  const wasEnabledRef = useRef(enabled)

  // Idle gate (see voice-live-idle-gate.ts): the billed-session lifecycle for silent
  // stretches. The gate and its VAD live on their own mic stream so they survive the
  // session churn of a close → reopen cycle.
  const gateRef = useRef<null | LiveIdleGate>(null)
  const vadRef = useRef<null | MicVadHandle>(null)
  const gateMicRef = useRef<null | MediaStream>(null)
  const gateTimerRef = useRef<null | number>(null)
  // Set while OUR gate-initiated close is in flight, so onClosed can tell it apart
  // from the vendor's own close / connection loss.
  const gateClosingRef = useRef(false)
  // A gate reopen is in flight: the pre-roll flush + parked-reply delivery run at
  // the new session's first success.
  const reopenPendingRef = useRef(false)
  // Opening speech buffered between the reopen trigger and the new session (pre-roll).
  const reopenAudioRef = useRef<null | Blob>(null)
  // The gate's reopen callback outlives the render that armed it; keep it pointed at
  // the current start closure.
  const startRef = useRef<null | (() => Promise<void>)>(null)
  const gateConfigRef = useRef(gateConfig)
  gateConfigRef.current = gateConfig
  // Bumped by end() so a gate arming that loses the race to a conversation end
  // aborts instead of leaking a second mic stream.
  const gateEpochRef = useRef(0)

  const latest = useRef({
    activeToolLabel,
    beforeMicOpen,
    onFatalError,
    onInterrupt,
    onStopWord,
    onSubmit,
    pendingResponse,
    consumePendingResponse,
    seedHistory,
    onTranscribeAudio
  })

  latest.current = {
    activeToolLabel,
    beforeMicOpen,
    onFatalError,
    onInterrupt,
    onStopWord,
    onSubmit,
    pendingResponse,
    consumePendingResponse,
    seedHistory,
    onTranscribeAudio
  }

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    enabledRef.current = enabled
  }, [enabled])

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    busyRef.current = busy
  }, [busy])

  const setDelegation = useCallback((id: null | string) => {
    delegationRef.current = id
    setActiveDelegation(id)
  }, [])

  const refreshStatus = useCallback(() => {
    if (!sessionRef.current) {
      // While the idle gate holds the conversation (close in flight or the billed
      // session closed), the mic and VAD stay live and speech reopens — show
      // listening rather than a dropped conversation.
      const gate = gateRef.current

      setStatus(gate && gate.state !== 'open' ? 'listening' : 'idle')

      return
    }

    if (speakingRef.current) {
      setStatus('speaking')
    } else if (delegationRef.current) {
      setStatus('thinking')
    } else {
      setStatus('listening')
    }
  }, [])

  const end = useCallback(async () => {
    startEpochRef.current += 1
    startingRef.current = false
    // The conversation is over for real: disarm the gate (polling stops, reopens no-op)
    // and release its dedicated mic + timers.
    gateRef.current?.disarm()
    gateRef.current = null
    gateClosingRef.current = false
    reopenPendingRef.current = false
    reopenAudioRef.current = null

    if (gateTimerRef.current) {
      window.clearInterval(gateTimerRef.current)
      gateTimerRef.current = null
    }

    vadRef.current?.stop()
    vadRef.current = null
    gateMicRef.current?.getTracks().forEach(track => track.stop())
    gateMicRef.current = null

    if (utteranceTimerRef.current) {
      window.clearTimeout(utteranceTimerRef.current)
      utteranceTimerRef.current = null
    }

    userUtteranceRef.current = ''
    const session = sessionRef.current
    sessionRef.current = null
    setDelegation(null)
    spokenResponseIdRef.current = null
    spokenLengthRef.current = 0
    speakingRef.current = false
    session?.close()
    setMuted(false)
    setLevel(0)
    setStatus('idle')

    // Invalidate a gate arming that is still in flight (getUserMedia race with end()).
    gateEpochRef.current += 1
  }, [setDelegation])

  /**
   * A reply that completed while the billed session was closed (never spoken): deliver
   * it exactly once on the reopened session as session-wide commentary — the vendor's
   * way to say something with no delegation id (`session.commentary.append`,
   * `delegation_id: null`). `pendingResponse` reads THIS composer's messages and the
   * spoken-reply ledger is keyed by the chat session, so a result of another
   * conversation or project never lands here, and a delivered one never repeats (the
   * consume marks it spoken in the ledger).
   */
  const deliverParkedReply = useCallback((session: VoiceLiveSession) => {
    if (busyRef.current || delegationRef.current) {
      return
    }

    const response = latest.current.pendingResponse()

    if (!response || response.pending || !response.text.trim()) {
      return
    }

    session.speak(null, sanitizeTextForSpeech(response.text))
    spokenResponseIdRef.current = response.id
    latest.current.consumePendingResponse()
  }, [])

  /**
   * The opening words buffered while the billed session was closed (pre-roll): once
   * the replacement session is live, deliver them as session-wide steering context so
   * the model has what it missed ("keep microphone capture active and buffer the
   * opening speech through connection setup. Deliver that audio once the new session
   * is ready" — vendor live-conversations guide). Best-effort: no transcript seam or a
   * failed transcription just drops the buffer, and the live mic carries the rest.
   */
  const deliverReopenAudio = useCallback((session: VoiceLiveSession) => {
    const audio = reopenAudioRef.current
    reopenAudioRef.current = null

    if (!audio) {
      return
    }

    void Promise.resolve(latest.current.onTranscribeAudio?.(audio))
      .then(transcript => {
        const text = transcript?.replace(/\s+/g, ' ').trim()

        if (text) {
          session.instruct(
            `The voice session briefly disconnected (idle) and reconnected. The user had already ` +
              `started speaking; their buffered opening words, transcribed: "${text.slice(0, 1_000)}". ` +
              `Treat this as what the user said and continue from there.`
          )
        }
      })
      .catch(() => {
        // Pre-roll delivery is best-effort: the live mic carries the utterance on.
      })
  }, [])

  const start = useCallback(async () => {
    if (sessionRef.current || startingRef.current) {
      return
    }

    startingRef.current = true
    const epoch = ++startEpochRef.current

    try {
      await latest.current.beforeMicOpen?.()
    } catch {
      // A wake-pause failure must not block an explicit start.
    }

    if (!enabledRef.current || startEpochRef.current !== epoch) {
      startingRef.current = false

      return
    }

    const session = new VoiceLiveSession(
      {
        // The voice model answers a bare "stop" itself (it just goes quiet) and
        // never delegates it, so the spoken stop phrase is judged on the user
        // transcript once the utterance settles.
        onTranscript: fragment => {
          if (fragment.speaker !== 'user') {
            return
          }

          userUtteranceRef.current += fragment.text

          if (utteranceTimerRef.current) {
            window.clearTimeout(utteranceTimerRef.current)
          }

          utteranceTimerRef.current = window.setTimeout(() => {
            utteranceTimerRef.current = null
            const utterance = userUtteranceRef.current
            userUtteranceRef.current = ''

            if (sessionRef.current === session && isVoiceStopCommand(utterance)) {
              void end()
              latest.current.onStopWord?.()
            }
          }, UTTERANCE_SETTLE_MS)
        },
        onClosed: (reason, usageSeconds) => {
          if (sessionRef.current !== session) {
            return
          }

          // The idle gate's own close: the vendor confirmed `session.closed` — hand
          // the state to the gate instead of ending the conversation. The VAD stays
          // live and the next spoken words reopen the session.
          if (gateClosingRef.current) {
            gateClosingRef.current = false
            sessionRef.current = null
            setDelegation(null)
            gateRef.current?.notifyClosed()
            // Buffer pre-roll while the billed session is down: the next spoken
            // words are captured so the reopen can deliver the opening ones.
            vadRef.current?.startCapture()
            refreshStatus()

            return
          }

          sessionRef.current = null
          setDelegation(null)
          setStatus('idle')

          if (reason !== 'close_requested') {
            notify({
              kind: 'warning',
              message: liveEndedMessage(reason, usageSeconds, voiceCopy),
              title: voiceCopy.liveEnded
            })
            latest.current.onFatalError?.()
          }
        },
        onDelegation: (delegationId, context) => {
          if (sessionRef.current !== session) {
            return
          }

          const { context: voiceContext, prompt } = delegationPrompt(context)

          // A spoken stop command ends the conversation instead of becoming a turn.
          if (prompt && isVoiceStopCommand(prompt)) {
            void end()
            latest.current.onStopWord?.()

            return
          }

          // A newer request supersedes an in-flight turn: stop it so the answer
          // the voice speaks is for what the user asked last.
          if (busyRef.current) {
            void latest.current.onInterrupt?.()
          }

          setDelegation(delegationId)
          spokenResponseIdRef.current = null
          spokenLengthRef.current = 0
          lastToolLabelRef.current = null
          turnObservedRef.current = false
          submittedAtRef.current = Date.now()
          latest.current.consumePendingResponse()
          refreshStatus()
          void Promise.resolve(latest.current.onSubmit(prompt, voiceContext)).catch(error => {
            notifyError(error, voiceCopy.liveDelegationFailed)
            session.speak(delegationId, 'Sorry, I could not reach Hermes for that request.')
            setDelegation(null)
            refreshStatus()
          })
        },
        onError: (message, fatal) => {
          notify({ kind: fatal ? 'error' : 'warning', message, title: voiceCopy.liveError })
        },
        onSpeakingChange: speaking => {
          speakingRef.current = speaking
          setLevel(speaking ? 0.6 : 0)
          refreshStatus()
        }
      },
      ownerRef.current
    )

    sessionRef.current = session
    startingRef.current = false
    setMuted(false)
    setStatus('thinking')

    const wasGateReopen = reopenPendingRef.current

    try {
      await session.start(latest.current.seedHistory())

      if (sessionRef.current !== session || startEpochRef.current !== epoch) {
        session.close()

        return
      }

      refreshStatus()

      if (wasGateReopen) {
        reopenPendingRef.current = false
        gateRef.current?.notifyOpened(Date.now())
        deliverReopenAudio(session)
        deliverParkedReply(session)
      }
    } catch (error) {
      if (sessionRef.current === session) {
        sessionRef.current = null
      }

      session.close()

      if (startEpochRef.current !== epoch) {
        return
      }

      if (wasGateReopen) {
        reopenPendingRef.current = false
        gateRef.current?.recoverFromFailedReopen()
        refreshStatus()

        return
      }

      // Only a mic DOMException gets the recorder's copy: this catch also
      // takes non-mic start failures ('GPT-Live session already started',
      // 'Missing local SDP offer', API errors) — those keep their own message.
      notifyError(error instanceof DOMException ? micError(error, voiceCopy) : error, voiceCopy.couldNotStartSession)
      setStatus('idle')
      latest.current.onFatalError?.()
    }
  }, [deliverParkedReply, deliverReopenAudio, end, refreshStatus, setDelegation, voiceCopy])

  startRef.current = start

  // Drive the reply back into the voice: stream commentary as Hermes writes
  // it (sentence-chunked), quiet tool progress as thinking appends, and clear
  // the delegation when the turn settles.
  // eslint-disable-next-line no-restricted-syntax -- turn-coordination refs (delegation id / spoken cursor), not atom mirrors
  useEffect(() => {
    const session = sessionRef.current
    const delegationId = delegationRef.current

    if (!session || !delegationId) {
      return undefined
    }

    const tick = () => {
      if (sessionRef.current !== session || delegationRef.current !== delegationId) {
        return
      }

      if (busyRef.current) {
        turnObservedRef.current = true
      }

      const tool = latest.current.activeToolLabel?.() ?? null

      if (tool && tool !== lastToolLabelRef.current) {
        lastToolLabelRef.current = tool
        session.think(delegationId, `Hermes is working: ${tool}. Not done yet.`)
      }

      const response = latest.current.pendingResponse()

      if (response) {
        turnObservedRef.current = true

        if (spokenResponseIdRef.current !== response.id) {
          spokenResponseIdRef.current = response.id
          spokenLengthRef.current = 0
        }

        const spoken = sanitizeTextForSpeech(response.text)

        // Append only completed sentences while streaming; the tail lands on settle.
        if (response.pending || busyRef.current) {
          const boundary = spoken.lastIndexOf('. ', spoken.length - 2)
          const cut = boundary > spokenLengthRef.current ? boundary + 1 : spokenLengthRef.current

          if (cut > spokenLengthRef.current) {
            session.speak(delegationId, spoken.slice(spokenLengthRef.current, cut))
            spokenLengthRef.current = cut
          }

          return
        }

        if (spoken.length > spokenLengthRef.current) {
          session.speak(delegationId, spoken.slice(spokenLengthRef.current))
          spokenLengthRef.current = spoken.length
        }

        latest.current.consumePendingResponse()
        setDelegation(null)
        refreshStatus()

        return
      }

      // The submit ack lags: give the turn time to be seen running before
      // reading "idle and no reply" as a finished turn.
      if (
        !busyRef.current &&
        (turnObservedRef.current || Date.now() - submittedAtRef.current > SUBMIT_SETTLE_GRACE_MS)
      ) {
        // Turn settled without a speakable reply (tool-only, error, interrupted).
        if (spokenLengthRef.current === 0) {
          session.think(delegationId, 'Hermes finished that request without a spoken result.')
        }

        setDelegation(null)
        refreshStatus()
      }
    }

    const timer = window.setInterval(tick, 200)
    tick()

    return () => window.clearInterval(timer)
  }, [activeDelegation, busy, refreshStatus, setDelegation, status])

  const toggleMute = useCallback(() => {
    setMuted(value => {
      const next = !value
      sessionRef.current?.setMuted(next)

      return next
    })
  }, [])

  /** No explicit turn boundary in full duplex; a nudge tells the voice to answer now. */
  const stopTurn = useCallback(() => {
    sessionRef.current?.instruct('The user has finished speaking. Respond now to what they said.')
  }, [])

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    if (enabled && !wasEnabledRef.current) {
      void start()
    }

    if (!enabled && wasEnabledRef.current) {
      void end()
    }

    wasEnabledRef.current = enabled
  }, [enabled, end, start])

  useEffect(() => () => void end(), [end])

  // Idle gate: a dedicated mic + VAD that survive session churn, plus the poll
  // ticker. Armed once per conversation (gate config read at mount); the billed
  // session's start/close cycles merely notify the gate.
  // eslint-disable-next-line no-restricted-syntax -- gate lifecycle, not an atom mirror
  useEffect(() => {
    if (!enabled) {
      return undefined
    }

    const config = gateConfigRef.current

    if (config && !config.enabled) {
      return undefined
    }

    const epoch = ++gateEpochRef.current
    let disposed = false

    void (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true }
        })

        if (disposed || gateEpochRef.current !== epoch) {
          stream.getTracks().forEach(track => track.stop())

          return
        }

        gateMicRef.current = stream
        const vad = createMicVad(stream, () => speakingRef.current)

        vad.onSpeechStart = () => {
          // Immediate wake on the VAD edge — don't wait for the next ticker tick.
          gateRef.current?.poll(Date.now(), {
            assistantSpeaking: false,
            pendingWork: false,
            userSpeaking: true
          })
        }

        vadRef.current = vad

        const gate = new LiveIdleGate(
          {
            onClose: () => {
              const session = sessionRef.current

              if (!session) {
                gateRef.current?.notifyClosed()

                return
              }

              gateClosingRef.current = true
              session.close()
            },
            onReopen: () => {
              // Flush the pre-roll now (capture ends) and mint the replacement session.
              reopenAudioRef.current = vadRef.current?.takeUtterance() ?? null
              reopenPendingRef.current = true
              void startRef.current?.()
            }
          },
          { silenceMs: config?.silenceMs }
        )

        gateRef.current = gate
        gate.notifyOpened(Date.now())
        gateTimerRef.current = window.setInterval(() => {
          const currentGate = gateRef.current
          const currentVad = vadRef.current

          if (!currentGate || !currentVad) {
            return
          }

          currentGate.poll(Date.now(), {
            assistantSpeaking: speakingRef.current,
            pendingWork: busyRef.current || delegationRef.current !== null,
            userSpeaking: currentVad.speaking
          })
        }, 500)
      } catch {
        // No spare capture device → no idle gate; the session simply stays open.
      }
    })()

    return () => {
      disposed = true
    }
  }, [enabled])

  return { end, level, muted, start, status, stopTurn, toggleMute }
}
