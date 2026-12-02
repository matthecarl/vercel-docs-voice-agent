/* global require, Blob, atob, btoa, setTimeout, clearTimeout, AbortController */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const RETRIEVAL = {
    type: "retrieval",
    index: "vercel-docs",
    query: "fallbacks",
    latencyMs: 10,
    documents: [{ rank: 1, title: "Provider options", url: "https://vercel.com/docs/ai-gateway/provider-options", passages: ["Use the order option."] }],
}

// Fake realtime adapter: client events pass through as JSON, server events are already in SDK shape.
function fakeGateway() {
    return {
        experimental_realtime: () => ({
            capabilities: { startup: "session-update" },
            getWebSocketConfig: ({ token, url }) => ({ url: `${url}?t=${token}`, protocols: [] }),
            serializeClientEvent: async (event) => JSON.stringify(event),
            parseServerEvent: (raw) => raw,
        }),
    }
}

function fakeSocketClass(sent, serverScript) {
    return class FakeWebSocket {
        static OPEN = 1
        constructor(url) {
            this.url = url
            this.readyState = 0
            this.listeners = {}
            setTimeout(() => {
                this.readyState = 1
                this.emit("open", {})
            }, 0)
        }
        addEventListener(type, listener) {
            ;(this.listeners[type] ??= []).push(listener)
        }
        emit(type, event) {
            for (const listener of this.listeners[type] ?? []) listener(event)
        }
        send(data) {
            const event = JSON.parse(data)
            sent.push(event)
            for (const reply of serverScript(event)) setTimeout(() => this.emit("message", { data: JSON.stringify(reply) }), 0)
        }
        close() {
            this.readyState = 3
        }
    }
}

const PCM_DELTA = btoa(String.fromCharCode(...new Uint8Array(4800))) // 100 ms of silence

function serverScript(event) {
    if (event.type === "session-update") return [{ type: "session-updated" }]
    if (event.type === "input-audio-commit") return [{ type: "input-transcription-completed", transcript: "How do fallbacks work?" }]
    if (event.type === "response-create")
        return [
            { type: "audio-delta", delta: PCM_DELTA },
            { type: "audio-transcript-delta", delta: "Use the order option." },
            { type: "response-done", usage: { inputTokens: 120, outputTokens: 30 } },
        ]
    return []
}

function loadModule(sent, script = serverScript) {
    let urls = 0
    return load("src/app/lib/client/voiceCompare.ts", {
        dependencies: { ai: { gateway: fakeGateway() } },
        globals: {
            WebSocket: fakeSocketClass(sent, script),
            Blob,
            atob,
            btoa,
            setTimeout,
            clearTimeout,
            URL: { createObjectURL: () => `blob:voice-${++urls}` },
            fetch: async (url, init) => {
                assert.equal(init.method, "POST")
                assert.match(String(url), /^\/api\/session\/gateway\?agent=(openai|gemini)$/)
                return { ok: true, status: 200, json: async () => ({ token: "vcst_test", url: "wss://gateway.test/realtime" }) }
            },
        },
    })
}

test("buildVoicePrompt grounds the voice model in the shared excerpts", () => {
    const { buildVoicePrompt } = loadModule([])
    const prompt = buildVoicePrompt(RETRIEVAL, "Gemini Live by Google")
    assert.match(prompt, /You are Gemini Live by Google/)
    assert.match(prompt, /\[1\] Provider options — https:\/\/vercel\.com\/docs\/ai-gateway\/provider-options\nUse the order option\./)
    assert.match(prompt, /retrieved from the vercel-docs index/)
    assert.match(buildVoicePrompt({ ...RETRIEVAL, documents: [] }, "x"), /No documentation excerpts were found/)
})

test("runVoiceModel sends a typed question as text and collects the spoken answer", async () => {
    const sent = []
    const { runVoiceModel } = loadModule(sent)
    const updates = []
    const state = await runVoiceModel({
        profile: "openai",
        model: "openai/gpt-realtime-2.1",
        label: "GPT Realtime",
        voice: "marin",
        instructions: "grounded prompt",
        question: { text: "How do fallbacks work?" },
        signal: new AbortController().signal,
        onUpdate: (next) => updates.push(next.status),
    })
    assert.equal(state.status, "done", state.error)
    assert.deepEqual(
        sent.map((event) => event.type),
        ["session-update", "conversation-item-create", "response-create"],
    )
    assert.equal(sent[0].config.instructions, "grounded prompt")
    assert.equal(sent[0].config.voice, "marin")
    assert.deepEqual(sent[0].config.turnDetection, { type: "disabled" })
    assert.equal(sent[0].config.inputAudioFormat, undefined, "explicit formats made Grok ignore audio")
    assert.equal(sent[1].item.text, "How do fallbacks work?")
    assert.equal(state.transcript, "Use the order option.")
    assert.equal(state.audioUrl, "blob:voice-1")
    assert.equal(state.metrics.audioSeconds, 0.1)
    assert.equal(state.metrics.inputTokens, 120)
    assert.equal(state.metrics.outputTokens, 30)
    assert.ok(state.metrics.firstAudioMs !== null && state.metrics.totalMs !== null)
    assert.ok(updates.includes("waiting") && updates.includes("speaking"))
})

test("runVoiceModel streams a recorded question as audio chunks and reports what the model heard", async () => {
    const sent = []
    const { runVoiceModel } = loadModule(sent)
    const state = await runVoiceModel({
        profile: "openai",
        model: "openai/gpt-realtime-2.1",
        label: "GPT Realtime",
        instructions: "grounded prompt",
        question: { audio: new Int16Array(5000) },
        signal: new AbortController().signal,
        onUpdate: () => {},
    })
    assert.equal(state.status, "done", state.error)
    assert.deepEqual(
        sent.map((event) => event.type),
        ["session-update", "input-audio-append", "input-audio-append", "input-audio-append", "input-audio-commit", "response-create"],
    )
    assert.equal(state.heard, "How do fallbacks work?")
})

test("Gemini keeps server VAD: recorded audio is padded with silence and never committed", async () => {
    const sent = []
    const { runVoiceModel, usesServerTurns } = loadModule(sent, (event) =>
        event.type === "session-update"
            ? [{ type: "session-created" }]
            : event.type === "input-audio-append" && sent.filter((e) => e.type === "input-audio-append").length === 1
              ? [
                    { type: "input-transcription-completed", transcript: "How do fallbacks work?" },
                    { type: "audio-delta", delta: PCM_DELTA },
                    { type: "audio-transcript-done", transcript: "Use the order option." },
                    { type: "response-done" },
                ]
              : [],
    )
    assert.equal(usesServerTurns("google/gemini-3.8-live"), true)
    assert.equal(usesServerTurns("spacexai/grok-voice-3.0"), false)
    const state = await runVoiceModel({
        profile: "gemini",
        model: "google/gemini-3.8-live",
        label: "Gemini Live",
        instructions: "p",
        question: { audio: new Int16Array(2400) },
        signal: new AbortController().signal,
        onUpdate: () => {},
    })
    assert.equal(state.status, "done", state.error)
    assert.deepEqual(sent[0].config.turnDetection, { type: "server-vad" })
    const types = sent.map((event) => event.type)
    assert.equal(types.filter((type) => type === "input-audio-append").length, 1 + 36000 / 2400, "1 s of speech chunks plus 1.5 s of silence")
    assert.ok(!types.includes("input-audio-commit") && !types.includes("response-create"))
    assert.equal(state.heard, "How do fallbacks work?")
    assert.equal(state.transcript, "Use the order option.")
})

test("joinTranscript keeps spoken segments apart without splitting words", () => {
    const { joinTranscript } = loadModule([])
    assert.equal(joinTranscript("Let's walk through it.", "Use the order option."), "Let's walk through it. Use the order option.")
    assert.equal(joinTranscript("Use the ord", "er option."), "Use the order option.")
    assert.equal(joinTranscript("Version 2.", "5 works"), "Version 2.5 works")
    assert.equal(joinTranscript("", "Hello"), "Hello")
})

test("runVoiceModel reports model errors in state instead of throwing", async () => {
    const sent = []
    const { runVoiceModel } = loadModule(sent, (event) =>
        event.type === "session-update" ? [{ type: "session-updated" }] : event.type === "response-create" ? [{ type: "error", error: { message: "turn detection unsupported" } }] : [],
    )
    const state = await runVoiceModel({
        profile: "gemini",
        model: "google/gemini-3.8-live",
        label: "Gemini Live",
        instructions: "p",
        question: { text: "q" },
        signal: new AbortController().signal,
        onUpdate: () => {},
    })
    assert.equal(state.status, "error")
    assert.match(state.error, /turn detection unsupported/)
})
