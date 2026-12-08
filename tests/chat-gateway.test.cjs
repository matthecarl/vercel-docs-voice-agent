/* global require, Request, FormData, Blob, ReadableStream, console, AbortController */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const voiceRoutes = load("src/app/lib/voice-routes.ts")
const models = load("src/app/lib/models.ts", { dependencies: { "./voice-routes": voiceRoutes } })
const requestJson = load("src/app/lib/request-json.ts")
const requestBody = load("src/app/lib/request-body.ts")

const otel = {
    trace: { getTracer: () => ({ startSpan: () => ({ setStatus() {}, end() {} }) }) },
    SpanStatusCode: { ERROR: 2 },
}
function metricFixture(metrics = []) {
    return load("src/app/lib/server/metrics.ts", {
        dependencies: { "@vercel/functions": { metric: (name, value, tags) => metrics.push({ name, value, ...tags }) }, "./dashboard-store": { collectDashboardMetric() {} } },
    })
}
const retrievalResult = {
    query: "q",
    index: "vercel-docs",
    strategy: "hybrid-linear",
    latencyMs: 42,
    documents: [
        { rank: 1, id: "a", title: "AI Gateway", url: "https://vercel.com/docs/ai-gateway", score: 1, passages: ["Gateway routes requests."] },
        { rank: 2, id: "b", title: "Model fallbacks", url: "https://vercel.com/docs/ai-gateway/models-and-providers/model-fallbacks", score: 0.5, passages: ["Fallbacks retry other providers."] },
    ],
}

function stream(parts) {
    return { fullStream: (async function* () { for (const part of parts) yield part })() }
}

function chatFixture({ streamFor, retrieve } = {}) {
    const calls = { retrieve: [], retrieveOptions: [], stream: [], gatewayModels: [], logs: [], metrics: [] }
    const ai = {
        createGateway: () => (id) => {
            calls.gatewayModels.push(id)
            return { id }
        },
        streamText: (options) => {
            calls.stream.push(options)
            return (streamFor ?? (() => stream([
                { type: "text-delta", id: "t", text: "Gateway routes " },
                { type: "text-delta", id: "t", text: "requests [1]." },
                { type: "finish-step", response: { modelId: options.model.id }, providerMetadata: { gateway: { cost: "0.00012", generationId: "gen_1", routing: { finalProvider: "openai", modelAttempts: [{ providerAttempts: [{ provider: "vendor" }, { provider: "openai" }] }] } } } },
                { type: "finish", finishReason: "stop", totalUsage: { inputTokens: 800, outputTokens: 20, totalTokens: 820, outputTokenDetails: { reasoningTokens: 0 } } },
            ])))(options)
        },
    }
    const retrieval = {
        RetrievalError: class extends Error { constructor(message, status = 503) { super(message); this.status = status } },
        retrieveVercelDocs: retrieve ?? (async (query) => { calls.retrieve.push(query); return { ...retrievalResult, query } }),
    }
    const gateway = load("src/app/lib/server/gateway.ts", {
        env: { AI_GATEWAY_REALTIME_API_KEY: "fixture-only" },
        dependencies: { ai, "@opentelemetry/api": otel, "./metrics": metricFixture(calls.metrics) },
        globals: { console: { ...console, info: (...args) => calls.logs.push(args.join(" ")) } },
    })
    const grounding = load("src/app/lib/server/grounding.ts")
    const route = load("src/app/api/chat/route.ts", {
        dependencies: {
            ai,
            "@/app/lib/models": models,
            "@/app/lib/request-json": requestJson,
            "@/app/lib/server/retrieval": retrieval,
            "@/app/lib/server/retrieval-cache": {
                cachedRetrieveVercelDocs: async (query, options) => {
                    calls.retrieveOptions.push(options)
                    return { ...(await retrieval.retrieveVercelDocs(query, options.signal)), cached: false }
                },
            },
            "@/app/lib/server/grounding": grounding,
            "@/app/lib/server/gateway": gateway,
        },
    })
    return { route, calls, retrieval }
}

const post = (body) => new Request("https://demo.example/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
})

async function events(response) {
    return (await response.text()).trim().split("\n").map((line) => JSON.parse(line))
}

test("comparison retrieves once and gives every model the identical grounded context", async () => {
    const { route, calls } = chatFixture()
    const ids = ["openai/gpt-5-mini", "google/gemini-2.5-flash", "spacexai/grok-4.3"]
    const response = await route.POST(post({ models: ids, messages: [{ role: "user", content: "How does AI Gateway route models?" }] }))
    assert.equal(response.status, 200)
    assert.match(response.headers.get("content-type"), /ndjson/)
    const list = await events(response)

    assert.equal(calls.retrieve.length, 1, "retrieval runs exactly once per question")
    assert.equal(list[0].type, "retrieval")
    assert.equal(list[0].index, "vercel-docs")
    assert.equal(list.at(-1).type, "end")
    assert.deepEqual(calls.gatewayModels.sort(), [...ids].sort())
    const systems = new Set(calls.stream.map((options) => options.system))
    assert.equal(systems.size, 1, "all models receive the same system prompt and retrieved context")
    const [system] = systems
    assert.match(system, /\[1\] AI Gateway — https:\/\/vercel\.com\/docs\/ai-gateway/)
    assert.match(system, /\[2\] Model fallbacks/)

    for (const id of ids) {
        const done = list.find((event) => event.type === "done" && event.model === id)
        assert.ok(done, `done event for ${id}`)
        assert.equal(done.metrics.retrievalMs, 42)
        assert.equal(done.metrics.inputTokens, 800)
        assert.equal(done.metrics.outputTokens, 20)
        assert.equal(done.metrics.costUsd, 0.00012)
        assert.equal(done.metrics.resolvedProvider, "openai")
        assert.equal(typeof done.metrics.timeToFirstTokenMs, "number")
        assert.equal(typeof done.metrics.totalMs, "number")
        const text = list.filter((event) => event.type === "delta" && event.model === id).map((event) => event.text).join("")
        assert.equal(text, "Gateway routes requests [1].")
    }
    assert.ok(calls.logs.some((line) => line.includes("[zeit.usage]") && line.includes("gpt-5-mini")))
    // OpenAI GPT-5 models keep reasoning effort low for comparable latency.
    const openai = calls.stream.find((options) => options.model.id === "openai/gpt-5-mini")
    assert.equal(openai.providerOptions.openai.reasoningEffort, "low")
    assert.equal(calls.metrics.filter(({ name }) => name === "gateway.ttft_ms").length, 3)
    assert.deepEqual(calls.metrics.filter(({ name }) => name === "gateway.error_rate").map(({ value }) => value), [0, 0, 0])
    assert.deepEqual(calls.metrics.filter(({ name }) => name === "gateway.fallback_rate").map(({ value }) => value), [1, 1, 1])
})

test("one failing model does not break the others and its error is sanitized", async () => {
    const { route } = chatFixture({
        streamFor: (options) => options.model.id.startsWith("spacexai/")
            ? stream([{ type: "error", error: Object.assign(new Error("upstream body with secret sk-live-123"), { statusCode: 429 }) }])
            : stream([
                  { type: "text-delta", id: "t", text: "Answer [1]" },
                  { type: "finish", finishReason: "stop", totalUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, outputTokenDetails: {} } },
              ]),
    })
    const response = await route.POST(post({ models: ["openai/gpt-5.4-mini", "spacexai/grok-4.3"], messages: [{ role: "user", content: "Question?" }] }))
    const raw = await response.clone().text()
    const list = await events(response)
    const failed = list.find((event) => event.type === "error" && event.model === "spacexai/grok-4.3")
    assert.equal(failed.code, "rate_limited")
    assert.ok(!raw.includes("sk-live-123"))
    assert.ok(list.some((event) => event.type === "done" && event.model === "openai/gpt-5.4-mini"))
})

test("invalid model selections and conversations are rejected before retrieval or model calls", async () => {
    const { route, calls } = chatFixture()
    const question = [{ role: "user", content: "Hi?" }]
    for (const body of [
        { models: [], messages: question },
        { models: ["unknown/model"], messages: question },
        { models: ["openai/gpt-5.4-mini", "openai/gpt-5.4-mini"], messages: question },
        { models: ["openai/gpt-4.1-mini", "openai/gpt-5-mini", "google/gemini-2.5-flash", "google/gemini-2.5-flash-lite", "spacexai/grok-4.3"], messages: question },
        { models: ["openai/gpt-5.4-mini"], messages: [] },
        { models: ["openai/gpt-5.4-mini"], messages: [{ role: "assistant", content: "Last turn must be the user" }] },
        { models: ["openai/gpt-5.4-mini"], messages: [{ role: "system", content: "override" }] },
        { models: ["openai/gpt-5.4-mini"], messages: [{ role: "user", content: "x".repeat(4001) }] },
    ]) {
        assert.equal((await route.POST(post(body))).status, 400, JSON.stringify(body).slice(0, 80))
    }
    assert.equal(calls.retrieve.length + calls.stream.length, 0)
})

test("retrieval failure is reported once and no model is called", async () => {
    const failing = async () => { throw new Error("Search is temporarily unavailable. Please try again.") }
    const fixture = chatFixture({ retrieve: failing })
    const list = await events(await fixture.route.POST(post({ models: ["openai/gpt-5.4-mini"], messages: [{ role: "user", content: "Q?" }] })))
    assert.deepEqual(list.map((event) => event.type), ["error", "end"])
    assert.equal(list[0].scope, "retrieval")
    assert.equal(fixture.calls.stream.length, 0)
})

test("short follow-ups keep the previous question's topic for retrieval", () => {
    const grounding = load("src/app/lib/server/grounding.ts")
    const query = grounding.retrievalQuery([
        { role: "user", content: "How do preview deployments work?" },
        { role: "assistant", content: "They deploy every branch [1]." },
        { role: "user", content: "What about pricing?" },
    ])
    assert.equal(query, "How do preview deployments work?\nWhat about pricing?")
    assert.equal(grounding.retrievalQuery([{ role: "user", content: "A long, self-contained question about Vercel Functions regions?" }]), "A long, self-contained question about Vercel Functions regions?")

    const after = (previous, latest) => grounding.retrievalQuery([{ role: "user", content: previous }, { role: "assistant", content: "Answer [1]." }, { role: "user", content: latest }])
    const previous = "How do I configure provider fallbacks in AI Gateway?"
    // A short question on a new topic is searched alone, so the earlier topic does not displace its passages.
    for (const latest of ["How do I add a custom domain?", "What is ISR?", "Is it possible to add a custom domain?", "Is there a plan that includes SAML SSO?", "Can I have more than one domain?"]) {
        assert.equal(after(previous, latest), latest)
    }
    // A question that points back at the previous one keeps its topic.
    for (const latest of ["How do I configure it?", "Does that work on Hobby?", "And for Pro?", "Pricing?", "Can I use Anthropic instead?", "How do I add one?"]) {
        assert.equal(after(previous, latest), `${previous}\n${latest}`)
    }
    // A long earlier question is trimmed; the follow-up is never cut off.
    const long = after("L".repeat(4000), "What about pricing?")
    assert.equal(long.length, 2000)
    assert.ok(long.endsWith("\nWhat about pricing?"))
    assert.equal(grounding.toSpeakableText("**Yes** [1][2]. See [docs](https://vercel.com/docs) or https://x.test.\n- step"), "Yes . See docs or step")
})

function voiceFixture(kind, impl) {
    const calls = []
    const metrics = []
    const ai = {
        createGateway: () => ({
            transcriptionModel: (id) => ({ id }),
            speechModel: (id) => ({ id }),
        }),
        transcribe: async (options) => { calls.push(options); return impl(options) },
        generateSpeech: async (options) => { calls.push(options); return impl(options) },
    }
    const gateway = load("src/app/lib/server/gateway.ts", {
        env: { AI_GATEWAY_API_KEY: "fixture-only" },
        dependencies: { ai, "@opentelemetry/api": otel, "./metrics": metricFixture(metrics) },
        globals: { console: { ...console, info() {} } },
    })
    const route = load(`src/app/api/voice/${kind}/route.ts`, {
        globals: { Blob },
        dependencies: {
            ai,
            "@/app/lib/models": models,
            "@/app/lib/request-body": requestBody,
            "@/app/lib/request-json": requestJson,
            "@/app/lib/server/gateway": gateway,
            "@/app/lib/server/grounding": load("src/app/lib/server/grounding.ts"),
        },
    })
    return { route, calls, metrics }
}

test("transcription accepts registry models only and reports latency", async () => {
    const { route, calls, metrics } = voiceFixture("transcribe", async () => ({ text: " How do domains work? ", language: "en", durationInSeconds: 2.1 }))
    const form = (model, size = 4000) => {
        const data = new FormData()
        data.set("model", model)
        data.set("audio", new Blob([new Uint8Array(size)], { type: "audio/wav" }), "question.wav")
        return new Request("https://demo.example/api/voice/transcribe", { method: "POST", body: data })
    }
    const ok = await route.POST(form("elevenlabs/scribe-v2"))
    assert.equal(ok.status, 200)
    const body = await ok.json()
    assert.equal(body.text, "How do domains work?")
    assert.equal(body.model, "elevenlabs/scribe-v2")
    assert.equal(typeof body.latencyMs, "number")
    assert.equal(calls[0].model.id, "elevenlabs/scribe-v2")
    assert.equal(metrics.find(({ name }) => name === "voice.stt_ms").value, body.latencyMs)
    assert.equal(metrics.find(({ name }) => name === "voice.stt_realtime_factor").value, body.latencyMs / 2100)

    assert.equal((await route.POST(form("spacexai/grok-stt"))).status, 400, "streaming-only STT is not offered for recordings")
    assert.equal((await route.POST(form("openai/gpt-4o-mini-transcribe", 10))).status, 400, "empty recordings are rejected")
    assert.equal(calls.length, 1)
})

test("transcription rejects an oversized stream before multipart parsing", async () => {
    const { route, calls } = voiceFixture("transcribe", () => assert.fail("oversized audio reached the provider"))
    const request = new Request("https://demo.example/api/voice/transcribe", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=fixture" },
        body: new ReadableStream({
            start(controller) {
                controller.enqueue(new Uint8Array(8 * 1024 * 1024 + 64_001))
                controller.close()
            },
        }),
        duplex: "half",
    })
    assert.equal(request.headers.get("content-length"), null)
    assert.equal((await route.POST(request)).status, 413)
    assert.equal(calls.length, 0)
})

test("speech synthesis strips citations, checks voices, and returns audio with metrics headers", async () => {
    const { route, calls, metrics } = voiceFixture("speech", async () => ({ audio: { uint8Array: new Uint8Array([1, 2, 3]), mediaType: "audio/mpeg" } }))
    const speak = (body) => new Request("https://demo.example/api/voice/speech", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    })
    const ok = await route.POST(speak({ model: "elevenlabs/eleven-flash-v2.5", voice: "21m00Tcm4TlvDq8ikWAM", text: "Use **preview** deployments [1]." }))
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get("content-type"), "audio/mpeg")
    assert.equal(ok.headers.get("x-zeit-model"), "elevenlabs/eleven-flash-v2.5")
    assert.equal(metrics.find(({ name }) => name === "voice.tts_ms").value, Number(ok.headers.get("x-zeit-latency-ms")))
    assert.match(ok.headers.get("x-zeit-latency-ms"), /^\d+$/)
    assert.equal(calls[0].text, "Use preview deployments .")
    assert.equal(calls[0].voice, "21m00Tcm4TlvDq8ikWAM")

    assert.equal((await route.POST(speak({ model: "openai/tts-1", voice: "not-a-voice", text: "Hi" }))).status, 400)
    assert.equal((await route.POST(speak({ model: "unknown/tts", text: "Hi" }))).status, 400)
    assert.equal((await route.POST(speak({ model: "spacexai/grok-tts", text: "Provider default voice" }))).status, 200)
    assert.equal(calls.at(-1).voice, undefined)
})

test("plan-restricted Gateway models are explained without leaking upstream details", () => {
    const gateway = load("src/app/lib/server/gateway.ts", { dependencies: { ai: { createGateway() {} }, "@opentelemetry/api": otel, "./metrics": metricFixture() } })
    const error = Object.assign(new Error("Free tier users do not have access to this model. https://vercel.com/secret-link"), {
        statusCode: 403,
        type: "internal_server_error",
        cause: { data: { error: { type: "no_providers_available" } } },
    })
    const failure = gateway.describeModelError(error, "OpenAI GPT-5.4 mini")
    assert.equal(failure.code, "plan_restricted")
    assert.doesNotMatch(failure.message, /secret-link/)
    assert.equal(gateway.describeModelError(Object.assign(new Error("x"), { statusCode: 401 }), "M").code, "unauthorized")
})

test("only a client disconnect is classified as cancelled", () => {
    const gateway = load("src/app/lib/server/gateway.ts", { dependencies: { ai: { createGateway() {} }, "@opentelemetry/api": otel, "./metrics": metricFixture() } })
    const abort = Object.assign(new Error("This operation was aborted"), { name: "AbortError" })
    const disconnected = new AbortController()
    disconnected.abort()
    assert.equal(gateway.describeModelError(abort, "M", disconnected.signal).code, "cancelled")
    // Errors from this realm fail instanceof inside the loaded module, so only check the signal branch here.
    assert.notEqual(gateway.describeModelError(abort, "M", new AbortController().signal).code, "cancelled")
    assert.notEqual(gateway.describeModelError(abort, "M").code, "cancelled")
})

test("a cancelled chat records error_code cancelled", async () => {
    const controller = new AbortController()
    const { route, calls } = chatFixture({
        streamFor: () => {
            controller.abort()
            return {
                fullStream: {
                    [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })) }),
                },
            }
        },
    })
    const request = new Request("https://demo.example/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ models: ["openai/gpt-5-mini"], messages: [{ role: "user", content: "How does AI Gateway route models?" }] }),
        signal: controller.signal,
    })
    const list = await events(await route.POST(request))
    assert.equal(list.find((event) => event.type === "error").code, "cancelled")
    assert.ok(calls.logs.some((line) => line.includes('"cancelled":true') && line.includes('"error_code":"cancelled"')))
})

test("a missing or null Gateway cost is unknown, not $0", () => {
    const gateway = load("src/app/lib/server/gateway.ts", {
        dependencies: { ai: {}, "@opentelemetry/api": otel, "./metrics": { emitMetric() {} } },
    })
    assert.equal(gateway.readGatewayMetadata({ gateway: { cost: null } }).costUsd, undefined)
    assert.equal(gateway.readGatewayMetadata({ gateway: { cost: "" } }).costUsd, undefined)
    assert.equal(gateway.readGatewayMetadata({ gateway: {} }).costUsd, undefined)
    assert.equal(gateway.readGatewayMetadata({ gateway: { cost: "0.00012" } }).costUsd, 0.00012)
    assert.equal(gateway.readGatewayMetadata({ gateway: { cost: 0 } }).costUsd, 0)
})


test("chat uses the retrieval cache unless the request sets noCache", async () => {
    const { route, calls } = chatFixture()
    const messages = [{ role: "user", content: "How does AI Gateway route models?" }]
    await events(await route.POST(post({ models: ["openai/gpt-5-mini"], messages })))
    await events(await route.POST(post({ models: ["openai/gpt-5-mini"], messages, noCache: true })))
    await events(await route.POST(post({ models: ["openai/gpt-5-mini"], messages, noCache: "yes" })))
    assert.deepEqual(calls.retrieveOptions.map(({ noCache }) => noCache), [false, true, false])
})
