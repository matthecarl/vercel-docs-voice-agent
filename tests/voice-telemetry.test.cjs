/* global require, Request, Response */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const { ATTR_GEN_AI_SYSTEM, ATTR_GEN_AI_RESPONSE_MODEL, ATTR_GEN_AI_TRANSCRIPT_FULL, METRIC_GEN_AI_CLIENT_TOKEN_USAGE } =
    load("src/app/lib/semconv.ts")
const { sanitizeTelemetry } = load("src/app/lib/telemetry-safety.ts")

function telemetryFixture(env = {}) {
    const spans = []
    const metrics = []
    const vercelMetrics = []
    const voiceRoutes = load("src/app/lib/voice-routes.ts")
    const models = load("src/app/lib/models.ts", { dependencies: { "./voice-routes": voiceRoutes } })
    const route = load("src/app/api/telemetry/route.ts", {
        env,
        dependencies: {
            zod: require("zod"),
            "@/app/lib/server/metrics": load("src/app/lib/server/metrics.ts", {
                dependencies: { "@vercel/functions": { metric: (name, value, tags) => vercelMetrics.push({ name, value, ...tags }) }, "./dashboard-store": { collectDashboardMetric() {} } },
            }),
            "@/app/lib/server/client-metrics": load("src/app/lib/server/client-metrics.ts", {
                dependencies: { zod: require("zod"), "../voice-routes": voiceRoutes, "../models": models },
            }),
            "node:crypto": require("node:crypto"),
            "@/app/lib/telemetry-safety": load("src/app/lib/telemetry-safety.ts"),
            "@/app/lib/voice-routes": load("src/app/lib/voice-routes.ts"),
            "@/app/lib/semconv": load("src/app/lib/semconv.ts"),
            "@/app/lib/server/realtime-trace": load("src/app/lib/server/realtime-trace.ts", {
                dependencies: {
                    "node:crypto": require("node:crypto"),
                    "@opentelemetry/api": require("@opentelemetry/api"),
                    "@/app/lib/voice-routes": load("src/app/lib/voice-routes.ts"),
                },
            }),
            "next/server": { NextResponse: { json: (body, init) => Response.json(body, init) } },
            perf_hooks: require("node:perf_hooks"),
            "@opentelemetry/api": {
                SpanKind: { SERVER: 1 },
                SpanStatusCode: { ERROR: 2 },
                context: { active: () => ({}), with: (_context, fn) => fn() },
                propagation: { extract: () => ({}) },
                trace: {
                    setSpan: () => ({}),
                    getTracer: () => ({
                        startSpan: (name, options) => {
                            const attributes = { ...options.attributes }
                            return {
                                setAttribute: (key, value) => { attributes[key] = value },
                                setStatus() {},
                                end: () => spans.push({ name, attributes }),
                            }
                        },
                    }),
                },
                metrics: { getMeter: () => ({ createHistogram: (name) => ({
                    record: (value, attributes) => metrics.push({ name, value, attributes }),
                }) }) },
            },
        },
    })
    const post = (payload, headers = {}) => route.POST(new Request("https://example.test/api/telemetry", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(payload),
    }))
    return { post, spans, metrics, vercelMetrics }
}

test("voice switch outcomes and first audio emit Vercel metrics with trusted model labels", async () => {
    const { post, vercelMetrics } = telemetryFixture({ OPENAI_REALTIME_MODEL: "direct-test", TELEMETRY_SAMPLING_RATE: "0" })
    const event = (details) => ({
        eventType: "voice_model_switch",
        eventData: { fromAgent: "openai-direct", toAgent: "gemini", ...details },
    })
    assert.equal((await post(event({ outcome: "connected" }))).status, 200)
    assert.equal((await post([
        event({ outcome: "first_audio", firstAudioMs: 1250 }),
        event({ outcome: "failed", failureReason: "connection_timeout" }),
    ])).status, 200)
    const models = { from_model: "direct-test", to_model: "google/gemini-3.8-live" }
    assert.deepEqual(vercelMetrics, [
        { name: "zeit.voice_switch.success", value: 1, ...models },
        { name: "zeit.voice_switch.failure", value: 0, ...models },
        { name: "zeit.voice_switch.first_audio_ms", value: 1250, ...models },
        { name: "zeit.voice_switch.success", value: 0, ...models },
        { name: "zeit.voice_switch.failure", value: 1, ...models, failure_reason: "connection_timeout" },
    ])
    for (const details of [
        { outcome: "connected", toAgent: "unknown" },
        { outcome: "connected", toAgent: "openai-direct" },
        { outcome: "failed", failureReason: "arbitrary error text" },
        { outcome: "first_audio", firstAudioMs: -1 },
        { outcome: "first_audio", firstAudioMs: 60_001 },
        { outcome: "connected", transcript: "untrusted text" },
    ]) assert.equal((await post(event(details))).status, 400)
    assert.equal(vercelMetrics.length, 5)
})

test("Gateway metrics and spans use the allowlisted model's actual provider", async () => {
    const { post, spans, metrics } = telemetryFixture()
    const model = "elevenlabs/eleven-realtime-v1-max"
    const response = await post({
        eventType: "token_usage",
        eventData: {
            inputTokens: 4,
            model,
            provider: "spoofed-provider",
            attributes: {
                [ATTR_GEN_AI_SYSTEM]: "spoofed-provider",
                [ATTR_GEN_AI_RESPONSE_MODEL]: "arbitrary-model",
                "gen_ai.provider.name": "spoofed-provider",
                "telemetry.source": "provider",
                "http.url": "https://example.test/forged",
            },
        },
    })
    assert.equal(response.status, 200)
    const span = spans.find(({ name }) => name === "gen_ai.realtime.token_usage")
    assert.equal(span.attributes[ATTR_GEN_AI_SYSTEM], "elevenlabs")
    assert.equal(span.attributes[ATTR_GEN_AI_RESPONSE_MODEL], model)
    assert.equal(span.attributes["gen_ai.provider.name"], undefined)
    assert.equal(span.attributes["telemetry.source"], "client")
    assert.equal(span.attributes["http.url"], undefined)
    assert.equal(metrics.find(({ name }) => name === METRIC_GEN_AI_CLIENT_TOKEN_USAGE).value, 4)
    for (const metric of metrics) {
        assert.equal(metric.attributes[ATTR_GEN_AI_SYSTEM], "elevenlabs")
        assert.equal(metric.attributes[ATTR_GEN_AI_RESPONSE_MODEL], model)
    }
})

test("unknown event types and malformed token counts cannot create spans or metrics", async () => {
    const { post, spans, metrics } = telemetryFixture()
    const invalidEvents = [
        { eventType: "unregistered.metric", eventData: {} },
        { eventType: "token_usage", eventData: { inputTokens: -4 } },
        { eventType: "token_usage", eventData: { inputTokens: 1.5 } },
        { eventType: "response.done", eventData: { response: { id: "response", usage: { output_tokens: "6" } } } },
        { eventType: "token_usage", eventData: { usage: { input_tokens: 4, input_token_details: { cached_tokens: 100_000_000 } } } },
    ]
    for (const event of invalidEvents) assert.equal((await post(event)).status, 400)
    assert.deepEqual(spans, [])
    assert.deepEqual(metrics, [])
})

test("telemetry sanitization applies to every dotted segment and redacts gateway tokens", () => {
    const fields = {
        "gen_ai.transcript.full": "private fixture",
        "gateway.token.value": "another private fixture",
        detail: "token vcst_fixtureDemoKey123",
    }
    assert.deepEqual(JSON.parse(JSON.stringify(sanitizeTelemetry(fields))), { detail: "token [redacted]" })
    assert.deepEqual(JSON.parse(JSON.stringify(sanitizeTelemetry(fields, true))), {
        "gen_ai.transcript.full": "private fixture",
        detail: "token [redacted]",
    })
})

test("a mixed batch preserves per-event provider, default OpenAI, and transcript capture", async () => {
    const direct = "gpt-realtime-configured-fixture"
    const gateway = "spacexai/grok-voice-3.0"
    const { post, spans, metrics } = telemetryFixture({
        OPENAI_REALTIME_MODEL: direct,
        TELEMETRY_CAPTURE_FULL_CONTENT: "true",
    })
    const reply = await post([
        { eventType: "user_transcript", eventData: { model: gateway, transcript: "Synthetic caller text." } },
        { eventType: "token_usage", eventData: { model: direct, inputTokens: 6 } },
        { eventType: "session.created", eventData: { model: "arbitrary-model", provider: "arbitrary-provider" } },
    ])
    assert.equal(reply.status, 200)
    const transcript = spans.find(({ name }) => name === "gen_ai.realtime.user_transcript").attributes
    assert.equal(transcript[ATTR_GEN_AI_SYSTEM], "xai")
    assert.equal(transcript[ATTR_GEN_AI_RESPONSE_MODEL], gateway)
    assert.equal(transcript[ATTR_GEN_AI_TRANSCRIPT_FULL], "Synthetic caller text.")
    const oldEvent = spans.find(({ name }) => name === "gen_ai.realtime.token_usage").attributes
    assert.equal(oldEvent[ATTR_GEN_AI_SYSTEM], "openai")
    assert.equal(oldEvent[ATTR_GEN_AI_RESPONSE_MODEL], direct)
    const unknown = spans.find(({ name }) => name === "gen_ai.realtime.session.created").attributes
    assert.equal(unknown[ATTR_GEN_AI_SYSTEM], "openai")
    assert.equal(unknown[ATTR_GEN_AI_RESPONSE_MODEL], undefined)
    assert.equal(spans.find(({ name }) => name === "gen_ai.realtime.batch").attributes[ATTR_GEN_AI_SYSTEM], undefined)
    const tokenMetric = metrics.find(({ name }) => name === METRIC_GEN_AI_CLIENT_TOKEN_USAGE)
    assert.equal(tokenMetric.attributes[ATTR_GEN_AI_SYSTEM], "openai")
    assert.equal(tokenMetric.attributes[ATTR_GEN_AI_RESPONSE_MODEL], direct)
})

test("realtime turns become step, chat, and execute_tool spans; forged turns are rejected", async () => {
    const { post, spans, vercelMetrics } = telemetryFixture()
    const t0 = Date.now() - 10_000
    const turn = {
        traceSessionId: "5a0c2b8e-1d4f-4c6a-9e7b-0123456789ab", agent: "grok", step: 2, responseId: "resp_9",
        startedAt: t0, firstChunkAt: t0 + 300, chatEndedAt: t0 + 900, endedAt: t0 + 1400,
        status: "completed", finishReason: "tool-calls", usage: { inputTokens: 9, outputTokens: 4 },
        tools: [{ callId: "call_9", name: "searchVercelDocs", startedAt: t0 + 900, endedAt: t0 + 1400, ok: true, completed: true }],
    }
    assert.equal((await post({ eventType: "realtime_turn", eventData: turn })).status, 200)
    assert.deepEqual(spans.map(({ name }) => name).sort(), ["chat spacexai/grok-voice-3.0", "execute_tool searchVercelDocs", "step 2"])
    const chat = spans.find(({ name }) => name.startsWith("chat")).attributes
    assert.equal(chat["gen_ai.provider.name"], "gateway")
    assert.equal(chat["zeit.realtime.upstream_provider"], "xai")
    assert.deepEqual(vercelMetrics, [{
        name: "voice.realtime_tool_ms", value: 500, model: "spacexai/grok-voice-3.0", transport: "gateway", outcome: "success",
    }])

    spans.length = 0
    for (const forged of [{ ...turn, agent: "attacker" }, { ...turn, endedAt: t0 - 1 }, { ...turn, usage: { inputTokens: 1.5 } }]) {
        assert.equal((await post({ eventType: "realtime_turn", eventData: forged })).status, 400)
    }
    assert.deepEqual(spans, [])
})

test("client metrics use trusted labels, keep cancellation separate, and honor the function cap", async () => {
    const { post, vercelMetrics } = telemetryFixture({ TELEMETRY_SAMPLING_RATE: "0" })
    const turn = (patch = {}) => ({ eventType: "app_metrics", eventData: {
        kind: "turn", mode: "realtime", surface: "realtime", model: "grok", outcome: "success",
        firstResponseMs: 900, completionMs: 1400, firstAudioMs: 800, playbackDelayMs: 100, ...patch,
    } })
    assert.equal((await post(turn({ model: "unregistered" }))).status, 400)
    assert.equal((await post(turn({ transcript: "private" }))).status, 400)
    assert.equal((await post(turn({ outcome: "cancelled", completionMs: undefined }))).status, 200)
    assert.equal(vercelMetrics.find(({ name }) => name === "turn.cancel_rate").value, 1)
    assert.ok(!vercelMetrics.some(({ name }) => name === "turn.success_rate"))
    vercelMetrics.length = 0

    assert.equal((await post(Array.from({ length: 25 }, () => turn()))).status, 200)
    assert.equal(vercelMetrics.length, 100)
    assert.equal(vercelMetrics.find(({ name }) => name === "voice.realtime_first_audio_ms").value, 800)
    assert.equal(vercelMetrics.find(({ name }) => name === "turn.first_response_ms").value, 900)
    assert.ok(vercelMetrics.every(({ model, transport }) => model === "spacexai/grok-voice-3.0" && transport === "gateway"))
})

test("labeled evaluation metrics require the evaluation token", async () => {
    const { post, vercelMetrics } = telemetryFixture({ METRICS_EVAL_TOKEN: "test-token" })
    const event = (eventData) => ({ eventType: "app_metrics", eventData })
    const batch = [
        event({ kind: "stt_eval", model: "elevenlabs/scribe-v2", wordErrors: 2, referenceWords: 5 }),
        event({ kind: "retrieval_eval", strategy: "linear_70", hitAt10: 0.9, mrrAt10: 0.7, scored: 10, coverage: 1, searchErrorRate: 0 }),
    ]
    assert.equal((await post(batch)).status, 403)
    assert.equal(vercelMetrics.length, 0)
    assert.equal((await post(batch, { "x-zeit-metrics-token": "test-token" })).status, 200)
    assert.equal(vercelMetrics.find(({ name }) => name === "voice.stt_word_error_rate").value, 0.4)
    assert.equal(vercelMetrics.find(({ name }) => name === "retrieval.hit_at_10").value, 0.9)
})
