/* global require, __dirname */
const test = require("node:test")
const assert = require("node:assert/strict")
const path = require("node:path")
const { pathToFileURL } = require("node:url")

const lib = () => import(pathToFileURL(path.resolve(__dirname, "../scripts/eval-lib.mjs")).href)

test("WER counts word substitutions, insertions, and deletions, ignoring case and punctuation", async () => {
    const { words, wordDistance } = await lib()
    assert.deepEqual(words("FUNCTION_INVOCATION_TIMEOUT, isn't it?"), ["function", "invocation", "timeout", "isn't", "it"])
    assert.equal(wordDistance(words("run vercel env pull"), words("Run Vercel env pull.")), 0)
    assert.equal(wordDistance(words("run vercel env pull"), words("run versel env pull")), 1, "substitution")
    assert.equal(wordDistance(words("run vercel env pull"), words("run vercel pull")), 1, "deletion")
    assert.equal(wordDistance(words("run vercel env pull"), words("please run vercel env pull")), 1, "insertion")
})

test("term recall needs whole terms in order", async () => {
    const { termRecall } = await lib()
    assert.equal(termRecall(["vercel env pull", "Next.js"], "How do I run Vercel env pull in Next JS?"), 1)
    assert.equal(termRecall(["vercel env pull", "OIDC"], "run vercel envy pull with OIDC"), 0.5)
    assert.equal(termRecall(["oidc"], "oidcx"), 0, "no partial-word matches")
    assert.equal(termRecall([], "anything"), null)
})

test("WER is pooled over reference words per model, and failed transcriptions are counted apart", async () => {
    const { summarizeWer } = await lib()
    const samples = [
        { model: "a", voice: "v1", reference: "one two three four", hypothesis: "one two three four", terms: ["two three"], latencyMs: 100 },
        { model: "a", voice: "v2", reference: "five six", hypothesis: "five sex", terms: ["six"], latencyMs: 300 },
        { model: "b", voice: "v1", reference: "one two three four", hypothesis: "", error: "transcribe: HTTP 500" },
        { model: "b", voice: "v1", reference: "five six", hypothesis: "five six" },
    ]
    const { models, byVoice, worst } = summarizeWer(samples)
    const a = models.find((row) => row.model === "a")
    assert.equal(a.wer, 1 / 6, "1 error over 6 reference words, not the mean of per-utterance rates")
    assert.equal(a.exactMatchRate, 0.5)
    assert.equal(a.termRecall, 0.5)
    assert.equal(a.medianLatencyMs, 200)
    const b = models.find((row) => row.model === "b")
    assert.deepEqual([b.wer, b.samples, b.errors], [0, 2, 1])
    assert.equal(models[0].model, "b", "sorted best first")
    assert.equal(byVoice.length, 3)
    assert.deepEqual(worst.map((row) => [row.model, row.hypothesis]), [["a", "five sex"]])
})

test("golden summaries score declines, fact coverage, retrieval, and judge agreement", async () => {
    const { retrievalHit, summarizeGolden } = await lib()
    assert.equal(retrievalHit(["https://vercel.com/docs/cli/env"], [{ url: "https://vercel.com/docs/cli/env#pull" }]), true, "section links count")
    assert.equal(retrievalHit(["https://vercel.com/docs/cli/env"], [{ url: "https://vercel.com/docs/cli" }]), false)
    assert.equal(retrievalHit([], []), null, "out-of-scope questions have no expected page")

    const grade = (verdict, score, factCoverage = null) => ({ verdict, score, factCoverage, costUsd: 0.01 })
    const rows = [
        { id: "a", category: "fact", shouldDecline: false, model: "m", retrievalHit: true, grades: { j1: grade("correct", 90, 1), j2: grade("correct", 80, 0.5) } },
        { id: "b", category: "fact", shouldDecline: false, model: "m", retrievalHit: false, grades: { j1: grade("declined", 40, 0), j2: grade("incorrect", 20, 0) } },
        { id: "c", category: "out-of-scope", shouldDecline: true, model: "m", retrievalHit: null, grades: { j1: grade("declined", 100), j2: { error: "HTTP 403" } } },
    ]
    const { summary, byCategory, agreement } = summarizeGolden(rows, ["j1", "j2"])
    const j1 = summary.find((row) => row.judge === "j1")
    assert.equal(j1.graded, 3)
    assert.equal(j1.correctRate, 2 / 3, "a correct decline counts as correct")
    assert.equal(j1.declineAccuracy, 1)
    assert.equal(j1.falseDeclineRate, 0.5)
    assert.equal(j1.factCoverage, 0.5)
    assert.equal(j1.retrievalHitRate, 0.5)
    assert.equal(j1.meanScore, 230 / 3)
    const j2 = summary.find((row) => row.judge === "j2")
    assert.deepEqual([j2.graded, j2.errors, j2.declineAccuracy], [2, 1, null])
    assert.equal(byCategory.find((row) => row.judge === "j1" && row.category === "fact").meanScore, 65)
    assert.equal(agreement.length, 1)
    assert.equal(agreement[0].compared, 2, "only answers both judges graded")
    assert.equal(agreement[0].verdictAgreement, 0.5)
    assert.equal(agreement[0].meanScoreGap, 15)
    assert.deepEqual(agreement[0].disagreements, [{ id: "b", verdicts: ["declined", "incorrect"] }])
})

test("app URLs must be HTTPS or localhost and carry no credentials", async () => {
    const { appBaseUrl } = await lib()
    assert.equal(appBaseUrl("http://localhost:3000").host, "localhost:3000")
    assert.equal(appBaseUrl("https://zeit.example").host, "zeit.example")
    for (const url of ["http://zeit.example", "https://user:pw@zeit.example", "ftp://localhost"]) assert.throws(() => appBaseUrl(url), /HTTPS/, url)
})

test("golden and WER datasets are well formed", () => {
    const golden = require("../scripts/answer-golden.json")
    const ids = new Set()
    for (const item of golden) {
        assert.ok(!ids.has(item.id), `duplicate id ${item.id}`)
        ids.add(item.id)
        assert.ok(item.question && item.category, item.id)
        if (item.shouldDecline) assert.deepEqual([item.facts.length, item.expectedPages.length], [0, 0], item.id)
        else {
            assert.ok(item.facts.length >= 1 && item.facts.length <= 8, item.id)
            assert.ok(item.expectedPages.every((url) => url.startsWith("https://vercel.com/docs/")), item.id)
        }
    }
    assert.ok(golden.filter((item) => item.shouldDecline).length >= 3, "includes questions the docs do not answer")
    const references = require("../scripts/voice-wer-references.json")
    for (const reference of references) {
        assert.ok(reference.id && reference.text && Array.isArray(reference.terms), reference.id)
        assert.doesNotMatch(reference.text, /\d/, `${reference.id}: numerals are not normalized, spell them out`)
    }
})
