/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

function fixture() {
    let scheduled
    let sample = null
    let drains = 0
    let wallTime = 0
    const { watchWebRtcPlayback } = load("src/app/lib/webrtcMicrophoneGate.ts", {
        globals: {
            setTimeout(callback) { scheduled = callback; return 1 },
            clearTimeout() { scheduled = undefined },
            performance: { now: () => wallTime },
        },
    })
    const watch = watchWebRtcPlayback(() => sample, () => { drains++ })
    return {
        watch,
        drains: () => drains,
        sample(time, rms = 0) {
            sample = time === null ? null : { time, rms, duration: 0.17 }
            scheduled?.()
        },
        advance(ms) { wallTime += ms },
        quietFrom(time, observations) {
            for (let i = 0; i < observations; i++) this.sample(time + i * 0.1)
        },
    }
}

test("internal 1 to 2 second pauses after generation finish do not release WebRTC playback", () => {
    for (const duration of [1, 1.5, 2]) {
        const playback = fixture()
        playback.sample(1, 0.05)
        playback.watch.generationCompleted()
        playback.quietFrom(1.1, Math.round(duration / 0.1))
        assert.equal(playback.drains(), 0, `internal pause of ${duration}s`)
        playback.sample(1.1 + duration, 0.05)
        assert.equal(playback.drains(), 0)
        playback.quietFrom(1.2 + duration, 25)
        assert.equal(playback.drains(), 1)
    }
})
