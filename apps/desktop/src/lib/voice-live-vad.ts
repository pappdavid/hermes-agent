/**
 * Local mic VAD for the GPT-Live idle gate — the desktop's own WebRTC-class energy
 * detector, mirroring the proven math of `voice-barge-in.ts` (which mirrors
 * `tools/voice_mode.full_duplex_listen`): calibrated quiet floor, phase-aware trigger
 * clamps during playback, and a sustained-window majority so intra-word dips don't
 * reset progress. Fully local — no model download, no network, no extra dependency.
 *
 * While the gate's session is closed, a MediaRecorder keeps rolling on the same stream
 * (the barge-in pre-roll pattern): when speech trips the reopen trigger, the buffered
 * opening words can be flushed to the replacement session so the reconnect does not
 * clip them ("keep microphone capture active and buffer the opening speech through
 * connection setup" — vendor live-conversations guide).
 */

/** Byte-domain trigger floor (matches the voice loop's silenceLevel). */
const MIN_TRIGGER_LEVEL = 0.075
const FLOOR_MULTIPLIER = 3.5
const CALIBRATION_MS = 400
const FLOOR_SAMPLE_CAP = 200
/** Sustained-speech window and its majority, so intra-word dips don't reset progress. */
const SUSTAINED_MS = 300
const SUSTAINED_MAJORITY = 0.8
/** Playback clamps (scaled from the Python voice loop's int16 RMS constants). */
const PLAYBACK_MIN_TRIGGER_LEVEL = 0.14
const TRIGGER_CEILING_LEVEL = 0.37
const PLAYBACK_GRACE_MS = 500
const PLAYBACK_GAP_FOR_GRACE_MS = 1_000
/** How long below the trigger before speech is judged over (matches the voice loop). */
const SPEECH_SILENCE_MS = 1_250
/** Cap the pre-roll while quiet so a long closed stretch doesn't accumulate the whole wait. */
const CAPTURE_RESTART_MS = 5_000

/**
 * Pure sustained-speech judge over an incoming level series. Testable without a DOM:
 * feed it levels and timestamps, read `speaking` and the start edges.
 */
export class EnergySpeechJudge {
  private readonly isPlayback: () => boolean
  private speaking = false
  private readonly floorSamples: number[] = []
  private readonly recentAbove: Array<{ above: boolean; at: number }> = []
  private calibratedSince: null | number = null
  private floorLocked = false
  private quietFloor = 0
  private playbackSeen = false
  private lastPlayingAt = 0
  private graceUntil = 0
  private wasPlaying = false
  private quietSince: null | number = null

  constructor(isPlayback: () => boolean = () => false) {
    this.isPlayback = isPlayback
  }

  /** Calibrated quiet floor × multiplier; clamped up during playback so speaker bleed
   *  alone can't trip, but capped so speech stays reachable over loud playback. */
  private triggerFor(playing: boolean): number {
    const level = Math.max(MIN_TRIGGER_LEVEL, this.quietFloor * FLOOR_MULTIPLIER)

    if (!playing) {
      return level
    }

    return Math.min(Math.max(level, PLAYBACK_MIN_TRIGGER_LEVEL), TRIGGER_CEILING_LEVEL)
  }

  /** Feed one sampled mic level; returns the current sustained-speech verdict. */
  push(level: number, now: number): boolean {
    const playing = this.isPlayback()
    const trigger = this.triggerFor(playing)

    // Quiet-floor calibration uses quiet-phase samples only — calibrating while the
    // speaker is audible bakes bleed into the floor (echoCancellation does not reliably
    // cancel same-app playback on Windows). Held through playback, re-tracked while quiet.
    if (!this.floorLocked) {
      if (!playing) {
        this.calibratedSince ??= now
        this.pushFloor(level)
      }

      if (playing || (this.calibratedSince !== null && now - this.calibratedSince >= CALIBRATION_MS)) {
        this.floorLocked = true
      }
    } else if (!playing && level < trigger) {
      this.pushFloor(level)
    }

    // Grace only when playback starts after a real gap, so flapping of the playing
    // flag between sentences can't chain grace windows.
    if (playing && !this.wasPlaying) {
      if (!this.playbackSeen || now - this.lastPlayingAt >= PLAYBACK_GAP_FOR_GRACE_MS) {
        this.graceUntil = now + PLAYBACK_GRACE_MS
      }

      this.playbackSeen = true
    }

    this.wasPlaying = playing

    if (playing) {
      this.lastPlayingAt = now
    }

    const above = this.floorLocked && level >= trigger && now >= this.graceUntil
    this.recentAbove.push({ above, at: now })

    while (this.recentAbove.length && now - this.recentAbove[0].at > SUSTAINED_MS) {
      this.recentAbove.shift()
    }

    const aboveCount = this.recentAbove.reduce((count, sample) => count + (sample.above ? 1 : 0), 0)
    const spanMs = this.recentAbove.length ? now - this.recentAbove[0].at : 0

    const sustained =
      above &&
      spanMs >= SUSTAINED_MS * SUSTAINED_MAJORITY &&
      aboveCount >= this.recentAbove.length * SUSTAINED_MAJORITY

    if (sustained) {
      this.speaking = true
      this.quietSince = null
    } else if (!above && this.speaking) {
      this.quietSince ??= now

      if (now - this.quietSince >= SPEECH_SILENCE_MS) {
        this.speaking = false
        this.quietSince = null
      }
    }

    return this.speaking
  }

  get speakingNow(): boolean {
    return this.speaking
  }

  private pushFloor(level: number): void {
    this.floorSamples.push(level)

    if (this.floorSamples.length > FLOOR_SAMPLE_CAP) {
      this.floorSamples.shift()
    }

    this.quietFloor = [...this.floorSamples].sort((a, b) => a - b)[this.floorSamples.length >> 1] ?? 0
  }
}

export interface MicVadHandle {
  /** Sustained user speech is present right now. */
  readonly speaking: boolean
  /** Fired on the false→true speech edge. Assign a handler before start(). */
  onSpeechStart: () => void
  /** Begin buffering pre-roll (the gate closed — the billed session cannot listen). */
  startCapture(): void
  /** Flush and return the buffered opening speech (pre-roll included), or null when
   *  capture was unavailable. Ends the capture. */
  takeUtterance(): Blob | null
  /** Release the capture and analysers (the conversation ended). */
  stop(): void
}

/**
 * DOM adapter: samples the stream with an AnalyserNode on a rAF loop and drives an
 * `EnergySpeechJudge`; records the stream while capture is active so a reopen can
 * deliver the buffered opening speech. jsdom-free — tests inject levels directly
 * into `EnergySpeechJudge` and the gate/hook tests fake this whole handle.
 */
export function createMicVad(stream: MediaStream, isPlayback: () => boolean = () => false): MicVadHandle {
  const judge = new EnergySpeechJudge(isPlayback)
  let context: AudioContext | null = null
  let frame: null | number = null
  let recorder: null | MediaRecorder = null
  let recorderMimeType = ''
  let chunks: Blob[] = []
  let captureActive = false
  let segmentStartedAt = 0
  let disposed = false

  const startSegment = () => {
    if (!stream || typeof MediaRecorder === 'undefined') {
      return
    }

    recorderMimeType =
      ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'].find(type =>
        MediaRecorder.isTypeSupported(type)
      ) ?? ''

    try {
      recorder = new MediaRecorder(stream, recorderMimeType ? { mimeType: recorderMimeType } : undefined)
    } catch {
      recorder = null

      return
    }

    chunks = []
    segmentStartedAt = Date.now()

    recorder.ondataavailable = event => {
      if (event.data.size > 0) {
        chunks.push(event.data)
      }
    }

    recorder.start(250)
  }

  const stopSegment = (onDone?: () => void) => {
    const active = recorder

    if (!active || active.state === 'inactive') {
      recorder = null
      onDone?.()

      return
    }

    active.onstop = () => {
      recorder = null
      onDone?.()
    }

    active.ondataavailable = null

    try {
      active.stop()
    } catch {
      recorder = null
      onDone?.()
    }
  }

  const flushUtterance = (): Blob | null => {
    const type = recorder?.mimeType || recorderMimeType || 'audio/webm'
    const audio = chunks.length ? new Blob(chunks, { type }) : null
    chunks = []

    return audio
  }

  const handle: MicVadHandle = {
    get speaking(): boolean {
      return judge.speakingNow
    },
    onSpeechStart: () => undefined,
    startCapture: () => {
      captureActive = true

      if (!recorder && !disposed) {
        startSegment()
      }
    },
    takeUtterance: () => {
      captureActive = false
      const audio = flushUtterance()
      stopSegment()

      return audio
    },
    stop: () => {
      disposed = true
      captureActive = false
      stopSegment()

      if (frame !== null) {
        window.cancelAnimationFrame(frame)
        frame = null
      }

      void context?.close().catch(() => undefined)
      context = null
    }
  }

  // rAF loop: sample mic energy → drive the judge → fire the onset edge; rotate the
  // recorder while quiet so a long closed stretch never accumulates a huge blob.
  void (async () => {
    try {
      context = new AudioContext()
      const analyser = context.createAnalyser()
      analyser.fftSize = 256
      context.createMediaStreamSource(stream).connect(analyser)
      const buffer = new Uint8Array(analyser.fftSize)

      const tick = () => {
        if (disposed) {
          return
        }

        analyser.getByteTimeDomainData(buffer)

        let sum = 0

        for (const value of buffer) {
          const centered = value - 128
          sum += centered * centered
        }

        const level = Math.min(1, Math.sqrt(sum / buffer.length) / 42)
        const wasSpeaking = judge.speakingNow
        judge.push(level, Date.now())

        if (!wasSpeaking && judge.speakingNow) {
          handle.onSpeechStart()
        }

        if (
          recorder &&
          recorder.state === 'recording' &&
          !judge.speakingNow &&
          Date.now() - segmentStartedAt >= CAPTURE_RESTART_MS
        ) {
          stopSegment(() => {
            if (captureActive && !disposed) {
              startSegment()
            } else {
              chunks = []
            }
          })
        }

        frame = window.requestAnimationFrame(tick)
      }

      tick()
    } catch {
      handle.stop()
    }
  })()

  return handle
}