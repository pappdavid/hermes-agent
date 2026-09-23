// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { VoiceLiveHandlers } from '@/lib/voice-live'
import { $notifications, clearNotifications } from '@/store/notifications'

import { useVoiceLiveConversation } from './use-voice-live-conversation'

// The transport is the same seam as the toast tests: a fake session records its calls
// so the gate's close/reopen can be driven and asserted without WebRTC.
const transport = vi.hoisted(() => ({
  failure: null as unknown,
  handlers: [] as VoiceLiveHandlers[],
  sessions: [] as Array<{
    close: ReturnType<typeof vi.fn>
    instruct: ReturnType<typeof vi.fn>
    setMuted: ReturnType<typeof vi.fn>
    speak: ReturnType<typeof vi.fn>
    think: ReturnType<typeof vi.fn>
  }>
}))

vi.mock('@/lib/voice-live', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>

  return {
    ...actual,
    VoiceLiveSession: class {
      close = vi.fn()
      instruct = vi.fn()
      setMuted = vi.fn()
      speak = vi.fn()
      think = vi.fn()

      constructor(handlers: VoiceLiveHandlers) {
        transport.handlers.push(handlers)
        transport.sessions.push(this)
      }

      async start(): Promise<void> {
        if (transport.failure) {
          throw transport.failure
        }
      }
    }
  }
})

// The gate VAD handle is fully faked: the hook drives startCapture / takeUtterance /
// stop, tests drive `speaking` and `onSpeechStart`. Mount order = handle order, so each
// hook instance's handle is the next one pushed (captured right after its gate arms).
const vadHandles = vi.hoisted(() => {
  const handles: Array<{
    speaking: boolean
    onSpeechStart: () => void
    startCapture: ReturnType<typeof vi.fn>
    takeUtterance: ReturnType<typeof vi.fn>
    stop: ReturnType<typeof vi.fn>
  }> = []

  return handles
})

vi.mock('@/lib/voice-live-vad', () => ({
  createMicVad: () => {
    const handle = {
      speaking: false,
      onSpeechStart: () => undefined,
      startCapture: vi.fn(),
      takeUtterance: vi.fn(() => null),
      stop: vi.fn()
    }

    vadHandles.push(handle)

    return handle
  }
}))

const GATE_ON = { enabled: true, silenceMs: 5_000 }
const GATE_OFF = { enabled: false, silenceMs: 5_000 }

function stubMediaDevices() {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => ({ getTracks: () => [] } as unknown as MediaStream))
    }
  })
}

interface MountOptions {
  busy?: boolean
  consumePendingResponse?: () => void
  gateConfig?: { enabled: boolean; silenceMs: number }
  onFatalError?: () => void
  onTranscribeAudio?: (audio: Blob) => Promise<string>
  pendingResponse?: () => null | { id: string; pending: boolean; text: string }
}

function mountLive(options: MountOptions = {}) {
  const consumePendingResponse = options.consumePendingResponse ?? vi.fn()
  const pendingResponse = options.pendingResponse ?? (() => null)
  const onFatalError = options.onFatalError ?? vi.fn()

  const hook = renderHook(() =>
    useVoiceLiveConversation({
      busy: options.busy ?? false,
      consumePendingResponse,
      enabled: true,
      gateConfig: options.gateConfig ?? GATE_ON,
      onFatalError,
      onTranscribeAudio: options.onTranscribeAudio,
      onSubmit: vi.fn(),
      pendingResponse,
      seedHistory: () => []
    })
  )

  return { consumePendingResponse, hook, onFatalError }
}

const lastSession = () => transport.sessions.at(-1)

  /** Mount, explicitly start the conversation (like a real user press), flush the gate arm. */
  async function openConversation(options?: MountOptions) {
    const mounted = mountLive(options)

    await act(async () => {
      await mounted.hook.result.current.start()
    })
    await act(async () => {})

    // Capture THIS mount's handle by value — later mounts push newer handles.
    return { ...mounted, session: lastSession()!, vad: vadHandles.at(-1)! }
  }

describe('GPT-Live idle gate — close on silence', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    clearNotifications()
    transport.failure = null
    transport.handlers.length = 0
    transport.sessions.length = 0
    vadHandles.length = 0
    stubMediaDevices()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('closes the billed session after the silence window and keeps the conversation listening', async () => {
    const { hook, onFatalError, session, vad } = await openConversation()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_500)
    })

    expect(session.close).toHaveBeenCalledTimes(1)

    // The vendor confirmed the close: the conversation continues (listening), no
    // "voice ended" toast, no fatal teardown.
    await act(async () => {
      transport.handlers.at(-1)?.onClosed('close_requested', null)
    })

    expect(hook.result.current.status).toBe('listening')
    expect($notifications.get()).toHaveLength(0)
    expect(onFatalError).not.toHaveBeenCalled()
  })

  it('does not close while a Hermes turn is pending (busy)', async () => {
    const { session } = await openConversation({ busy: true })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })

    expect(session.close).not.toHaveBeenCalled()
  })

  it('does not arm at all when the gate is disabled', async () => {
    const { session } = await openConversation({ gateConfig: GATE_OFF })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })

    expect(session.close).not.toHaveBeenCalled()
    expect(vadHandles).toHaveLength(0)
  })

  it('an open conversation where the VAD hears speech never closes', async () => {
    const { session, vad } = await openConversation()

    vad.speaking = true

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })

    expect(session.close).not.toHaveBeenCalled()
    void vad
  })
})

describe('GPT-Live idle gate — reopen on speech', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    clearNotifications()
    transport.failure = null
    transport.handlers.length = 0
    transport.sessions.length = 0
    vadHandles.length = 0
    stubMediaDevices()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  /** Close via the gate and confirm the vendor ack. */
  async function closeViaGate() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_500)
    })
    await act(async () => {
      transport.handlers.at(-1)?.onClosed('close_requested', null)
    })
  }

  it('reopens on speech, delivers the pre-roll transcript and a parked reply exactly once', async () => {
    const onTranscribeAudio = vi.fn(async (_audio: Blob) => 'actually, check the build first')
    const parked = { id: 'reply-1', pending: false, text: 'The build passed.' }
    const consumePendingResponse = vi.fn()

    const { hook, session } = await openConversation({
      consumePendingResponse,
      onTranscribeAudio,
      pendingResponse: () => parked
    })

    await closeViaGate()

    const vad = vadHandles.at(-1)!
    vad.takeUtterance.mockReturnValue(new Blob(['preroll']))

    // Speech while closed → the gate reopens → a replacement session mints.
    await act(async () => {
      vad.onSpeechStart()
      await vi.advanceTimersByTimeAsync(200)
    })
    await act(async () => {})

    expect(lastSession()).not.toBe(session)
    expect(session.close).toHaveBeenCalledTimes(1)
    expect(onTranscribeAudio).toHaveBeenCalledTimes(1)
    expect(onTranscribeAudio.mock.calls[0]?.[0]).toBeInstanceOf(Blob)

    // The buffered opening words reach the new session as context…
    expect(lastSession()?.instruct).toHaveBeenCalledWith(expect.stringContaining('check the build first'))
    // …and the parked reply is spoken exactly once, session-wide (no delegation id).
    expect(lastSession()?.speak).toHaveBeenCalledWith(null, 'The build passed.')
    expect(consumePendingResponse).toHaveBeenCalledTimes(1)
    void hook
  })

  it('a reopen that fails to start stays recoverable — the next speech retries it', async () => {
    const { hook, onFatalError, session, vad } = await openConversation()

    await closeViaGate()

    // Reopen with a failing transport: the gate returns to closed, the conversation
    // survives (no fatal teardown), and the next speech onset retries the start.
    await act(async () => {
      transport.failure = new Error('connection refused')
      vadHandles.at(-1)!.onSpeechStart()
      await vi.advanceTimersByTimeAsync(100)
    })
    await act(async () => {
      transport.failure = null
    })

    expect(onFatalError).not.toHaveBeenCalled()
    expect(hook.result.current.status).not.toBe('idle')
    expect(session.close).toHaveBeenCalledTimes(1)

    await act(async () => {
      vadHandles.at(-1)!.onSpeechStart()
      await vi.advanceTimersByTimeAsync(100)
    })
    await act(async () => {})

    expect(transport.sessions.length).toBeGreaterThanOrEqual(3)
    expect(hook.result.current.status).toBe('listening')
  })

  it('parked replies never cross conversations — each scope delivers only its own', async () => {
    const REPLY_A = { id: 'a1', pending: false, text: 'Reply for conversation A.' }
    const REPLY_B = { id: 'b1', pending: false, text: 'Reply for conversation B.' }
    const consumeA = vi.fn()
    const consumeB = vi.fn()

    const { session: sessionA, vad: vadA } = await openConversation({
      consumePendingResponse: consumeA,
      pendingResponse: () => REPLY_A
    })

    const { vad: vadB } = await openConversation({
      consumePendingResponse: consumeB,
      pendingResponse: () => REPLY_B
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_500)
    })
    // Both conversations idle out; confirm each vendor close (mount order = handler order).
    await act(async () => {
      transport.handlers.forEach(handler => handler.onClosed('close_requested', null))
    })

    const sessionsBeforeReopen = transport.sessions.length
    vadA.takeUtterance.mockReturnValue(null)

    await act(async () => {
      vadA.onSpeechStart()
      await vi.advanceTimersByTimeAsync(100)
    })
    await act(async () => {})

    // Only the reopened conversation's own parked reply is spoken; the other
    // conversation's reply is never touched (correlation isolation by scope).
    expect(transport.sessions.at(-1)).not.toBe(sessionA)
    expect(transport.sessions.at(-1)?.speak).toHaveBeenCalledWith(null, REPLY_A.text)
    expect(consumeA).toHaveBeenCalledTimes(1)
    expect(consumeB).not.toHaveBeenCalled()
    expect(transport.sessions.length).toBeGreaterThan(sessionsBeforeReopen)
    void vadB  })
})