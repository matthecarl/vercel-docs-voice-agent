/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const voiceRoutes = load("src/app/lib/voice-routes.ts")
const models = load("src/app/lib/models.ts", { dependencies: { "./voice-routes": voiceRoutes } })
const outcomes = load("src/app/lib/outcomes.ts", { env: {} })
const modelSwitch = load("src/app/lib/model-switch.ts")

// Modules run in a separate VM realm; compare their values as plain JSON.
const plain = (value) => JSON.parse(JSON.stringify(value))

const reasonsFor = (latest, extra = {}) => plain(outcomes.escalationReasons({ turns: [latest], rating: null, ratedAtTurn: null, ...extra }))

test("weak-answer signals become switch reasons", () => {
    assert.deepEqual(reasonsFor({ unanswered: false, gradedWrong: true }), ["wrong_answer"])
    assert.deepEqual(reasonsFor({ unanswered: false, rephrased: true }), ["rephrased"])
    assert.deepEqual(reasonsFor({ unanswered: false, mildFrustration: true }), ["mild_frustration"])
    assert.deepEqual(reasonsFor({ unanswered: false, mildFrustration: true, tone: "frustration" }), ["frustration"], "real frustration replaces mild")
    assert.deepEqual(reasonsFor({ unanswered: false }), [])
})

test("a weak answer leads with another model; a person comes first otherwise", () => {
    const { offersModelSwitch } = outcomes
    for (const reasons of [["not_helpful"], ["wrong_answer"], ["rephrased"], ["mild_frustration"], ["not_helpful", "wrong_answer"]]) {
        assert.equal(offersModelSwitch(reasons, { switched: false }), true, reasons.join())
    }
    for (const reasons of [
        [],
        ["asked_for_person"],
        ["frustration"],
        ["bad_rating"],
        ["unknown_answer"],
        ["repeated_questions"],
        ["feedback_frustration"],
        ["not_helpful", "unknown_answer"],
        ["rephrased", "frustration"],
    ]) {
        assert.equal(offersModelSwitch(reasons, { switched: false }), false, reasons.join() || "none")
    }
    assert.equal(offersModelSwitch(["not_helpful"], { switched: true }), false, "a switch that did not help goes to a person")
    assert.equal(offersModelSwitch(["not_helpful"], undefined), false)
})

test("the suggestion prefers another provider, skips credit models and tried models, and ranks by resolved rate", () => {
    const { suggestSwitch, resolvedRates } = modelSwitch
    const { REASONING_MODELS, REALTIME_MODELS } = models
    const pick = (current, options) => suggestSwitch(current, REASONING_MODELS, options)?.id ?? null

    assert.equal(pick("openai/gpt-4.1-mini"), "google/gemini-2.5-flash")
    assert.equal(pick("google/gemini-2.5-flash"), "openai/gpt-4.1-mini")
    assert.equal(pick("spacexai/grok-4.3"), "openai/gpt-4.1-mini", "a credit model switches to a free one")
    assert.equal(pick("openai/gpt-4.1-mini", { exclude: ["google/gemini-2.5-flash"] }), "google/gemini-2.5-flash-lite")
    assert.equal(pick("openai/gpt-4.1-mini", { exclude: ["google/gemini-2.5-flash", "google/gemini-2.5-flash-lite"] }), "openai/gpt-5-mini", "same provider as a last resort")
    const free = REASONING_MODELS.filter((model) => !model.requiresCredits).map((model) => model.id)
    assert.equal(pick(free[0], { exclude: free }), null, "nothing left")

    const summary = (model, resolvedRate, graded) => ({ surface: "chat", kind: "text", model, resolvedRate, graded })
    const rates = resolvedRates(
        [
            summary("google/gemini-2.5-flash", 0.5, 10),
            summary("google/gemini-2.5-flash-lite", 0.9, 10),
            summary("openai/gpt-5-mini", 1, 2),
            { ...summary("google/gemini-2.5-flash", 1, 10), surface: "compare" },
        ],
        "chat",
        "text",
    )
    assert.deepEqual(plain([...rates.entries()]), [["google/gemini-2.5-flash", 0.5], ["google/gemini-2.5-flash-lite", 0.9]], "too few grades and other surfaces are ignored")
    assert.equal(pick("openai/gpt-4.1-mini", { rates }), "google/gemini-2.5-flash-lite")

    const voice = suggestSwitch(REALTIME_MODELS[0].id, REALTIME_MODELS)
    assert.ok(voice && voice.provider !== REALTIME_MODELS[0].provider, "voice switches to another provider")
})
