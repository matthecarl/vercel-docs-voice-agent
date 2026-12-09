/* global require */
// The direct WebRTC route on the real AI SDK realtime session (ai 7.0.182), not a stub.
const test = require("node:test")
const assert = require("node:assert/strict")
const ai = require("ai")
const load = require("./helpers/load-typescript.cjs")

const realtimeSession = load("src/app/lib/realtimeSession.ts", { dependencies: { ai } })
const { DirectRealtimeTransport } = load("src/app/lib/directRealtimeTransport.ts", { dependencies: { "./realtimeSession": realtimeSession } })
const ticks = async (count = 20) => { for (let i = 0; i < count; i++) await Promise.resolve() }

function directFixture({ open } = {}) {
    const sent = [], appEvents = [], listeners = {}, calls = { open: 0, close: 0, error: 0 }, released = []
    const dc = { readyState: "connecting", addEventListener(type, fn) { listeners[type] = fn }, send(data) { sent.push(data) }, close() { released.push("dc") } }
    const pcListeners = {}
    const pc = { connectionState: "new", addEventListener(type, fn) { pcListeners[type] = fn }, getSenders: () => [{ track: { stop() { released.push("track") } } }], close() { released.push("pc") } }
    let receive
    const direct = new DirectRealtimeTransport({
        model: "gpt-realtime-test",
        open: open ?? (async (_signal, onMessage) => {
            receive = (event) => onMessage({ data: JSON.stringify(event) })
            return { pc, dc, localStream: {}, microphone: { close() { released.push("microphone") } } }
        }),
        onMessage: (event) => appEvents.push(JSON.parse(event.data)),
        onOpen: () => calls.open++,
        onClose: () => calls.close++,
        onError: () => calls.error++,
    })
    const openChannel = async () => {
        dc.readyState = "open"
        listeners.open()
        await ticks()
    }
    return { direct, dc, pc, pcListeners, listeners, sent, appEvents, calls, released, openChannel, receive: (event) => receive(event) }
}

const searchCall = { type: "function_call", id: "item-1", call_id: "call-1", name: "searchVercelDocs", arguments: JSON.stringify({ query: "fallbacks" }) }

test("the direct route is ready when its data channel opens, as before the SDK session", async () => {
    const fixture = directFixture()
    await fixture.direct.connect()
    await ticks()
    assert.equal(fixture.calls.open, 0)
    assert.equal(fixture.direct.readyState, "connecting")
    await fixture.openChannel()
    assert.equal(fixture.calls.open, 1)
    assert.equal(fixture.direct.readyState, "open")
})

test("the SDK writes direct tool outputs byte-for-byte and native events still reach the app", async () => {
    const fixture = directFixture()
    await fixture.direct.connect()
    await fixture.openChannel()
    const events = [
        { type: "response.output_item.done", response_id: "response-1", item: searchCall },
        { type: "response.done", response: { id: "response-1", status: "completed", output: [searchCall] } },
    ]
    for (const event of events) fixture.receive(event)
    await ticks()
    assert.deepEqual(fixture.appEvents, events, "the app's handler sees every native event unchanged")

    const output = JSON.stringify({ result: { index: "vercel-docs", results: [{ rank: 1, title: "Fallbacks" }] } })
    fixture.direct.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: "call-1", output } })
    await ticks()
    assert.deepEqual(fixture.sent, [JSON.stringify({ type: "conversation.item.create", item: { type: "function_call_output", call_id: "call-1", output } })])

    // The SDK requests its own continuation once every output is written; the coordinator owns it instead.
    fixture.direct.send({ type: "response.create", event_id: "coordinated" })
    assert.deepEqual(fixture.sent.slice(1).map((data) => JSON.parse(data)), [{ type: "response.create", event_id: "coordinated" }])
})

test("direct startup failures are thrown from connect, not reported as a dropped call", async () => {
    const fixture = directFixture({ open: async () => { throw new Error("Quota exceeded") } })
    await assert.rejects(fixture.direct.connect(), /Quota exceeded/)
    assert.deepEqual(fixture.calls, { open: 0, close: 0, error: 0 })
})

test("a direct call that ends reports close; a failed peer reports error; closing releases the call once", async () => {
    const closed = directFixture()
    await closed.direct.connect()
    await closed.openChannel()
    closed.dc.readyState = "closed"
    closed.listeners.close()
    await ticks()
    assert.deepEqual(closed.calls, { open: 1, close: 1, error: 0 })

    const failed = directFixture()
    await failed.direct.connect()
    await failed.openChannel()
    failed.pc.connectionState = "failed"
    failed.pcListeners.connectionstatechange()
    await ticks()
    assert.deepEqual(failed.calls, { open: 1, close: 0, error: 1 })

    const hungUp = directFixture()
    await hungUp.direct.connect()
    await hungUp.openChannel()
    hungUp.direct.close()
    hungUp.direct.close()
    await ticks()
    assert.deepEqual(hungUp.released, ["microphone", "track", "pc", "dc"])
    assert.deepEqual(hungUp.calls, { open: 1, close: 0, error: 0 }, "a hang-up is not reported as a dropped call")
    assert.throws(() => hungUp.direct.send({ type: "response.create" }), /not open/)
})

// Why the app still runs the tools: the SDK calls onToolCall as soon as a call's arguments
// arrive, before it knows whether the response completes or holds a transfer.
test("SDK tool execution starts before the response completes, even when it is then cancelled", async () => {
    const toolCalls = []
    let callbacks
    class Session extends ai.Experimental_AbstractRealtimeSession {
        setState() {}
    }
    const session = new Session({
        model: {
            specificationVersion: "v4", provider: "test", modelId: "test",
            capabilities: { conversation: "turn-based", transports: ["webrtc"], connections: ["provider"] },
            createTransport(options) {
                callbacks = options
                return { async connect() {}, async sendEvent() {}, async startCapture() {}, async stopCapture() {}, stopPlayback() {}, async resumePlayback() {}, async finish() {}, async close() {}, dispose() {} }
            },
            parseServerEvent: (raw) => raw, serializeClientEvent: (event) => event, buildSessionConfig: (config) => config,
        },
        api: { provider: "/unused" },
        onToolCall: ({ toolCall }) => { toolCalls.push(toolCall.toolName); return new Promise(() => {}) },
    })
    await session.connect()
    await callbacks.onEvent({ type: "session-created", raw: null })
    await callbacks.onEvent({ type: "function-call-arguments-done", responseId: "r", itemId: "i", callId: "c", name: "searchVercelDocs", arguments: "{}", raw: null })
    assert.deepEqual(toolCalls, ["searchVercelDocs"], "the call runs on its arguments, before response-done")
    await callbacks.onEvent({ type: "response-done", responseId: "r", status: "cancelled", raw: null })
    assert.deepEqual(toolCalls, ["searchVercelDocs"])
    session.dispose()
})
