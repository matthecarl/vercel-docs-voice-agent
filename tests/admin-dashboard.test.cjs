/* global require, console */
const test = require("node:test")
const assert = require("node:assert/strict")
const { AsyncLocalStorage } = require("node:async_hooks")
const load = require("./helpers/load-typescript.cjs")

const models = load("src/app/lib/models.ts", { dependencies: { "./voice-routes": load("src/app/lib/voice-routes.ts") } })
const dashboard = load("src/app/lib/dashboard.ts", { dependencies: { "./models": models } })
const moment = Date.parse("2026-12-07T13:00:00Z")

class ResponseError extends Error {
    constructor(statusCode, type) {
        super(type)
        this.statusCode = statusCode
        this.body = { error: { type } }
    }
}

// Stands in for the OpenTelemetry context API so tests can see which calls ran untraced.
const otelContext = new AsyncLocalStorage()
const otel = {
    api: { context: { active: () => otelContext.getStore() ?? {}, with: (active, work) => otelContext.run(active, work) } },
    core: { suppressTracing: (active) => ({ ...active, suppressed: true }) },
}
const untraced = () => otelContext.getStore()?.suppressed === true

function storageFixture(aggregations = {}, createIndex = async () => ({})) {
    const calls = { bulk: [], search: [], update: [], waited: [], warnings: [], traced: [] }
    const client = {
        indices: { create: async (request) => { if (!untraced()) calls.traced.push("indices.create"); return createIndex(request) } },
        bulk: async (request) => { if (!untraced()) calls.traced.push("bulk"); calls.bulk.push(request); return { errors: false } },
        search: async (request) => { calls.search.push(request); return { aggregations } },
        update: async (request) => { if (!untraced()) calls.traced.push("update"); calls.update.push(request) },
    }
    const env = { ELASTICSEARCH_CAPSTONE_URL: "https://search.example", ELASTICSEARCH_CAPSTONE_API_KEY: "test-only", VERCEL_ENV: "preview" }
    const console_ = { ...console, warn: (...args) => calls.warnings.push(args.join(" ")) }
    const elasticsearch = { Client: class { constructor() { return client } }, errors: { ResponseError } }
    const store = load("src/app/lib/server/dashboard-store.ts", {
        dependencies: {
            "@elastic/elasticsearch": elasticsearch,
            "./elasticsearch": load("src/app/lib/server/elasticsearch.ts", { env, dependencies: { "@elastic/elasticsearch": elasticsearch }, globals: { console: console_ } }),
            "@vercel/functions": { waitUntil: (work) => calls.waited.push(work) },
            "@opentelemetry/api": otel.api,
            "@opentelemetry/core": otel.core,
            "@/app/lib/dashboard": dashboard,
        },
        env,
        globals: { console: console_ },
    })
    return { store, calls }
}

test("metrics are batched and session updates use one scoped ID", async () => {
    const { store, calls } = storageFixture()
    store.collectDashboardMetric("gateway.error_rate", 0, { model: "model", operation: "speech", prompt: "private" })
    store.collectDashboardMetric("retrieval.duration_ms", 27)
    store.collectDashboardMetric("unrelated.metric", 1)
    store.collectSessionOutcome("session-1", "chat", "open", moment)
    store.collectSessionOutcome("session-1", "chat", "resolved", moment + 5)
    await Promise.all(calls.waited)
    assert.equal(calls.bulk.length, 1)
    assert.equal(calls.bulk[0].operations.length, 4)
    assert.equal(calls.bulk[0].operations[1].environment, "preview")
    assert.equal(Object.hasOwn(calls.bulk[0].operations[1], "prompt"), false)
    assert.deepEqual(calls.update.map((request) => request.id), ["session:preview:chat:session-1", "session:preview:chat:session-1"])
    assert.equal(calls.update[1].script.params.session.observedAt, moment + 5)
    // Writes run after the response, when @vercel/otel has already ended the request's spans.
    assert.deepEqual(calls.traced, [])
})

