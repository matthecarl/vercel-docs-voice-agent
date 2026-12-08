/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const voiceRoutes = load("src/app/lib/voice-routes.ts")
const models = load("src/app/lib/models.ts", { dependencies: { "./voice-routes": voiceRoutes } })
const evaluation = load("src/app/lib/evaluation.ts")

function storedJudge(stored) {
    const localStorage = { getItem: (key) => (key in stored ? JSON.stringify(stored[key]) : null) }
    const answers = load("src/app/lib/client/answers.ts", {
        dependencies: { "@/app/lib/evaluation": evaluation, "@/app/lib/models": models, "./history": {}, "./zeit": {} },
        globals: { localStorage },
    })
    return answers.storedJudge()
}

test("Chat and Realtime grade with any judge chosen in Compare, including judge-only models", () => {
    for (const model of models.JUDGE_MODELS) assert.equal(storedJudge({ "zeit.compare.grade": true, "zeit.compare.judge": model.id }), model.id)
    assert.ok(models.JUDGE_MODELS.some((model) => model.id === "anthropic/claude-opus-5.5"), "Claude Opus 5.5 is a judge-only model")
})

test("An unknown judge falls back to the default, and grading is off unless turned on", () => {
    assert.equal(storedJudge({ "zeit.compare.grade": true, "zeit.compare.judge": "unknown/model" }), evaluation.DEFAULT_JUDGE_MODEL)
    assert.equal(storedJudge({ "zeit.compare.grade": true }), evaluation.DEFAULT_JUDGE_MODEL)
    // Each grade is an extra paid model call, so nothing stored means no grading.
    assert.equal(storedJudge({}), null)
    assert.equal(storedJudge({ "zeit.compare.grade": false, "zeit.compare.judge": "anthropic/claude-opus-5.5" }), null)
})
