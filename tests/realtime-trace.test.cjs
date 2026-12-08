/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")
const { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = require("@opentelemetry/sdk-trace-base")

const { RealtimeTraceRecorder } = load("src/app/lib/realtimeTrace.ts")
const voiceRoutes = load("src/app/lib/voice-routes.ts")
const server = load("src/app/lib/server/realtime-trace.ts", {
    dependencies: {
        "node:crypto": require("node:crypto"),
        "@opentelemetry/api": require("@opentelemetry/api"),
        "@/app/lib/voice-routes": voiceRoutes,
    },
})

const SESSION = "0f8c6c1e-5b7a-4b8e-9d2f-1a2b3c4d5e6f"
const T0 = Date.now() - 60_000
// Modules run in a vm context; compare plain JSON copies across realms.
const plain = (value) => JSON.parse(JSON.stringify(value))

function recorder(metric, onVoiceTurnResult) {
    let now = T0
    const turns = []
    const sessions = []
    const trace = new RealtimeTraceRecorder({
        traceSessionId: SESSION,
        agent: "gemini",
        now: () => now,
        metric,
        onVoiceTurnResult,
        send: { turn: (turn) => turns.push(turn), session: (session, final) => sessions.push({ session, final }) },
    })
    return { trace, turns, sessions, at: (ms) => { now = T0 + ms } }
}

test("a tool-calling turn reports request, first chunk, model end, and tool output times", () => {
    const { trace, turns, at } = recorder()
    trace.observeServer({ type: "session.created", session: { id: "sess_provider" } })
    at(100); trace.observeClient({ type: "response.create" })
    at(250); trace.observeServer({ type: "response.created", response: { id: "resp_1" } })
    // Gateway transcript deltas carry no response id; they belong to the active response.
    at(400); trace.observeServer({ type: "response.output_audio_transcript.delta", item_id: "item", delta: "Let me" })
    at(450); trace.observeServer({ type: "response.output_audio_transcript.delta", item_id: "item", delta: " check" })
    at(900); trace.observeServer({
        type: "response.done",
        response: {
            id: "resp_1", status: "completed",
            usage: { input_tokens: 40, output_tokens: 12, input_token_details: { audio_tokens: 30, text_tokens: 10, cached_tokens: 0 } },
            output: [{ type: "message" }, { type: "function_call", call_id: "call_1", name: "searchVercelDocs", arguments: "{}" }],
        },
    })
    assert.equal(turns.length, 0, "a tool-calling turn waits for its tool output")
    at(1500); trace.observeClient({ type: "conversation.item.create", item: { type: "function_call_output", call_id: "call_1", output: "{\"result\":[]}" } })
    assert.equal(turns.length, 1)
    const [turn] = turns
    assert.equal(turn.step, 1)
    assert.equal(turn.conversationId, "sess_provider")
    assert.equal(turn.startedAt, T0 + 100)
    assert.equal(turn.firstChunkAt, T0 + 400)
    assert.equal(turn.chatEndedAt, T0 + 900)
    assert.equal(turn.endedAt, T0 + 1500)
    assert.equal(turn.finishReason, "tool-calls")
    assert.deepEqual(plain(turn.usage), { inputTokens: 40, outputTokens: 12, inputTextTokens: 10, inputAudioTokens: 30, cachedInputTokens: 0 })
    assert.deepEqual(plain(turn.tools), [{ callId: "call_1", name: "searchVercelDocs", startedAt: T0 + 900, endedAt: T0 + 1500, ok: true, completed: true }])
    assert.equal(JSON.stringify(turn).includes("Let me"), false, "no transcript text leaves the browser")
})

test("spoken turn timing spans retrieval, actual audio, and playback drain", () => {
    const metrics = []
    const results = []
    const { trace, at } = recorder((event) => metrics.push(plain(event)), (finished) => results.push(finished))
    at(100); trace.beginVoiceTurn("realtime")
    at(200); trace.observeServer({ type: "response.created", response: { id: "tool" } })
    at(215); trace.observeAudioReceived("tool")
    at(240); trace.observePlayback("tool", "playing")
    at(275); trace.observePlayback("tool", "stopped")
    at(300); trace.observeServer({ type: "response.done", response: {
        id: "tool", status: "completed", output: [{ type: "function_call", call_id: "call", name: "searchVercelDocs" }],
    } })
    assert.equal(results.length, 0, "tool preamble is not the completed task answer")
    at(500); trace.observeClient({ type: "conversation.item.create", item: { type: "function_call_output", call_id: "call", output: "{}" } })
    at(550); trace.observeServer({ type: "response.created", response: { id: "answer" } })
    at(600); trace.observeServer({ type: "response.output_audio_transcript.delta", delta: "A" })
    at(700); trace.observeAudioReceived("answer")
    at(750); trace.observePlayback("answer", "playing")
    at(900); trace.observeServer({ type: "response.done", response: { id: "answer", status: "completed", output: [] } })
    assert.deepEqual(results, [T0 + 900], "feedback can appear as soon as the final answer is available")
    assert.equal(metrics.length, 0, "generation completion precedes playback completion")
    at(1400); trace.observePlayback("answer", "stopped")
    assert.deepEqual(metrics, [{
        kind: "turn", surface: "realtime", mode: "realtime", model: "gemini", outcome: "success",
        firstResponseMs: 140, completionMs: 1300, firstAudioMs: 115, playbackDelayMs: 25,
    }])
    trace.end("disconnect")
    assert.equal(metrics.length, 1)
})

test("unanswered tools close at the next response and in-flight responses close at hang-up", () => {
    const { trace, turns, sessions, at } = recorder()
    at(100); trace.observeServer({ type: "response.created", response: { id: "resp_1" } })
    at(500); trace.observeServer({
        type: "response.done",
        response: { id: "resp_1", status: "completed", usage: { input_tokens: 5, output_tokens: 2 }, output: [{ type: "function_call", call_id: "c", name: "transferAgents" }] },
    })
    at(700); trace.observeServer({ type: "response.created", response: { id: "resp_2" } })
    assert.equal(turns[0].tools[0].completed, false)
    assert.equal(turns[0].tools[0].endedAt, T0 + 700)
    at(800); trace.observeServer({ type: "error", error: { code: "x" } })
    at(1000); trace.end("disconnect")
    trace.end("disconnect")
    assert.equal(turns.length, 2)
    assert.equal(turns[1].status, "cancelled")
    assert.equal(turns[1].finishReason, "other")
    assert.equal(sessions.length, 1, "end is idempotent")
    assert.deepEqual(plain(sessions[0].session), {
        traceSessionId: SESSION, agent: "gemini", startedAt: T0, endedAt: T0 + 1000, steps: 2,
        usage: { inputTokens: 5, outputTokens: 2 }, finishReasons: ["tool-calls", "other"], errors: 1, errorCodes: ["x"], endReason: "disconnect",
    })
})

test("session summaries keep only identifier-shaped provider error codes", () => {
    const { trace, sessions } = recorder()
    trace.observeServer({ type: "error", error: { code: "response_cancel_not_active" } })
    trace.observeServer({ type: "error", error: { code: "response_cancel_not_active" } })
    trace.observeServer({ type: "error", error: { code: "Bearer secret value" } })
    trace.observeServer({ type: "error", error: {} })
    trace.end("disconnect")
    assert.equal(sessions[0].session.errors, 4)
    assert.deepEqual(plain(sessions[0].session.errorCodes), ["response_cancel_not_active"])
    const base = { traceSessionId: SESSION, agent: "gemini", startedAt: Date.now() - 1000, endedAt: Date.now(), steps: 0, errors: 1, endReason: "disconnect", finishReasons: [] }
    assert.deepEqual(plain(server.parseRealtimeTrace("realtime_session", { ...base, errorCodes: ["response_cancel_not_active"] }).session.errorCodes), ["response_cancel_not_active"])
    assert.deepEqual(plain(server.parseRealtimeTrace("realtime_session", base).session.errorCodes), [], "older clients omit errorCodes")
    assert.ok("error" in server.parseRealtimeTrace("realtime_session", { ...base, errorCodes: ["has spaces"] }))
})

test("a tool error output marks the tool failed and failed responses map to error", () => {
    const { trace, turns, at } = recorder()
    at(10); trace.observeServer({ type: "response.created", response: { id: "a" } })
    at(20); trace.observeServer({ type: "response.done", response: { id: "a", status: "completed", output: [{ type: "function_call", call_id: "c1", name: "lookup" }] } })
    at(30); trace.observeClient({ type: "conversation.item.create", item: { type: "function_call_output", call_id: "c1", output: "{\"error\":\"Function call failed\"}" } })
    at(40); trace.observeServer({ type: "response.done", response: { id: "b", status: "failed", output: [] } })
    assert.equal(turns[0].tools[0].ok, false)
    assert.equal(turns[1].finishReason, "error")
    assert.equal(turns[1].startedAt, T0 + 40, "a response with no start event starts at its completion")
})

function turnPayload(overrides = {}) {
    return {
        traceSessionId: SESSION, agent: "gemini", conversationId: "sess_provider", step: 1, responseId: "resp_1",
        startedAt: T0 + 100, firstChunkAt: T0 + 400, chatEndedAt: T0 + 900, endedAt: T0 + 1500,
        status: "completed", finishReason: "tool-calls", usage: { inputTokens: 40, outputTokens: 12 },
        tools: [{ callId: "call_1", name: "searchVercelDocs", startedAt: T0 + 900, endedAt: T0 + 1500, ok: true, completed: true }],
        ...overrides,
    }
}

test("untrusted realtime trace payloads are bounded", () => {
    const valid = server.parseRealtimeTrace("realtime_turn", turnPayload())
    assert.ok("turn" in valid)
    const rejects = {
        "unknown agent": turnPayload({ agent: "not-a-voice" }),
        "short session id": turnPayload({ traceSessionId: "abc" }),
        "end before start": turnPayload({ endedAt: T0 }),
        "too old": turnPayload({ startedAt: T0 - 2 * 86_400_000 }),
        "future": turnPayload({ chatEndedAt: Date.now() + 3_600_000, endedAt: Date.now() + 3_600_000 }),
        "first chunk outside call": turnPayload({ firstChunkAt: T0 + 1200 }),
        "tool outside step": turnPayload({ tools: [{ callId: "c", name: "x", startedAt: T0, endedAt: T0 + 10, ok: true, completed: true }] }),
        "tool name": turnPayload({ tools: [{ callId: "c", name: "bad name!", startedAt: T0 + 900, endedAt: T0 + 1000, ok: true, completed: true }] }),
        "negative tokens": turnPayload({ usage: { inputTokens: -1 } }),
        "too many tools": turnPayload({ tools: Array.from({ length: 33 }, (_, i) => ({ callId: `c${i}`, name: "x", startedAt: T0 + 900, endedAt: T0 + 901, ok: true, completed: true })) }),
    }
    for (const [label, payload] of Object.entries(rejects)) {
        assert.ok("error" in server.parseRealtimeTrace("realtime_turn", payload), label)
    }
    assert.ok("error" in server.parseRealtimeTrace("realtime_session", { traceSessionId: SESSION, agent: "gemini", startedAt: T0, endedAt: T0 + 5 * 3_600_000, steps: 1, errors: 0, endReason: "disconnect", finishReasons: [] }))
})

function sdk(ids) {
    const exporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({ ...(ids && { idGenerator: ids }), spanProcessors: [new SimpleSpanProcessor(exporter)] })
    return { exporter, deps: { tracer: provider.getTracer("gen_ai"), directModel: "gpt-realtime-2.1-mini", ids } }
}

const parentOf = (span) => span.parentSpanContext?.spanId ?? span.parentSpanId
const ms = (hrTime) => hrTime[0] * 1000 + Math.round(hrTime[1] / 1e6)

test("turns and the later session span form one @ai-sdk/otel-shaped trace", async () => {
    const { OpenTelemetryIdGenerator } = await import("@ai-sdk/otel")
    const { exporter, deps } = sdk(new OpenTelemetryIdGenerator())
    const turn = server.parseRealtimeTrace("realtime_turn", turnPayload()).turn
    server.recordRealtimeTurn(turn, deps)
    server.recordRealtimeSession(server.parseRealtimeTrace("realtime_session", {
        traceSessionId: SESSION, agent: "gemini", conversationId: "sess_provider", startedAt: T0, endedAt: T0 + 2000,
        steps: 1, errors: 0, endReason: "disconnect", finishReasons: ["tool-calls"], usage: { inputTokens: 40, outputTokens: 12 },
    }).session, deps)

    const spans = Object.fromEntries(exporter.getFinishedSpans().map((span) => [span.name.split(" ")[0], span]))
    const ids = server.realtimeTraceIds(SESSION)
    assert.deepEqual(Object.keys(spans).sort(), ["chat", "execute_tool", "invoke_agent", "step"])
    assert.equal(spans.invoke_agent.name, "invoke_agent google/gemini-3.8-live")
    assert.equal(spans.chat.name, "chat google/gemini-3.8-live")
    assert.equal(spans.execute_tool.name, "execute_tool searchVercelDocs")
    for (const span of Object.values(spans)) assert.equal(span.spanContext().traceId, ids.traceId)
    assert.equal(spans.invoke_agent.spanContext().spanId, ids.rootSpanId)
    assert.equal(parentOf(spans.invoke_agent), undefined)
    assert.equal(spans.step.spanContext().spanId, ids.stepSpanId(1))
    assert.equal(parentOf(spans.step), ids.rootSpanId)
    assert.equal(parentOf(spans.chat), ids.stepSpanId(1))
    assert.equal(parentOf(spans.execute_tool), ids.stepSpanId(1))
    // SpanKind: INTERNAL=0, CLIENT=2, as @ai-sdk/otel uses them.
    assert.deepEqual([spans.invoke_agent.kind, spans.step.kind, spans.chat.kind, spans.execute_tool.kind], [0, 0, 2, 0])

    assert.equal(ms(spans.chat.startTime), T0 + 100)
    assert.equal(ms(spans.chat.endTime), T0 + 900)
    assert.equal(ms(spans.step.endTime), T0 + 1500)
    assert.equal(ms(spans.invoke_agent.endTime), T0 + 2000)
    assert.deepEqual(
        plain(Object.fromEntries(["gen_ai.operation.name", "gen_ai.provider.name", "gen_ai.request.model", "gen_ai.response.id",
            "gen_ai.response.finish_reasons", "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens",
            "gen_ai.client.operation.duration", "gen_ai.client.operation.time_to_first_chunk", "gen_ai.conversation.id"]
            .map((key) => [key, spans.chat.attributes[key]]))),
        {
            "gen_ai.operation.name": "chat", "gen_ai.provider.name": "gateway", "gen_ai.request.model": "google/gemini-3.8-live",
            "gen_ai.response.id": "resp_1", "gen_ai.response.finish_reasons": ["tool-calls"], "gen_ai.usage.input_tokens": 40,
            "gen_ai.usage.output_tokens": 12, "gen_ai.client.operation.duration": 0.8, "gen_ai.client.operation.time_to_first_chunk": 0.3,
            "gen_ai.conversation.id": "sess_provider",
        },
    )
    assert.equal(spans.step.attributes["gen_ai.operation.name"], "agent_step")
    assert.equal(spans.invoke_agent.attributes["gen_ai.agent.name"], "gemini")
    assert.equal(spans.execute_tool.attributes["gen_ai.tool.call.id"], "call_1")
    assert.equal(spans.execute_tool.attributes["gen_ai.tool.type"], "function")
    assert.equal(spans.execute_tool.attributes["gen_ai.execute_tool.duration"], 0.6)
})

