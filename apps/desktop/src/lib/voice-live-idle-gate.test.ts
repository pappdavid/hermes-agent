import { describe, expect, it, vi } from 'vitest'

import { DEFAULT_IDLE_SILENCE_MS, LiveIdleGate } from './voice-live-idle-gate'

const SILENT = { assistantSpeaking: false, pendingWork: false, userSpeaking: false }
const TALKING = { assistantSpeaking: false, pendingWork: false, userSpeaking: true }

/** The gate clamps any requested window to a 5 s floor (anti-churn). */
const WIN = 5_000

function makeGate(silenceMs = WIN) {
  const onClose = vi.fn()
  const onReopen = vi.fn()

  return { gate: new LiveIdleGate({ onClose, onReopen }, { silenceMs }), onClose, onReopen }
}

describe('LiveIdleGate — close on genuine silence', () => {
  it('closes only after the full silence window of quiet, playback-finished, no-pending-work', () => {
    const { gate, onClose } = makeGate()

    // Speech resets the window; the silence window then runs from the first quiet poll.
    gate.poll(0, TALKING)
    gate.poll(1_000, SILENT)
    gate.poll(1_000 + WIN - 1, SILENT)
    expect(onClose).not.toHaveBeenCalled()

    // Window completes.
    gate.poll(1_000 + WIN, SILENT)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('resets the window when the assistant is playing back or work is pending', () => {
    const { gate, onClose } = makeGate()

    gate.poll(0, SILENT)
    gate.poll(WIN / 2, { ...SILENT, assistantSpeaking: true })
    gate.poll(WIN + 1_000, SILENT) // silence restarted here by the playback interrupt
    gate.poll(2 * WIN + 1_000, { ...SILENT, pendingWork: true })
    gate.poll(3 * WIN + 1_000, SILENT) // silence restarted again
    expect(onClose).not.toHaveBeenCalled()

    gate.poll(4 * WIN + 1_000, SILENT)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does not close while a delegation is pending even if the mic is quiet for the whole window', () => {
    const { gate, onClose } = makeGate()

    gate.poll(0, { ...SILENT, pendingWork: true })
    gate.poll(10 * 60_000, { ...SILENT, pendingWork: true })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('silence accounting is VAD-signal driven only — no transcripts involved', () => {
    const { gate } = makeGate()
    gate.poll(0, SILENT)

    expect(gate.silenceFor(WIN - 1)).toBe(WIN - 1)
  })

  it('uses the 3-minute default and floors tiny windows at 5 s', () => {
    expect(DEFAULT_IDLE_SILENCE_MS).toBe(180_000)

    const { gate, onClose } = makeGate(180_000)
    gate.poll(0, SILENT)
    gate.poll(179_999, SILENT)
    expect(onClose).not.toHaveBeenCalled()
    gate.poll(180_000, SILENT)
    expect(onClose).toHaveBeenCalledTimes(1)

    const tiny = new LiveIdleGate({ onClose: vi.fn(), onReopen: vi.fn() }, { silenceMs: 1 })
    tiny.poll(0, SILENT)
    tiny.poll(WIN, SILENT)
    expect(tiny.state).toBe('closing')
  })
})

describe('LiveIdleGate — close → reopen handoff', () => {
  it('holds reopening-speech while the close is in flight, then reopens from closed', () => {
    const { gate, onClose, onReopen } = makeGate()

    gate.poll(0, SILENT)
    gate.poll(WIN, SILENT)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(gate.state).toBe('closing')

    // The vendor session still exists while the close is in flight: speech must not
    // mint a second session.
    gate.poll(WIN + 10, TALKING)
    gate.poll(WIN + 30, TALKING)
    expect(onReopen).not.toHaveBeenCalled()

    // The vendor confirmed `session.closed` → closed; speech now reopens.
    gate.notifyClosed()
    expect(gate.state).toBe('closed')

    gate.poll(WIN + 60, TALKING)
    expect(onReopen).toHaveBeenCalledTimes(1)
    expect(gate.state).toBe('reopening')
    gate.notifyOpened(WIN + 70)
    expect(gate.state).toBe('open')
  })

  it('a fresh silence window after a reopen closes the new session in turn', () => {
    const { gate, onClose, onReopen } = makeGate()

    gate.poll(0, SILENT)
    gate.poll(WIN, SILENT) // first close armed
    gate.notifyClosed()
    gate.poll(WIN + 100, TALKING) // reopen armed
    gate.notifyOpened(WIN + 200) // new session up — silence counts from here

    expect(onClose).toHaveBeenCalledTimes(1)
    gate.poll(WIN + 200 + WIN, SILENT)
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(onReopen).toHaveBeenCalledTimes(1)
  })

  it('a close confirmed without a reopen waits for speech (conversation stays active)', () => {
    const { gate, onReopen } = makeGate()

    gate.poll(0, SILENT)
    gate.poll(WIN, SILENT)
    gate.notifyClosed()
    expect(gate.state).toBe('closed')

    gate.poll(1_000, SILENT)
    expect(onReopen).not.toHaveBeenCalled()

    gate.poll(2_000, TALKING)
    expect(onReopen).toHaveBeenCalledTimes(1)
    expect(gate.state).toBe('reopening')
  })

  it('a stale session.closed ack after a reopen was armed is ignored', () => {
    const { gate, onClose } = makeGate()

    gate.poll(0, SILENT)
    gate.poll(WIN, SILENT)
    gate.notifyClosed()
    gate.poll(WIN + 100, TALKING) // reopen armed

    gate.notifyClosed() // stale ack
    expect(gate.state).toBe('reopening')

    gate.notifyOpened(WIN + 200)
    expect(gate.state).toBe('open')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('disarm makes every subsequent poll inert', () => {
    const onClose = vi.fn()
    const onReopen = vi.fn()
    const gate = new LiveIdleGate({ onClose, onReopen }, { silenceMs: WIN })

    gate.poll(0, SILENT)
    gate.disarm()

    gate.poll(10_000, SILENT)
    gate.poll(20_000, TALKING)
    gate.notifyClosed()
    gate.notifyOpened(30_000)
    gate.poll(40_000, TALKING)

    expect(onClose).not.toHaveBeenCalled()
    expect(onReopen).not.toHaveBeenCalled()
  })
})