/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const speech = load("src/app/lib/client/speechPlayback.ts", { dependencies: { react: { useSyncExternalStore() {} } } })

function player(log, name) {
    const audio = { paused: false, playbackRate: 1, pause() { this.paused = true }, play() { this.paused = false; return Promise.resolve() } }
    const owner = Symbol(name)
    return {
        owner,
        audio,
        claim() {
            speech.claimSpeech(owner, {
                stop() {
                    log.push(`stop ${name}`)
                    audio.pause()
                    speech.releaseSpeech(owner)
                },
                audio: () => audio,
            })
        },
    }
}

test("only one spoken reply plays: a new reply or a new question stops the current one", () => {
    const log = []
    const first = player(log, "first")
    const second = player(log, "second")

    first.claim()
    second.claim()
    assert.deepEqual(log, ["stop first"], "starting the second reply stops the first")
    assert.equal(first.audio.paused, true)

    speech.setSpeechRate(1.5)
    assert.equal(second.audio.playbackRate, 1.5, "speed applies to the reply that is speaking")
    assert.equal(speech.speechRate(), 1.5, "and to the next one")

    speech.toggleSpeechPause()
    assert.equal(second.audio.paused, true)
    speech.toggleSpeechPause()
    assert.equal(second.audio.paused, false)

    // ChatView.send and RecordButton call stopSpeech before a new question.
    speech.stopSpeech()
    assert.deepEqual(log, ["stop first", "stop second"])
    speech.stopSpeech()
    assert.equal(log.length, 2, "stopping when nothing is speaking does nothing")
})
