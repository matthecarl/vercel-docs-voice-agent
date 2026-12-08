/* global require, Request, console */
const test = require("node:test")
const assert = require("node:assert/strict")
const { AsyncLocalStorage } = require("node:async_hooks")
const load = require("./helpers/load-typescript.cjs")

const models = load("src/app/lib/models.ts", { dependencies: { "./voice-routes": load("src/app/lib/voice-routes.ts") } })
const dashboard = load("src/app/lib/dashboard.ts", { dependencies: { "./models": models } })
const moment = Date.parse("2026-12-07T13:00:00Z")

function record(model, question, costUsd, verdict = "correct", extra = {}) {
    return { model, question, costUsd, verdict, at: "2026-12-07T12:00:00Z", judge: "judge", surface: "compare", kind: "text", ...extra }
}

test("cost target uses matched questions and the same judge and requires no correctness drop", () => {
    const records = [
        record("baseline", "One", .10), record("baseline", "Two", .10),
        record("candidate", "One", .08), record("candidate", "Two", .08),
        record("candidate", "Three", .01), record("baseline", "Three", .10, "correct", { judge: "different-judge" }),
        record("candidate", "Two", 0, null, { at: "2026-12-07T13:00:00Z" }),
    ]
    const comparison = dashboard.compareMatchedCosts(records, "baseline", "candidate")
    assert.equal(comparison.pairs, 2)
    assert.equal(comparison.meetsTarget, true)
    const worse = dashboard.compareMatchedCosts([...records,
        record("candidate", "One", .02, "correct", { at: "2026-12-07T14:00:00Z" }),
        record("candidate", "Two", .01, "incorrect", { at: "2026-12-07T14:00:00Z" }),
    ], "baseline", "candidate")
    assert.ok(worse.savings > .2)
    assert.equal(worse.meetsTarget, false)
    const incomplete = dashboard.compareMatchedCosts([...records, record("candidate", "Two", null, "correct", { at: "2026-12-07T14:00:00Z" })], "baseline", "candidate")
    assert.equal(incomplete.priced, 1)
    assert.equal(incomplete.savings, null)
})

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
    const store = load("src/app/lib/server/dashboard-store.ts", {
        dependencies: {
            "@elastic/elasticsearch": { Client: class { constructor() { return client } }, errors: { ResponseError } },
            "@vercel/functions": { waitUntil: (work) => calls.waited.push(work) },
            "@opentelemetry/api": otel.api,
            "@opentelemetry/core": otel.core,
            "@/app/lib/dashboard": dashboard,
        },
        env: { ELASTICSEARCH_CAPSTONE_URL: "https://search.example", ELASTICSEARCH_CAPSTONE_API_KEY: "test-only", VERCEL_ENV: "preview" },
        globals: { console: { ...console, warn: (...args) => calls.warnings.push(args.join(" ")) } },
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

test("session updates keep the start time a whole number for the date field", () => {
    const { store, calls } = storageFixture()
    store.collectSessionOutcome("session-1", "realtime", "resolved", moment)
    return Promise.all(calls.waited).then(() => {
        const source = calls.update[0].script.source
        // Painless Math.min returns a double, which Elasticsearch rejects for the date field.
        assert.doesNotMatch(source, /Math\.min/)
        assert.match(source, /if \(params\.session\.at < ctx\._source\.at\) ctx\._source\.at = params\.session\.at;/)
    })
})

test("a key without index creation rights still writes to a pre-created index", async () => {
    let creates = 0
    const { store, calls } = storageFixture({}, async () => { creates++; throw new ResponseError(403, "security_exception") })
    store.collectDashboardMetric("retrieval.duration_ms", 27)
    await Promise.all(calls.waited)
    store.collectSessionOutcome("session-1", "realtime", "resolved", moment)
    await Promise.all(calls.waited)
    assert.equal(creates, 1)
    assert.equal(calls.bulk.length, 1)
    assert.equal(calls.update.length, 1)
    assert.ok(!calls.warnings.some((warning) => warning.includes("collection failed")))
})

test("other index creation failures skip the write and retry creation next time", async () => {
    let creates = 0
    const { store, calls } = storageFixture({}, async () => { creates++; throw new ResponseError(500, "internal_error") })
    store.collectDashboardMetric("retrieval.duration_ms", 27)
    await Promise.all(calls.waited)
    store.collectDashboardMetric("retrieval.duration_ms", 28)
    await Promise.all(calls.waited)
    assert.equal(creates, 2)
    assert.equal(calls.bulk.length, 0)
    assert.equal(calls.warnings.filter((warning) => warning.includes("collection failed")).length, 2)
})

test("cost KPI is pinned to the starting model and one official judge", () => {
    assert.equal(dashboard.PILOT_COST.baseline, models.DEFAULT_REASONING_MODEL)
    assert.ok(models.getReasoningModel(dashboard.PILOT_COST.baseline))
    assert.equal(dashboard.PILOT_COST.judge, "anthropic/claude-opus-5.5")
    assert.ok(models.getJudgeModel(dashboard.PILOT_COST.judge))
})

test("report distinguishes zero error rate from missing days and keeps p95 scopes distinct", async () => {
    const { store, calls } = storageFixture({
        gatewayErrors: { doc_count: 5, rate: { value: 0 }, groups: { buckets: [{ key: ["model", "chat"], doc_count: 5, rate: { value: 0 } }] } },
        retrieval: { doc_count: 1, p95: { values: { "95.0": 10 } }, days: { buckets: [{ key: moment, doc_count: 1, p95: { values: { "95.0": 10 } } }, { key: moment + 86_400_000, doc_count: 0 }] } },
        pilotText: { doc_count: 2, p95: { values: { "95.0": 1_800 } } },
        pilotVoice: { doc_count: 1, p95: { values: { "95.0": 3_250 } } },
        sessions: { doc_count: 10, groups: { buckets: [{ key: "open", doc_count: 7 }, { key: "resolved", doc_count: 3 }] } },
    })
    const report = await store.readDashboard(7, moment)
    assert.equal(report.from, "2026-12-01")
    assert.equal(report.metrics.gatewayErrors.value, 0)
    assert.equal(report.metrics.gatewayErrors.groups[0].dimension, "chat")
    assert.equal(report.metrics.retrieval.days[1].value, null)
    assert.equal(report.firstResponse.text.value, 1_800)
    assert.equal(report.firstResponse.voice.value, 3_250)
    assert.equal(report.sessions.open, 7)
    assert.equal(calls.search[0].query.bool.filter[0].term.environment, "preview")
    assert.equal(calls.search[0].aggs.pilotText.filter.bool.filter[1].term.surface, "chat")
    assert.equal(calls.search[0].aggs.pilotVoice.filter.bool.filter[2].term.mode, "realtime")
})

test("dashboard route validates the range, serves only an aggregate, and prevents caching", async () => {
    const requested = []
    const route = load("src/app/api/admin/dashboard/route.ts", {
        dependencies: {
            "@/app/lib/dashboard": dashboard,
            "@/app/lib/server/dashboard-store": { readDashboard: async (days) => { requested.push(days); return { metrics: {} } } },
        },
    })
    assert.equal((await route.GET(new Request("https://demo.example/api/admin/dashboard?days=90"))).status, 400)
    const result = await route.GET(new Request("https://demo.example/api/admin/dashboard?days=14"))
    assert.equal(result.status, 200)
    assert.equal(result.headers.get("cache-control"), "private, no-store")
    assert.deepEqual(await result.json(), { metrics: {} })
    assert.deepEqual(requested, [14])
})
