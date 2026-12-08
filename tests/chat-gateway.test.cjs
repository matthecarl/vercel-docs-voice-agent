/* global require, Request, console, AbortController */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const voiceRoutes = load("src/app/lib/voice-routes.ts")
const models = load("src/app/lib/models.ts", { dependencies: { "./voice-routes": voiceRoutes } })
const requestJson = load("src/app/lib/request-json.ts")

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
        isStepCount: (count) => ({ stepCount: count }),
        ToolLoopAgent: class {
            constructor(settings) { this.settings = settings }
            async stream(call) {
                const options = { ...this.settings, ...call }
                calls.stream.push(options)
                return streamFor0(options)
            }
        },
    }
    const streamFor0 = (options) => (streamFor ?? (() => stream([
                { type: "text-delta", id: "t", text: "Gateway routes " },
                { type: "text-delta", id: "t", text: "requests [1]." },
                { type: "finish-step", response: { modelId: options.model.id }, providerMetadata: { gateway: { cost: "0.00012", generationId: "gen_1", routing: { finalProvider: "openai", modelAttempts: [{ providerAttempts: [{ provider: "vendor" }, { provider: "openai" }] }] } } } },
                { type: "finish", finishReason: "stop", totalUsage: { inputTokens: 800, outputTokens: 20, totalTokens: 820, outputTokenDetails: { reasoningTokens: 0 } } },
            ])))(options)
    const retrieval = {
        RetrievalError: class extends Error { constructor(message, status = 503) { super(message); this.status = status } },
        retrieveVercelDocs: retrieve ?? (async (query) => { calls.retrieve.push(query); return { ...retrievalResult, query } }),
    }
    const gateway = load("src/app/lib/server/gateway.ts", {
        env: { AI_GATEWAY_REALTIME_API_KEY: "fixture-only" },
        dependencies: { ai, "@opentelemetry/api": otel, "./metrics": metricFixture(calls.metrics) },
        globals: { console: { ...console, info: (...args) => calls.logs.push(args.join(" ")) } },
    })
    const grounding = load("src/app/lib/server/grounding.ts", { dependencies: { "../docs-instructions": load("src/app/lib/docs-instructions.ts") } })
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

test("one failing model does not break the others and its error is sanitized", async () => {
    const { route, calls } = chatFixture({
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
    // Each model is a one-step ToolLoopAgent over the same excerpts, with the shared output cap and timeout.
    assert.equal(calls.stream.length, 2)
    for (const options of calls.stream) {
        assert.deepEqual(JSON.parse(JSON.stringify({ stopWhen: options.stopWhen, maxOutputTokens: options.maxOutputTokens, maxRetries: options.maxRetries, timeout: options.timeout })), { stopWhen: { stepCount: 1 }, maxOutputTokens: 1500, maxRetries: 1, timeout: { totalMs: 90_000 } })
        assert.equal(options.instructions, calls.stream[0].instructions)
        assert.match(options.instructions, /Documentation excerpts retrieved/)
    }
})

test("short follow-ups keep the previous question's topic for retrieval", () => {
    const grounding = load("src/app/lib/server/grounding.ts", { dependencies: { "../docs-instructions": load("src/app/lib/docs-instructions.ts") } })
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
