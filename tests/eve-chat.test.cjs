/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const outcomes = load("src/app/lib/outcomes.ts", { dependencies: { zod: require("zod") } })
const chat = load("src/app/lib/client/eve-chat.ts", { dependencies: { "../outcomes": outcomes } })
// Values from the loader's sandbox have its prototypes; compare plain copies.
const plain = (value) => JSON.parse(JSON.stringify(value))

const documents = [{ rank: 1, id: "a", title: "Environment variables", url: "https://vercel.com/docs/environment-variables", score: 1, passages: ["Add them in Settings."] }]

function fold(events, label) {
    return events.reduce((log, event) => chat.reduceEveEvent(log, event, label), chat.emptyEveChatLog())
}

test("a delivery maps to its turn, and model, usage, and outcome fold into that turn", () => {
    const log = fold([
        { type: "delivery.consumed", data: { deliveryId: "d1", turnId: "t1", parts: [] } },
        { type: "model.started", scope: { turnId: "t1" }, data: { runId: "r1", modelId: "openai/gpt-5-mini", attempt: 1 } },
        { type: "usage.recorded", scope: { turnId: "t1" }, data: { kind: "model", usage: { inputTokens: 900, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.0002 } } },
        { type: "model.started", scope: { turnId: "t1" }, data: { runId: "r2", modelId: "openai/gpt-5-mini", attempt: 1 } },
        { type: "usage.recorded", scope: { turnId: "t1" }, data: { kind: "model", usage: { inputTokens: 2100, outputTokens: 160, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.0008 } } },
        { type: "model.settled", scope: { turnId: "t1" }, data: { runId: "r2", outcome: "completed", finishReason: "stop" } },
        { type: "turn.settled", data: { turnId: "t1", outcome: "completed" } },
    ])
    assert.equal(log.turnByDelivery.d1, "t1")
    const turn = log.turns.t1
    assert.equal(turn.model, "openai/gpt-5-mini")
    // A tool step and the answer step are two model calls: usage and cost add up.
    assert.equal(turn.inputTokens, 3000)
    assert.equal(turn.outputTokens, 200)
    assert.ok(Math.abs(turn.costUsd - 0.001) < 1e-12)
    assert.equal(turn.finishReason, "stop")
    assert.equal(turn.outcome, "completed")
    assert.equal(turn.error, null)
})

test("unknown cost stays null instead of $0, and unrelated events leave the log unchanged", () => {
    const log = fold([
        { type: "delivery.consumed", data: { deliveryId: "d1", turnId: "t1", parts: [] } },
        { type: "usage.recorded", scope: { turnId: "t1" }, data: { kind: "model", usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
    ])
    assert.equal(log.turns.t1.costUsd, null)
    assert.equal(chat.reduceEveEvent(log, { type: "session.started", data: {} }), log)
    assert.equal(chat.reduceEveEvent(log, { type: "content.completed", data: {} }), log)
})

test("a failed turn gets a safe message and Chat's plan and availability codes, never the upstream text", () => {
    const failed = (error) => fold([{ type: "turn.settled", data: { turnId: "t1", outcome: "failed", error } }], "Grok 4.3").turns.t1.error
    assert.deepEqual(plain(failed({ code: "MODEL_CALL_FAILED", message: "no_providers_available for spacexai/grok-4.3 secret-detail" })), {
        code: "plan_restricted",
        message: "Grok 4.3 is not available on this AI Gateway plan. Add AI Gateway credits or choose another model.",
    })
    assert.equal(failed({ code: "MODEL_CALL_FAILED", message: "model_not_found" }).code, "model_unavailable")
    assert.equal(failed({ code: "MODEL_CALL_FAILED", message: "Rate limit exceeded" }).code, "rate_limited")
    const generic = failed({ code: "MODEL_CALL_FAILED", message: "upstream said: internal token abc123" })
    assert.equal(generic.code, "upstream_error")
    assert.doesNotMatch(generic.message, /abc123/)
})

test("the answer is the turn's assistant text, and sources are the latest completed search_docs output", () => {
    const messages = [
        { id: "u1", role: "user", parts: [{ type: "text", text: "How do I add env vars?" }], metadata: { turnId: "t1" } },
        {
            id: "a1",
            role: "assistant",
            metadata: { turnId: "t1" },
            parts: [
                { type: "tool", callId: "c1", name: "search_docs", kind: "tool", state: "completed", output: { query: "env vars", index: "vercel-docs", latencyMs: 120, documents } },
                { type: "text", id: "p1", text: "Add them in **Settings** [1]." },
            ],
        },
        { id: "a2", role: "assistant", metadata: { turnId: "t2" }, parts: [{ type: "text", text: "Another answer." }] },
    ]
    const answer = chat.turnAnswer(messages, "t1")
    assert.equal(answer.text, "Add them in **Settings** [1].")
    assert.equal(answer.searching, false)
    assert.equal(answer.retrieval.index, "vercel-docs")
    assert.deepEqual(plain(answer.retrieval.documents), documents)
    assert.deepEqual(plain(chat.turnAnswer(messages, undefined)), { text: "", retrieval: null, searching: false, docsGaps: [] })
})

test("a running search shows as searching, and a failed search leaves no sources", () => {
    const running = [{ id: "a1", role: "assistant", metadata: { turnId: "t1" }, parts: [{ type: "tool", callId: "c1", name: "search_docs", kind: "tool", state: "running" }] }]
    assert.equal(chat.turnAnswer(running, "t1").searching, true)
    const failed = [{ id: "a1", role: "assistant", metadata: { turnId: "t1" }, parts: [{ type: "tool", callId: "c1", name: "search_docs", kind: "tool", state: "failed", error: { message: "down" } }] }]
    assert.deepEqual(plain(chat.turnAnswer(failed, "t1")), { text: "", retrieval: null, searching: false, docsGaps: [] })
})

test("report_docs_gap calls give the turn their reasons once each; unfinished or invalid calls do not count", () => {
    const gap = (callId, state, reason) => ({ type: "tool", callId, name: "report_docs_gap", kind: "tool", hidden: true, state, input: { reason } })
    const messages = [
        {
            id: "a1",
            role: "assistant",
            metadata: { turnId: "t1" },
            parts: [
                gap("c1", "completed", "not_in_docs"),
                gap("c2", "completed", "not_in_docs"),
                gap("c3", "completed", "asked_for_person"),
                gap("c4", "completed", "escalate_now"),
                gap("c5", "failed", "asked_for_person"),
                { type: "text", text: "The Vercel docs do not list an office address in Tokyo." },
            ],
        },
        { id: "a2", role: "assistant", metadata: { turnId: "t2" }, parts: [gap("c6", "running", "not_in_docs"), { type: "text", text: "Add it under Settings [1]." }] },
        { id: "a3", role: "assistant", metadata: { turnId: "t3" }, parts: [gap("c7", "completed", "out_of_scope"), { type: "text", text: "I answer questions about the Vercel docs." }] },
    ]
    assert.deepEqual(plain(chat.turnAnswer(messages, "t1").docsGaps), ["not_in_docs", "asked_for_person"])
    assert.deepEqual(plain(chat.turnAnswer(messages, "t2").docsGaps), [], "a call that has not completed is not a report yet")
    assert.deepEqual(plain(chat.turnAnswer(messages, "t3").docsGaps), ["out_of_scope"])
})

test("answer metrics keep Chat's shape with browser latency and eve usage", () => {
    const info = fold([
        { type: "delivery.consumed", data: { deliveryId: "d1", turnId: "t1", parts: [] } },
        { type: "model.started", scope: { turnId: "t1" }, data: { runId: "r1", modelId: "google/gemini-2.5-flash", attempt: 1 } },
        { type: "usage.recorded", scope: { turnId: "t1" }, data: { kind: "model", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 } } },
    ]).turns.t1
    const metrics = chat.turnMetrics(info, { text: "x", retrieval: { query: "q", index: "vercel-docs", strategy: "hybrid-linear", latencyMs: 95, documents }, searching: false }, { firstTokenMs: 800, totalMs: 1500 })
    assert.equal(metrics.retrievalMs, 95)
    assert.equal(metrics.timeToFirstTokenMs, 800)
    assert.equal(metrics.totalMs, 1500)
    assert.equal(metrics.totalTokens, 120)
    assert.equal(metrics.costUsd, 0.01)
    assert.equal(metrics.responseModel, "google/gemini-2.5-flash")
    assert.equal(chat.turnMetrics(undefined, { text: "", retrieval: null, searching: false }, { firstTokenMs: null, totalMs: 0 }).totalTokens, null)
})

test("a failed model call that ends the session marks its turn failed with a safe message", () => {
    // The event sequence eve 1.10 streamed for a turn whose AI Gateway call had no credentials.
    const error = { code: "MODEL_CALL_FAILED", message: "AI Gateway received no credentials.", hint: "Run `eve link`.", id: "e1" }
    const log = fold([
        { type: "delivery.consumed", data: { deliveryId: "d1", turnId: "turn_0" } },
        { type: "model.started", scope: { runId: "run_0", turnId: "turn_0" }, data: { runId: "run_0", modelId: "openai/gpt-4.1-mini" } },
        { type: "model.settled", scope: { runId: "run_0", turnId: "turn_0" }, data: { runId: "run_0", outcome: "failed", error } },
        { type: "turn.settled", scope: { turnId: "turn_0" }, data: { turnId: "turn_0", outcome: "cancelled" } },
        { type: "session.ended", data: { cause: { turnId: "turn_0" }, outcome: "failed", error } },
    ], "GPT-4.1 mini")
    const turn = plain(log.turns.turn_0)
    assert.equal(turn.outcome, "failed")
    assert.equal(turn.error.code, "unauthorized")
    assert.doesNotMatch(turn.error.message, /eve link|no credentials/)
})

test("a stopped turn stays cancelled and a model retry that succeeds clears its error", () => {
    const log = fold([
        { type: "delivery.consumed", data: { deliveryId: "d1", turnId: "t1" } },
        { type: "model.settled", scope: { turnId: "t1" }, data: { outcome: "failed", error: { code: "x", message: "rate limit" } } },
        { type: "model.settled", scope: { turnId: "t1" }, data: { outcome: "completed", finishReason: "stop" } },
        { type: "turn.settled", scope: { turnId: "t1" }, data: { turnId: "t1", outcome: "cancelled" } },
        { type: "session.ended", data: { cause: { turnId: "t1" }, outcome: "completed" } },
    ])
    assert.equal(log.turns.t1.outcome, "cancelled")
    assert.equal(log.turns.t1.error, null)
})
