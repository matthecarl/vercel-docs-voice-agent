/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const voiceRoutes = load("src/app/lib/voice-routes.ts")
const models = load("src/app/lib/models.ts", { dependencies: { "./voice-routes": voiceRoutes } })
const outcomes = load("src/app/lib/outcomes.ts", { dependencies: { zod: require("zod") } })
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

test("the suggestion follows the golden-set ranking, skips tried models, and lets enough Results grades reorder it", () => {
    const { suggestSwitch, resolvedRates, SWITCH_PREFERENCE } = modelSwitch
    const { REASONING_MODELS, REALTIME_MODELS } = models
    const pick = (current, options) => suggestSwitch(current, REASONING_MODELS, options)?.id ?? null

    assert.ok(SWITCH_PREFERENCE.every((id) => REASONING_MODELS.some((model) => model.id === id)), "every ranked model is registered")
    assert.equal(pick("openai/gpt-4.1-mini"), "anthropic/claude-haiku-5.5")
    assert.equal(pick("google/gemini-2.5-flash"), "anthropic/claude-haiku-5.5")
    assert.equal(pick("anthropic/claude-haiku-5.5"), "openai/gpt-5-mini")
    assert.equal(pick("openai/gpt-4.1-mini", { exclude: ["anthropic/claude-haiku-5.5"] }), "openai/gpt-5-mini")
    assert.equal(pick("openai/gpt-4.1-mini", { exclude: ["anthropic/claude-haiku-5.5", "openai/gpt-5-mini"] }), "google/gemini-3.5-flash")
    const ranked = SWITCH_PREFERENCE.slice(0, 3)
    assert.equal(pick("openai/gpt-4.1-mini", { exclude: ranked }), "openai/gpt-5.4-mini", "ranked models come before unranked ones")
    assert.equal(pick(REASONING_MODELS[0].id, { exclude: REASONING_MODELS.map((model) => model.id) }), null, "nothing left")

    const summary = (model, resolvedRate, graded) => ({ surface: "chat", kind: "text", model, resolvedRate, graded })
    const rates = resolvedRates(
        [
            summary("google/gemini-3.5-flash", 0.95, 12),
            summary("openai/gpt-5-mini", 1, 4),
            { ...summary("anthropic/claude-haiku-5.5", 1, 20), surface: "compare" },
        ],
        "chat",
        "text",
    )
    assert.deepEqual(plain([...rates.entries()]), [["google/gemini-3.5-flash", 0.95]], "too few grades and other surfaces are ignored")
    assert.equal(pick("openai/gpt-4.1-mini", { rates }), "google/gemini-3.5-flash", "enough live grades outrank the golden set")

    const voice = suggestSwitch(REALTIME_MODELS[0].id, REALTIME_MODELS)
    assert.equal(voice?.id, REALTIME_MODELS[1].id, "unranked voice models follow list order")
})
