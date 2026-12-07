/* global require, Response, Request, AbortController */
/* global DOMException */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")
const responseCoordinator = load("src/app/lib/realtimeResponseCoordinator.ts")
const voiceDependencies = {
    "@/app/lib/voice-routes": load("src/app/lib/voice-routes.ts"),
    "./gatewayRealtimeTransport": {},
}
const next = { NextResponse: { json: (body, options) => Response.json(body, options) } }
const tracing = {
    context: { active() {}, with: (_context, fn) => fn() },
    trace: {
        getTracer: () => ({ startSpan: () => ({ setStatus() {}, setAttribute() {}, end() {}, recordException() {} }) }),
        setSpan() {},
    },
    SpanKind: {},
    SpanStatusCode: {},
}

function sessionFixture(env, fetch) {
    return load("src/app/api/session/route.ts", {
        env,
        dependencies: { "next/server": next, "@opentelemetry/api": tracing },
        globals: { fetch },
    })
}

const mintRequest = () => new Request("https://example.test/api/session", { method: "POST" })

test("session mint uses the current endpoint/schema and never caches ephemeral credentials", async () => {
    let sent
    const route = sessionFixture({ OPENAI_API_KEY: "test-only", OPENAI_REALTIME_MODEL: "configured-model" }, async (url, options) => {
        sent = { url, ...options }
        return Response.json({ value: "ephemeral-test", expires_at: 123, private_metadata: "do not forward" })
    })
    const response = await route.POST(mintRequest())
    assert.equal(sent.url, "https://api.openai.com/v1/realtime/client_secrets")
    assert.equal(sent.method, "POST")
    assert.deepEqual(JSON.parse(sent.body), {
        expires_after: { anchor: "created_at", seconds: 60 },
        session: { type: "realtime", model: "configured-model", audio: { input: { turn_detection: null }, output: { voice: "echo" } } },
    })
    assert.match(response.headers.get("cache-control"), /private.*no-store/)
    assert.deepEqual(await response.json(), { value: "ephemeral-test", expires_at: 123, model: "configured-model" })
})

test("session mint sanitizes upstream failures and rejects missing or malformed credentials", async () => {
    const missing = sessionFixture({}, () => { assert.fail("Unexpected OpenAI request") })
    assert.equal((await missing.POST(mintRequest())).status, 503)
    const env = { OPENAI_API_KEY: "test-only" }
    for (const [upstream, expected] of [
        [Response.json({ error: { message: "private upstream response" } }, { status: 429 }), 429],
        [Response.json({ error: { message: "private upstream response" } }, { status: 403 }), 502],
        [Response.json({ value: "", expires_at: 123 }), 502],
        [Response.json({ value: "private upstream response" }), 502],
        [new Response("private upstream response"), 502],
    ]) {
        const response = await sessionFixture(env, async () => upstream).POST(mintRequest())
        assert.equal(response.status, expected)
        assert.match(response.headers.get("cache-control"), /private.*no-store/)
        assert.deepEqual(await response.json(), { error: "OpenAI Realtime is temporarily unavailable." })
    }
})

function webRtcFixture({ fetch, getUserMedia } = {}) {
    const state = { stopped: 0, closed: 0, gateClosed: 0, listenerAttached: false, stages: [] }
    const stream = { getTracks: () => [{ stop() { state.stopped++ } }] }
    const outgoingTrack = { kind: "audio" }
    class Peer {
        addTrack(track) { state.outgoingTrack = track }
        createDataChannel() { return { addEventListener(type) { if (type === "message") state.listenerAttached = true } } }
        async createOffer() { return { sdp: "offer" } }
        async setLocalDescription() {}
        async setRemoteDescription() { assert.equal(state.listenerAttached, true) }
        close() { state.closed++ }
    }
    const api = load("src/app/lib/realtimeConnection.ts", {
        dependencies: {
            "./client-telemetry": { recordRealtimeFetch() {} },
            "./semconv": {},
            "./webrtcMicrophoneGate": {
                createWebRtcMicrophoneGate: async (source) => {
                    assert.equal(source, stream)
                    return { track: outgoingTrack, close() { state.gateClosed++ } }
                },
            },
        },
        globals: {
            window: {},
            navigator: { mediaDevices: { getUserMedia: getUserMedia || (async () => stream) } },
            RTCPeerConnection: Peer,
            fetch: fetch || (async (url, options) => {
                state.request = { url, ...options }
                return new Response("answer", { status: 201 })
            }),
        },
    })
    return { state, stream, outgoingTrack, connect: (signal = new AbortController().signal) => api.createRealtimeConnection("ephemeral-test", { current: null }, "test-model", signal, () => {}, () => {}, stage => state.stages.push(stage)) }
}

test("upstream WebRTC errors release microphone tracks and close the peer", async () => {
    const { connect, state } = webRtcFixture({ fetch: async () => Response.json({ error: { message: "Quota exceeded" } }, { status: 429 }) })
    await assert.rejects(connect(), /Quota exceeded/)
    assert.equal(state.stopped, 1)
    assert.equal(state.closed, 1)
    assert.equal(state.gateClosed, 1)
})

test("cancelling while microphone permission is pending releases the late-acquired stream", async () => {
    let release
    const { connect, stream, state } = webRtcFixture({ getUserMedia: () => new Promise(resolve => { release = resolve }) })
    const controller = new AbortController()
    const pending = connect(controller.signal)
    controller.abort()
    release(stream)
    await assert.rejects(pending)
    assert.equal(state.stopped, 1)
    assert.ok(state.closed >= 1)
})

function eventFixture(telemetryOverrides = {}, transcriptItems = [], handlerOverrides = {}) {
    const sent = []
    const updates = []
    const messages = []
    const statuses = []
    const telemetry = Object.fromEntries(["recordServerEvent", "recordTokenUsage", "recordToolCall", "recordResponseDoneDetails", "recordFullTranscript", "recordUserTranscript"].map(name => [name, () => {}]))
    Object.assign(telemetry, telemetryOverrides)
    const api = load("src/app/hooks/useHandleServerEvent.ts", {
        dependencies: {
            react: { useRef: current => ({ current }), useLayoutEffect: (effect) => effect() },
            "@/app/contexts/TranscriptContext": { useTranscript: () => ({
                transcriptItems, addTranscriptBreadcrumb() {}, addTranscriptMessage: (...args) => messages.push(args),
                updateTranscriptMessage: (...args) => updates.push(args), updateTranscriptItemStatus: (...args) => statuses.push(args),
            }) },
            "@/app/contexts/EventContext": { useEvent: () => ({ logServerEvent() {} }) },
            "@/app/lib/client-telemetry": telemetry,
        },
        globals: { window: {}, console: { log() {}, warn() {}, error() {} } },
    })
    const handler = api.useHandleServerEvent({
        selectedAgentName: "openai-direct",
        selectedAgentConfigSet: [
            { name: "openai-direct", downstreamAgents: [{ name: "elastic" }, { name: "elevenlabs" }, { name: "Medicare" }] },
            { name: "elastic" }, { name: "elevenlabs", instructions: "Use IRS sources." }, { name: "Medicare" }, { name: "VA" },
        ],
        sendClientEvent: event => sent.push(event),
        setSelectedAgentName() {},
        ...handlerOverrides,
    }).current
    return { handler, sent, updates, messages, statuses }
}

test("an older transfer cannot take the caller away during a newer spoken turn", () => {
    const { handler, sent } = eventFixture({}, [], {
        deferAgentTransfer() { assert.fail("The newer utterance superseded this transfer") },
    })
    handler({ type: "response.done", responseSupersededByVoice: true, response: { id: "old-response", status: "completed", output: [
        { type: "function_call", name: "transferAgents", call_id: "old-transfer", arguments: JSON.stringify({ destination_agent: "elevenlabs" }) },
    ] } })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].item.call_id, "old-transfer")
    assert.equal(JSON.parse(sent[0].item.output).did_transfer, false)
})

test("connection timeout leaves Connecting even while microphone permission remains pending", async () => {
    const states = []
    let timeout
    let connectionSignal
    const events = []
    const api = load("src/app/hooks/useRealtimeConnection.ts", {
        dependencies: {
            react: {
                useRef: current => ({ current }),
                useEffect() {},
                useState: initial => {
                    const state = { value: initial }
                    states.push(state)
                    return [initial, value => { state.value = value }]
                },
            },
            uuid: { v4: () => "test" },
            "@/app/lib/realtimeResponseCoordinator": responseCoordinator,
            ...voiceDependencies,
            "@/app/lib/realtimeConnection": {
                createRealtimeConnection: async (_key, _audio, _model, signal, _message, _stream, onStage) => {
                    connectionSignal = signal
                    onStage("requesting_microphone")
                    return new Promise(() => {})
                },
            },
            "@/app/contexts/TranscriptContext": { useTranscript: () => ({ addTranscriptBreadcrumb() {} }) },
            "@/app/contexts/EventContext": { useEvent: () => ({ logClientEvent: event => events.push(event), logServerEvent() {} }) },
            "./useHandleServerEvent": { useHandleServerEvent: () => ({ current() {} }) },
            "../lib/client-telemetry": { recordRealtimeTrace() {} },
            "@/app/lib/realtimeTrace": load("src/app/lib/realtimeTrace.ts"),
            "@/app/lib/client/realtimeTurns": load("src/app/lib/client/realtimeTurns.ts"),
        },
        globals: {
            window: {}, AbortController,
            document: { createElement: () => ({ pause() {} }) },
            fetch: async () => Response.json({ value: "test-ephemeral", model: "test-model" }),
            setTimeout: callback => { timeout = callback; return 1 },
            clearTimeout() {},
        },
    })
    const hook = api.useRealtimeConnection({ selectedAgentName: "openai-direct", selectedAgentConfigSet: [], setSelectedAgentName() {} })
    hook.onToggleConnection()
    // Allow the token response body to be read before the deliberately pending media request.
    for (let i = 0; i < 20 && !connectionSignal; i++) await Promise.resolve()
    assert.ok(connectionSignal)
    assert.equal(states[0].value, "CONNECTING")
    timeout()
    assert.equal(connectionSignal.aborted, true)
    assert.equal(states[0].value, "DISCONNECTED")
    assert.match(states[1].value, /Microphone permission or device initialization timed out/)
    assert.equal(states[2].value, true, "pending microphone permission must trigger the blocking recovery dialog")
    assert.deepEqual(events.filter(event => event.type === "connection.stage").map(event => event.stage), ["session_requested", "session_received", "requesting_microphone"])
    assert.equal(events.find(event => event.type === "connection.timeout").stage, "requesting_microphone")
    assert.ok(!JSON.stringify(events).includes("test-ephemeral"))
})

function automaticConnectionFixture({ fail = false, agents = [{ name: "openai-direct" }] } = {}) {
    const refs = [], states = [], effects = [], timers = new Map()
    let refIndex = 0, stateIndex = 0, nextTimer = 0, requests = 0
    const props = { selectedAgentName: "openai-direct", selectedAgentConfigSet: agents, setSelectedAgentName() {} }
    const api = load("src/app/hooks/useRealtimeConnection.ts", {
        dependencies: {
            react: {
                useRef: current => refs[refIndex++] ||= { current },
                useEffect: (effect, deps) => effects.push({ effect, deps }),
                useState: initial => {
                    const index = stateIndex++
                    if (!(index in states)) states[index] = initial
                    return [states[index], value => { states[index] = value }]
                },
            },
            uuid: { v4: () => "test" },
            "@/app/lib/realtimeResponseCoordinator": responseCoordinator,
            ...voiceDependencies,
            "@/app/lib/realtimeConnection": { createRealtimeConnection: () => new Promise(() => {}) },
            "@/app/contexts/TranscriptContext": { useTranscript: () => ({ addTranscriptBreadcrumb() {} }) },
            "@/app/contexts/EventContext": { useEvent: () => ({ logClientEvent() {}, logServerEvent() {} }) },
            "./useHandleServerEvent": { useHandleServerEvent: () => ({ current() {} }) },
            "../lib/client-telemetry": { recordRealtimeTrace() {} },
            "@/app/lib/realtimeTrace": load("src/app/lib/realtimeTrace.ts"),
            "@/app/lib/client/realtimeTurns": load("src/app/lib/client/realtimeTurns.ts"),
        },
        globals: {
            window: {}, AbortController, DOMException,
            document: { createElement: () => ({ pause() {} }) },
            fetch: async () => { requests++; return fail ? Response.json({ error: "Quota exhausted" }, { status: 429 }) : Response.json({ value: "test-key", model: "test-model" }) },
            setTimeout: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id },
            clearTimeout: id => timers.delete(id),
        },
    })
    return {
        props, timers, requests: () => requests,
        render() {
            refIndex = 0; stateIndex = 0; effects.length = 0
            const hook = api.useRealtimeConnection(props)
            const auto = effects.find(({ deps }) => deps?.length === 4 && typeof deps[0] === "boolean").effect
            return { hook, auto }
        },
        runScheduledStart() {
            for (const [id, task] of timers) if (task.delay === 0) { timers.delete(id); task.callback() }
        },
    }
}

test("failed automatic connection does not loop and explicit retry remains available", async () => {
    const fixture = automaticConnectionFixture({ fail: true })
    fixture.render().auto()
    fixture.runScheduledStart()
    for (let i = 0; i < 30; i++) await Promise.resolve()
    const current = fixture.render()
    assert.equal(current.hook.sessionStatus, "DISCONNECTED")
    assert.match(current.hook.connectionError, /Quota exhausted/)
    current.auto()
    fixture.runScheduledStart()
    assert.equal(fixture.requests(), 1)
    current.hook.onToggleConnection()
    assert.equal(fixture.requests(), 2)
})

function voiceTransferFixture({ gatewayConnectError } = {}) {
    const events = []
    const directMessages = []
    const gatewayMessages = []
    const breadcrumbs = []
    const switchEvents = []
    const refs = [], states = [], effects = []
    const props = {
        selectedAgentName: "openai-direct",
        selectedAgentConfigSet: [
            { name: "openai-direct", instructions: "Greet." },
            { name: "elevenlabs", instructions: "Use IRS sources." },
            { name: "Elastic", instructions: "Use Elastic sources." },
        ],
        setSelectedAgentName: (name) => { props.selectedAgentName = name },
        autoConnect: false,
    }
    let refIndex = 0, stateIndex = 0, serverHandler, receiveDirect, receiveGateway, notifyGatewayPlayback, notifyGatewayBufferedSpeech, notifyDirectBufferedSpeech
    const timers = new Map()
    let timerId = 0
    let clock = 0
    const audioElement = { pause() {}, paused: false, muted: false, volume: 1 }
    const directTrack = { stop: () => { events.push("stop direct microphone") } }
    const microphone = {
        holding: false,
        playback: [],
        hold() { this.holding = true },
        release(discard) { this.holding = false; events.push(discard ? "discard held voice" : "release held voice") },
        close() { events.push("close direct microphone gate") },
        watchPlayback(onDrained, onAudible) {
            const playback = {
                completed: false, stopped: false, audible: false, onDrained, onAudible,
                generationCompleted() { this.completed = true },
                hasRecentPlayback() { return !this.stopped && this.audible },
                stop() { this.stopped = true },
            }
            this.playback.push(playback)
            return playback
        },
    }
    const gatewayTrack = { stop: () => { events.push("stop gateway microphone") } }
    const directStream = { getTracks: () => [directTrack], getAudioTracks: () => [directTrack] }
    const gatewayStream = { getTracks: () => [gatewayTrack], getAudioTracks: () => [gatewayTrack] }
    const api = load("src/app/hooks/useRealtimeConnection.ts", {
        dependencies: {
            react: {
                useRef: (current) => refs[refIndex++] ||= { current },
                useEffect: (effect) => { effects.push(effect) },
                useState: (initial) => {
                    const index = stateIndex++
                    if (!(index in states)) states[index] = initial
                    return [states[index], (value) => { states[index] = value }]
                },
            },
            uuid: { v4: () => "test" },
            "@/app/lib/realtimeResponseCoordinator": responseCoordinator,
            ...voiceDependencies,
            "./gatewayRealtimeTransport": {
                GatewayRealtimeTransport: class {
                    constructor(options) {
                        assert.equal(options.config.turnDetection.type, "semantic-vad")
                        assert.equal(options.agent, "elevenlabs")
                        this.options = options
                        this.isAudioPlaying = false
                        receiveGateway = options.onEvent
                        notifyGatewayBufferedSpeech = options.onBufferedSpeech
                        notifyGatewayPlayback = (isPlaying) => {
                            this.isAudioPlaying = isPlaying
                            options.onPlaybackChange?.(isPlaying)
                        }
                    }
                    async connect(stream) {
                        assert.equal(stream, gatewayStream)
                        if (gatewayConnectError) throw gatewayConnectError
                        this.readyState = "open"
                        events.push("open gateway")
                        this.options.onOpen()
                    }
                    send(event) { gatewayMessages.push(event) }
                    startCapture() { events.push("start gateway capture") }
                    stopPlayback(keepInput) { events.push(keepInput ? "stop gateway playback, keep input" : "stop gateway playback") }
                    close() { events.push("close gateway") }
                },
            },
            "@/app/lib/realtimeConnection": { createRealtimeConnection: async (_token, _audio, _model, _signal, onMessage, _remote, _stage, onBufferedSpeech) => {
                receiveDirect = (event) => onMessage({ data: JSON.stringify(event) })
                notifyDirectBufferedSpeech = onBufferedSpeech
                return {
                    pc: { addEventListener() {}, getSenders: () => [{ track: directTrack }], close() { events.push("close direct") } },
                    dc: {
                        readyState: "open",
                        addEventListener() {},
                        removeEventListener() {},
                        send(data) { directMessages.push(JSON.parse(data)) },
                        close() {},
                    },
                    localStream: directStream,
                    microphone,
                }
            } },
            "@/app/contexts/TranscriptContext": {
                useTranscript: () => ({ addTranscriptBreadcrumb: (...args) => breadcrumbs.push(args), addTranscriptMessage() {} }),
            },
            "@/app/contexts/EventContext": { useEvent: () => ({ logClientEvent() {}, logServerEvent() {} }) },
            "./useHandleServerEvent": { useHandleServerEvent(params) { serverHandler = params; return { current() {} } } },
            "../lib/client-telemetry": {
                recordServerEvent() {},
                recordRealtimeTrace(type, data) {
                    if (type === "voice_model_switch") switchEvents.push({ ...data })
                },
            },
            "@/app/lib/realtimeTrace": load("src/app/lib/realtimeTrace.ts"),
            "@/app/lib/client/realtimeTurns": load("src/app/lib/client/realtimeTurns.ts"),
        },
        globals: {
            window: {}, AbortController, DOMException,
            document: { createElement: () => audioElement },
            fetch: async () => Response.json({ value: "test", model: "direct-test" }),
            performance: { now: () => clock },
            navigator: { mediaDevices: {
                async getUserMedia() {
                    if (receiveDirect) {
                        assert.ok(events.includes("close direct"))
                        assert.ok(events.includes("stop direct microphone"))
                    }
                    events.push("open gateway microphone")
                    return gatewayStream
                },
            } },
            setTimeout: (run, delay) => { timers.set(++timerId, { run, delay }); return timerId },
            clearTimeout: (id) => { timers.delete(id) },
        },
    })
    const render = () => {
        refIndex = 0
        stateIndex = 0
        effects.length = 0
        const hook = api.useRealtimeConnection(props)
        return { hook, configure: effects.at(-1) }
    }
    async function untilConnected() {
        for (let i = 0; i < 30 && render().hook.sessionStatus !== "CONNECTED"; i++) await Promise.resolve()
        assert.equal(render().hook.sessionStatus, "CONNECTED")
        render().configure()
    }

    async function connect(agent = "openai-direct") {
        props.selectedAgentName = agent
        render().hook.onToggleConnection()
        await untilConnected()
    }

    return {
        props, events, directMessages, gatewayMessages, breadcrumbs, render, untilConnected, connect, microphone, switchEvents, audioElement,
        advance: (ms) => { clock += ms },
        switchAgent: (...args) => serverHandler.switchVoiceAgent(...args),
        defer: (...args) => serverHandler.deferAgentTransfer(...args),
        direct: (message) => receiveDirect(message),
        gateway: (message) => receiveGateway(message),
        gatewayBufferedSpeech: () => notifyGatewayBufferedSpeech(),
        directBufferedSpeech: () => notifyDirectBufferedSpeech(),
        gatewayPlayback: (value) => notifyGatewayPlayback(value),
        expire() {
            const [id, timer] = [...timers.entries()].sort((a, b) => b[1].delay - a[1].delay)[0]
            timers.delete(id)
            timer.run()
        },
        runTimer(delay) {
            const entry = [...timers.entries()].find(([, timer]) => timer.delay === delay)
            assert.ok(entry, `timer with ${delay}ms delay`)
            timers.delete(entry[0])
            entry[1].run()
        },
    }
}

test("caller speech during a WebRTC reply stops playback and keeps the caller's words", async () => {
    const fixture = voiceTransferFixture()
    await fixture.connect()
    const { direct, directMessages, microphone, events } = fixture
    direct({ type: "response.created", response: { id: "outgoing" } })
    direct({ type: "output_audio_buffer.started", response_id: "outgoing" })
    assert.equal(microphone.holding, true)
    fixture.directBufferedSpeech()
    assert.ok(directMessages.some(({ type }) => type === "output_audio_buffer.clear"))
    assert.deepEqual(directMessages.filter(({ type }) => type === "response.cancel").map(({ response_id }) => response_id), ["outgoing"])
    assert.equal(microphone.holding, false)
    assert.equal(events.at(-1), "release held voice", "held speech must be replayed, not discarded")
    direct({ type: "response.done", response: { id: "outgoing", status: "cancelled", output: [] } })
    direct({ type: "input_audio_buffer.speech_started", item_id: "caller" })
    direct({ type: "input_audio_buffer.committed", item_id: "caller" })
    assert.equal(directMessages.filter(({ type }) => type === "response.create").length, 2)
})

test("cross-provider handoff releases the old call before opening one microphone and carries the question once", async () => {
    const { events, directMessages, gatewayMessages, breadcrumbs, render, untilConnected, connect, switchAgent } = voiceTransferFixture()
    await connect()

    const context = { user_question: "How do I request a tax transcript?", conversation_context: "Caller needs the official process." }
    assert.equal(switchAgent("elevenlabs", context), true)
    assert.equal(render().hook.canSend, false)
    render().configure()
    await untilConnected()
    assert.equal(render().hook.supportsPushToTalk, false)
    assert.equal(gatewayMessages.filter((event) => event.type === "response.create").length, 1)
    assert.equal(gatewayMessages[0].item.content[0].text, `Zeit Docs handoff: ${JSON.stringify(context)}`)
    assert.equal(breadcrumbs.at(-1)[0], "Agent: elevenlabs")
    assert.ok(events.indexOf("close direct") < events.indexOf("open gateway"))
    assert.ok(directMessages.every((event) => JSON.stringify(event).includes(context.user_question) === false))
    render().hook.onToggleConnection()
    assert.ok(events.includes("close gateway"))
    assert.ok(events.includes("stop gateway microphone"))
})

test("an OpenAI transfer waits for the matching output buffer to drain", async () => {
    const fixture = voiceTransferFixture()
    await fixture.connect()
    const direct = fixture.direct
    direct({ type: "output_audio_buffer.started", response_id: "announcement" })
    fixture.defer({ responseId: "announcement", hasAudio: true }, () => {
        fixture.switchAgent("elevenlabs", { user_question: "Question", conversation_context: "Context" })
    }, () => assert.fail("The acknowledgement should finish"))

    direct({ type: "output_audio_buffer.stopped", response_id: "older" })
    await Promise.resolve()
    assert.equal(fixture.props.selectedAgentName, "openai-direct")
    assert.equal(fixture.render().hook.isVoiceSwitchPending, true)
    assert.ok(!fixture.events.includes("close direct"))

    direct({ type: "output_audio_buffer.stopped", response_id: "announcement" })
    await Promise.resolve()
    assert.equal(fixture.props.selectedAgentName, "elevenlabs")
    fixture.render().configure()
    await fixture.untilConnected()
    assert.ok(fixture.events.indexOf("close direct") < fixture.events.indexOf("open gateway"))
})

test("OpenAI hands-free speech is accepted while the previous reply plays", async (t) => {
    for (const latePlaybackStart of [false, true]) {
        await t.test(latePlaybackStart ? "playback starts after response.done" : "playback is already active", async () => {
            const fixture = voiceTransferFixture()
            await fixture.connect()
            const { direct, directMessages } = fixture
            direct({ type: "response.created", response: { id: "outgoing" } })
            if (!latePlaybackStart) direct({ type: "output_audio_buffer.started", response_id: "outgoing" })
            direct({ type: "input_audio_buffer.speech_started", item_id: "caller" })
            direct({ type: "input_audio_buffer.committed", item_id: "caller" })
            direct({ type: "response.done", response: { id: "outgoing", status: "completed", output: [
                { type: "message", role: "assistant", content: [{ type: "output_audio" }] },
            ] } })
            if (latePlaybackStart) direct({ type: "output_audio_buffer.started", response_id: "outgoing" })
            direct({ type: "output_audio_buffer.stopped", response_id: "unrelated" })
            assert.equal(directMessages.filter(({ type }) => type === "response.create").length, 1)
            assert.ok(!directMessages.some(({ type }) => type === "response.cancel" || type === "output_audio_buffer.clear"))

            direct({ type: "output_audio_buffer.stopped", response_id: "outgoing" })
            assert.equal(directMessages.filter(({ type }) => type === "response.create").length, 2)
            assert.equal(fixture.render().hook.sessionStatus, "CONNECTED")
        })
    }
})

test("a Gateway interruption cancels the transfer even when the SDK stops playing first", async () => {
    const fixture = voiceTransferFixture()
    await fixture.connect("elevenlabs")
    fixture.gatewayPlayback(true)
    let cancelled = 0
    fixture.defer({ responseId: "announcement", hasAudio: true }, () => assert.fail("Do not switch during the interruption"), () => { cancelled++ })

    fixture.gatewayPlayback(false)
    fixture.gateway({ type: "input_audio_buffer.speech_started" })
    await Promise.resolve()
    assert.equal(cancelled, 1)
    assert.equal(fixture.props.selectedAgentName, "elevenlabs")
    assert.equal(fixture.render().hook.sessionStatus, "CONNECTED")
    assert.ok(!fixture.events.includes("close gateway"))
})

