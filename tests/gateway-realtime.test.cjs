/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const { Buffer } = require("node:buffer")
const { setImmediate: waitForReplay } = require("node:timers/promises")
const load = require("./helpers/load-typescript.cjs")

function gatewayFixture() {
    const sent = []
    const events = []
    const sessions = []
    let media
    let opens = 0
    let closes = 0
    let errors = 0
    let stops = 0
    let pendingAudioSends = 0
    let peakPendingAudioSends = 0
    let bufferedTurns = 0
    const deadlines = new Set()
    const playbackChanges = []
    class SdkSession {
        constructor(options) {
            sessions.push(this)
            this.options = options
            this.state = { isPlaying: false }
        }
        async connect(options) {
            this.connectOptions = options
        }
        startAudioCapture(stream) { media = stream }
        sendEvent(event) {
            const serialized = this.options.model.serializeClientEvent(event)
            if (serialized != null) sent.push(serialized)
            if (serialized?.type !== "input-audio-append") return Promise.resolve()
            pendingAudioSends++
            peakPendingAudioSends = Math.max(peakPendingAudioSends, pendingAudioSends)
            return Promise.resolve().then(() => { pendingAudioSends-- })
        }
        stopPlayback() { stops++ }
        async resumePlayback() {}
        dispose() { this.disposed = true }
    }
    const { GatewayRealtimeTransport } = load("src/app/hooks/gatewayRealtimeTransport.ts", {
        globals: {
            setTimeout(callback, delay) {
                if (delay === 16) return Promise.resolve().then(callback)
                deadlines.add(callback)
                return callback
            },
            clearTimeout: (callback) => deadlines.delete(callback),
        },
        dependencies: {
            ai: {
                Experimental_AbstractRealtimeSession: SdkSession,
                experimental_decodeRealtimeAudio(encoded) {
                    const pcm = Buffer.from(encoded, "base64")
                    const samples = new Float32Array(Math.floor(pcm.length / 2))
                    for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768
                    return samples
                },
                gateway: {
                    experimental_realtime: (modelId) => ({
                        modelId,
                        specificationVersion: "v4",
                        provider: "gateway",
                        parseServerEvent: (event) => event,
                        serializeClientEvent: (event) => event,
                        buildSessionConfig: (config) => config,
                    }),
                },
            },
        },
    })
    const transport = new GatewayRealtimeTransport({
        agent: "gemini",
        model: "google/gemini-3.8-live",
        config: { instructions: "Answer from the Vercel docs." },
        playbackEnabled: true,
        onEvent: (event) => events.push(event),
        onPlaybackChange: (isPlaying) => playbackChanges.push(isPlaying),
        onBufferedSpeech: () => { bufferedTurns++ },
        onOpen: () => { opens++ },
        onClose: () => { closes++ },
        onError: () => { errors++ },
    })
    const [session] = sessions
    return {
        transport, session, sent, events, playbackChanges, media: () => media, opens: () => opens, closes: () => closes, stops: () => stops, errors: () => errors,
        status: (status) => session.setState("status", status),
        receive: (event) => session.options.onEvent(event),
        capture: (audio) => session.sendEvent({ type: "input-audio-append", audio }),
        peakPendingAudioSends: () => peakPendingAudioSends,
        bufferedTurns: () => bufferedTurns,
        expireResponseStart: () => { for (const expire of deadlines) expire() },
        playback: (isPlaying) => {
            session.state.isPlaying = isPlaying
            session.setState("isPlaying", isPlaying)
        },
    }
}

test("Gateway mute and interruption drop audio without dropping transcript events", async () => {
    const { transport, session, status, receive, stops } = gatewayFixture()
    status("connected")
    const parse = session.options.model.parseServerEvent
    const audio = { type: "audio-delta", responseId: "previous", delta: "test" }
    const transcript = { type: "audio-transcript-delta", responseId: "previous", delta: "test" }
    assert.equal(parse(audio).length, 1)
    receive({ type: "response-created", responseId: "previous" })
    receive({ type: "speech-started" })
    assert.equal(stops(), 1)
    assert.equal(parse(audio).length, 0)
    assert.equal(parse(transcript).length, 1)
    await transport.setPlaybackEnabled(false)
    assert.equal(parse({ ...audio, responseId: "new" }).length, 0)
    await transport.setPlaybackEnabled(true)
    assert.equal(parse({ ...audio, responseId: "new" }).length, 1)
})

const audioFrames = (events) => events.filter(({ type }) => type === "input-audio-append").map(({ audio }) => audio)

test("Gateway forwards correlated errors and reconnects when a response rejection cannot be identified", () => {
    const { transport, events, status, receive, errors, expireResponseStart } = gatewayFixture()
    status("connected")
    transport.send({ type: "response.create", event_id: "create-one" })
    receive({ type: "error", clientEventId: "audio-append", code: "invalid_request_error" })
    assert.equal(events.at(-1).error.event_id, "audio-append")
    assert.equal(errors(), 0)
    receive({ type: "error", clientEventId: "create-one", code: "invalid_request_error" })
    assert.equal(events.at(-1).error.event_id, "create-one")
    expireResponseStart()
    assert.equal(errors(), 0)

    transport.send({ type: "response.create", event_id: "create-two" })
    receive({ type: "error", code: "invalid_request_error", message: "unsafe provider detail" })
    assert.equal(events.at(-1).error.message, "The voice provider returned an error (invalid_request_error).")
    assert.ok(!events.at(-1).error.message.includes("unsafe provider detail"))
    assert.equal(errors(), 1)
    expireResponseStart()
    assert.equal(errors(), 1)
})

test("Gateway submission times out only when the provider never starts a response", () => {
    const { transport, status, receive, errors, expireResponseStart } = gatewayFixture()
    status("connected")
    transport.send({ type: "response.create", event_id: "create-one" })
    receive({ type: "output-item-added", responseId: "active" })
    receive({ type: "error", code: "conversation_already_has_active_response" })
    expireResponseStart()
    assert.equal(errors(), 0)

    receive({ type: "response-done", responseId: "active", status: "completed" })
    transport.send({ type: "response.create", event_id: "create-two" })
    expireResponseStart()
    assert.equal(errors(), 1)
})

test("Gateway retains hands-free audio from response request through playback and replays it in order", async () => {
    const { transport, sent, events, status, receive, capture, playback } = gatewayFixture()
    status("connected")
    capture("before-reply")
    transport.send({ type: "response.create" })
    capture("request-to-start")
    receive({ type: "response-created", responseId: "answer" })
    capture("generating")
    playback(true)
    receive({ type: "response-done", responseId: "answer", status: "completed" })
    capture("audible-tail")
    assert.deepEqual(sent.map(({ type }) => type), ["input-audio-append", "response-create"])

    playback(false)
    // A provider may detect speech before the rest of the captured turn is sent.
    receive({ type: "speech-started" })
    capture("live-input-during-replay")
    await waitForReplay()
    assert.deepEqual(audioFrames(sent), ["before-reply", "request-to-start", "generating", "audible-tail", "live-input-during-replay"])

    receive({ type: "input-transcription-completed", itemId: "overlap", transcript: "Switch me to the Gemini voice." })
    assert.equal(events.at(-1).type, "conversation.item.input_audio_transcription.completed")
    assert.equal(events.at(-1).transcript, "Switch me to the Gemini voice.")
})

test("closing the Gateway transport releases the microphone it was given", async () => {
    const { transport, session } = gatewayFixture()
    let stopped = 0
    await transport.connect({ getTracks: () => [{ stop() { stopped++ } }] })
    transport.close()
    assert.equal(session.disposed, true)
    assert.equal(stopped, 1)
})
