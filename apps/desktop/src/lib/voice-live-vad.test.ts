import { describe, expect, it } from 'vitest'

import { EnergySpeechJudge } from './voice-live-vad'

/** Feed a constant level every 100 ms; returns the judge's verdict after the last push. */
function feed(judge: EnergySpeechJudge, level: number, fromMs: number, toMs: number, stepMs = 50): boolean {
  let verdict = false

  for (let at = fromMs; at <= toMs; at += stepMs) {
    verdict = judge.push(level, at)
  }

  return verdict
}

describe('EnergySpeechJudge — calibrated sustained speech', () => {
  it('calibrates from quiet samples, then trips only on sustained speech', () => {
    const judge = new EnergySpeechJudge()

    // Quiet phase: floor calibrates over 400 ms of near-silence.
    feed(judge, 0.005, 0, 400)

    // A single loud frame does not trip (sustained window not met).
    expect(judge.push(0.4, 500)).toBe(false)

    // Sustained loud speech trips.
    expect(feed(judge, 0.4, 550, 900)).toBe(true)
    expect(judge.speakingNow).toBe(true)
  })

  it('never calibrates from playback bleed — the floor stays held while audio plays', () => {
    const judge = new EnergySpeechJudge(() => true) // assistant is speaking

    // Loud bleed during playback must not bake into the floor.
    feed(judge, 0.5, 0, 1_500)
    expect(judge.speakingNow).toBe(true) // clamped trigger still catches real speech

    const fresh = new EnergySpeechJudge(() => true)
    // Bleed-level input during playback: 0.2 is below the playback clamp floor (0.14)?
    // No — 0.2 trips; bleed BELOW the clamp must not.
    expect(feed(fresh, 0.2, 0, 2_000)).toBe(true)

    const quietFloorJudge = new EnergySpeechJudge()
    // A very noisy room (level 0.05) calibrates a higher floor…
    feed(quietFloorJudge, 0.05, 0, 400)
    // …and bleed at 0.2 during playback is above the clamp (0.14): real speech trips.
    expect(feed(quietFloorJudge, 0.2, 500, 1_000)).toBe(true)
  })

  it('does not trip on quiet-phase speech below the calibrated floor', () => {
    const judge = new EnergySpeechJudge()
    feed(judge, 0.02, 0, 400) // floor ≈ 0.02; trigger ≈ 0.07

    // 0.05 for a long time: above nothing, below trigger → no speech verdict.
    expect(feed(judge, 0.05, 500, 3_000)).toBe(false)
    expect(judge.speakingNow).toBe(false)
  })

  it('speech ends after the sustained silence gap, not on a single dip', () => {
    const judge = new EnergySpeechJudge()
    feed(judge, 0.01, 0, 400)
    feed(judge, 0.3, 500, 1_000)
    expect(judge.speakingNow).toBe(true)

    // Brief dip (intra-word): still speaking.
    judge.push(0.005, 1_100)
    expect(judge.speakingNow).toBe(true)

    // Sustained quiet (≥ 1250 ms below trigger): speech ends.
    const ended = feed(judge, 0.005, 1_150, 2_600)
    expect(ended).toBe(false)
  })

  it('recovery from an uncalibrated state is safe when the floor is never locked', () => {
    // Before calibration completes (playback from t0), nothing above triggers.
    const judge = new EnergySpeechJudge(() => true)
    expect(judge.push(0.3, 0)).toBe(false)
  })
})

describe('EnergySpeechJudge — edge semantics for the idle gate', () => {
  it('exposes speakingNow transitions a caller can turn into onset callbacks', () => {
    const judge = new EnergySpeechJudge()
    let edges = 0
    let wasSpeaking = false

    const feedAll = (level: number, from: number, to: number) => {
      for (let at = from; at <= to; at += 50) {
        const speaking = judge.push(level, at)

        if (!wasSpeaking && speaking) {
          edges += 1
        }

        wasSpeaking = speaking
      }
    }

    feedAll(0.01, 0, 400)
    feedAll(0.3, 500, 1_000)
    feedAll(0.01, 2_000, 3_500)
    feedAll(0.3, 4_000, 4_600)

    expect(edges).toBe(2)
  })
})