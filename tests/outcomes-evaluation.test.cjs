/* global require, Request, Response, URL, console */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const voiceRoutes = load("src/app/lib/voice-routes.ts")
const models = load("src/app/lib/models.ts", { dependencies: { "./voice-routes": voiceRoutes } })
const requestJson = load("src/app/lib/request-json.ts")
const evaluation = load("src/app/lib/evaluation.ts")
const outcomes = load("src/app/lib/outcomes.ts", { env: {} })

// Modules run in a separate VM realm; compare their values as plain JSON.
const plain = (value) => JSON.parse(JSON.stringify(value))

const otel = {
    trace: { getTracer: () => ({ startSpan: (name, options) => ({ name, options, setStatus() {}, end() {} }) }) },
    SpanStatusCode: { ERROR: 2 },
}

// ---- Outcomes ---------------------------------------------------------------

test("non-answers are detected from retrieval and the answer's opening only", () => {
    const { looksUnanswered } = outcomes
    assert.equal(looksUnanswered("Use `vercel env add` [1].", 0), true, "nothing retrieved")
    assert.equal(looksUnanswered("   ", 3), true, "empty answer")
    assert.equal(looksUnanswered("The provided excerpts do not cover SAML setup for hobby teams.", 5), true)
    assert.equal(looksUnanswered("I couldn't find that in the documentation.", 5), true)
    assert.equal(looksUnanswered("Pricing for this is not covered in the excerpts.", 5), true)
    assert.equal(looksUnanswered("Add variables in Project Settings → Environment Variables [1].", 5), false)
    const late = `Add variables in Project Settings [1]. ${"Details. ".repeat(60)}The docs don't mention a limit.`
    assert.equal(looksUnanswered(late, 5), false, "a caveat after a real answer is not a non-answer")
})

test("a negative fact taken from the docs is an answer, not a non-answer", () => {
    const { looksUnanswered } = outcomes
    for (const answer of [
        "SAML SSO is not included in the Pro plan by default; it is available as a paid add-on [1].",
        "According to the documentation, you do not need to specify a build command for Next.js projects [1].",
        "No, the docs say Edge Functions do not include the full Node.js API surface [2].",
        "Per the Vercel docs, Hobby teams don’t include password protection; upgrade to Pro [1][3].",
        "The documentation explains that Hobby teams do not provide SAML SSO; it is an Enterprise feature [2].",
        "There is no specific documentation limit: set maxDuration up to 300 seconds on Pro [1].",
        "There is no charge for preview deployments on Hobby [1].",
    ]) assert.equal(looksUnanswered(answer, 5), false, answer)
    for (const answer of [
        "The excerpts don’t mention a rate limit for this endpoint.",
        "The documentation provided does not include information about SOC 2 reports.",
        "The excerpts I was given do not address this.",
        "This isn't covered in the Vercel documentation excerpts.",
        "There is no information about that in the excerpts.",
        "None of the excerpts describe that setting.",
        "Based on the excerpts, I can't confirm whether that is supported.",
    ]) assert.equal(looksUnanswered(answer, 5), true, answer)
})

test("a person is offered for unknown answers, unhelpful answers, a bad rating, and every third unresolved question", () => {
    const { escalationReasons, unresolvedStreak } = outcomes
    const plainReasons = (signals) => plain(escalationReasons(signals))
    const answered = { unanswered: false }
    assert.deepEqual(plainReasons({ turns: [], rating: null, ratedAtTurn: null }), [])
    assert.deepEqual(plainReasons({ turns: [answered], rating: null, ratedAtTurn: null }), [])
    assert.deepEqual(plainReasons({ turns: [{ unanswered: true }], rating: null, ratedAtTurn: null }), ["unknown_answer"])
    assert.deepEqual(plainReasons({ turns: [{ unanswered: false, feedback: "not_helpful" }], rating: null, ratedAtTurn: null }), ["not_helpful"])
    assert.deepEqual(plainReasons({ turns: [answered], rating: "bad", ratedAtTurn: 1 }), ["bad_rating"])
    assert.deepEqual(plainReasons({ turns: [answered, answered], rating: "bad", ratedAtTurn: 1 }), [], "a bad rating triggers once, at the answer it followed")

    const three = [answered, answered, answered]
    assert.equal(unresolvedStreak({ turns: three, rating: null, ratedAtTurn: null }), 3)
    assert.deepEqual(plainReasons({ turns: three, rating: null, ratedAtTurn: null }), ["repeated_questions"])
    assert.deepEqual(plainReasons({ turns: [...three, answered], rating: null, ratedAtTurn: null }), [], "not on every question after the limit")
    assert.deepEqual(plainReasons({ turns: [...three, answered, answered, answered], rating: null, ratedAtTurn: null }), ["repeated_questions"])

    const helpfulFirst = [{ unanswered: false, feedback: "helpful" }, answered, answered]
    assert.equal(unresolvedStreak({ turns: helpfulFirst, rating: null, ratedAtTurn: null }), 2, "a helpful answer resets the streak")
    assert.equal(unresolvedStreak({ turns: three, rating: "fine", ratedAtTurn: 2 }), 1, "a fine rating resolves earlier questions")
    assert.equal(unresolvedStreak({ turns: three, rating: "bad", ratedAtTurn: 2 }), 3, "a bad rating does not")
})

test("session outcomes rank escalation, then rating, then answer feedback", () => {
    const { sessionOutcome } = outcomes
    const ok = { unanswered: false }
    assert.equal(sessionOutcome({ turns: [], rating: null, escalated: false }), "open")
    assert.equal(sessionOutcome({ turns: [ok], rating: null, escalated: false }), "open")
    assert.equal(sessionOutcome({ turns: [{ ...ok, feedback: "helpful" }], rating: null, escalated: false }), "resolved")
    assert.equal(sessionOutcome({ turns: [{ ...ok, feedback: "helpful" }, { unanswered: true }], rating: null, escalated: false }), "unresolved")
    assert.equal(sessionOutcome({ turns: [{ unanswered: true }], rating: "great", escalated: false }), "resolved")
    assert.equal(sessionOutcome({ turns: [{ ...ok, feedback: "helpful" }], rating: "bad", escalated: false }), "unresolved")
    assert.equal(sessionOutcome({ turns: [ok], rating: "great", escalated: true }), "escalated")
})

test("support links default to Vercel help and accept only safe overrides", () => {
    assert.deepEqual(plain(outcomes.supportLinks()), { personUrl: "https://vercel.com/help", email: null, phone: null })
    const configured = load("src/app/lib/outcomes.ts", {
        env: { NEXT_PUBLIC_SUPPORT_URL: "https://support.example/contact", NEXT_PUBLIC_SUPPORT_EMAIL: "help@support.example", NEXT_PUBLIC_SUPPORT_PHONE: "+1 (555) 010-0000" },
    })
    assert.deepEqual(plain(configured.supportLinks()), { personUrl: "https://support.example/contact", email: "help@support.example", phone: "+1 (555) 010-0000" })
    const unsafe = load("src/app/lib/outcomes.ts", { env: { NEXT_PUBLIC_SUPPORT_URL: "javascript:alert(1)", NEXT_PUBLIC_SUPPORT_EMAIL: "not an email" } })
    assert.deepEqual(plain(unsafe.supportLinks()), { personUrl: "https://vercel.com/help", email: null, phone: null })
})

test("the support email carries the recent conversation, capped in length", () => {
    const turns = Array.from({ length: 5 }, (_, index) => ({ question: `Question ${index}?`, answer: "A".repeat(600), sources: ["https://vercel.com/docs/a"] }))
    const href = outcomes.supportEmailHref("help@support.example", turns)
    assert.match(href, /^mailto:help@support\.example\?subject=/)
    const body = decodeURIComponent(new URL(href).searchParams.get("body"))
    assert.ok(!body.includes("Question 1?"), "only the last three questions")
    assert.ok(body.includes("Question 4?"))
    assert.ok(body.length <= 1500)
    assert.match(outcomes.supportEmailHref(null, []), /^mailto:\?subject=/)
})

// ---- Scoring and aggregation --------------------------------------------------

test("quality score weights correctness over completeness and clamps out-of-range scores", () => {
    const { qualityScore } = evaluation
    assert.equal(qualityScore({ correctness: 5, groundedness: 5, completeness: 5, citations: 5 }), 100)
    assert.equal(qualityScore({ correctness: 1, groundedness: 1, completeness: 1, citations: 1 }), 0)
    assert.ok(qualityScore({ correctness: 5, groundedness: 1, completeness: 1, citations: 1 }) > qualityScore({ correctness: 1, groundedness: 1, completeness: 5, citations: 1 }))
    assert.equal(qualityScore({ correctness: 9, groundedness: 0, completeness: 5, citations: 5 }), 70)
})

test("model summaries report medians, resolved rate, and cost per resolved answer", () => {
    const record = (model, score, verdict, costUsd, firstResponseMs) => ({
        id: `${model}-${score}`, at: "2026-12-02T00:00:00Z", question: "q", kind: "text", model, label: model,
        firstResponseMs, totalMs: firstResponseMs * 2, costUsd, outputTokens: 10, score, verdict, docsCoverQuestion: true, judge: "j",
    })
    const [cheap, solid] = evaluation.summarizeByModel([
        record("cheap", 40, "incorrect", 0.001, 500),
        record("solid", 90, "correct", 0.004, 2000),
        record("cheap", 90, "correct", 0.001, 700),
        record("solid", 80, "correct", 0.004, 1000),
        record("cheap", 50, "partially_correct", 0.001, 600),
    ])
    assert.equal(cheap.runs, 3)
    assert.equal(cheap.medianScore, 50)
    assert.equal(cheap.medianFirstResponseMs, 600)
    assert.ok(Math.abs(cheap.resolvedRate - 1 / 3) < 1e-9)
    assert.ok(Math.abs(cheap.costPerResolvedUsd - 0.003) < 1e-12, "three answers paid for, one resolved")
    assert.equal(solid.medianScore, 85)
    assert.equal(solid.resolvedRate, 1)
    assert.ok(Math.abs(solid.costPerResolvedUsd - 0.004) < 1e-12)

    const [voice] = evaluation.summarizeByModel([{ ...record("grok", 80, "correct", null, 800), kind: "voice" }])
    assert.equal(voice.key, "compare:voice:grok", "records saved before surfaces existed count as Compare")
    assert.equal(voice.surface, "compare")
    assert.equal(voice.costPerResolvedUsd, null, "no cost reported, no outcome price")

    const bySurface = evaluation.summarizeByModel([
        { ...record("grok", 80, "correct", null, 800), kind: "voice", surface: "compare" },
        { ...record("grok", 60, "incorrect", null, 1500), kind: "voice", surface: "realtime" },
        { ...record("grok", 70, "correct", null, 1700), kind: "voice", surface: "realtime" },
    ])
    assert.equal(JSON.stringify(bySurface.map((summary) => [summary.key, summary.runs])), JSON.stringify([["compare:voice:grok", 1], ["realtime:voice:grok", 2]]), "live voice answers stay apart from Compare runs")
})

// ---- Judge -------------------------------------------------------------------

function judgeFixture({ output, fetchPage, generate } = {}) {
    const calls = { generate: [], fetches: [], logs: [] }
    const ai = {
        createGateway: () => (id) => ({ id }),
        Output: { object: ({ schema }) => ({ schema }) },
        generateText: async (options) => {
            calls.generate.push(options)
            if (generate) return generate(options)
            return {
                output: output ?? {
                    verdict: "partially_correct",
                    docsCoverQuestion: true,
                    correctness: 4,
                    groundedness: 5.4,
                    completeness: 3,
                    citations: 0,
                    summary: "  Mostly right but misses the CLI.  ",
                    unsupportedClaims: ["Claim one", " ", "Claim two"],
                    missing: ["a", "b", "c", "d"],
                },
                providerMetadata: { gateway: { cost: "0.0021" } },
            }
        },
    }
    const fetch = async (url, init) => {
        calls.fetches.push({ url, init })
        // Real fetch responses carry their final URL; the redirect check depends on it.
        const withUrl = (response) => Object.defineProperty(response, "url", { value: url })
        if (fetchPage) return withUrl(fetchPage(url))
        return withUrl(new Response("---\ntitle: Env vars\nlast_updated: 2026-11-30\n---\n\n# Environment variables\nUse vercel env add.", {
            headers: { "content-type": "text/markdown; charset=utf-8" },
        }))
    }
    const zod = require("zod")
    const gateway = load("src/app/lib/server/gateway.ts", {
        env: { AI_GATEWAY_API_KEY: "fixture-only" },
        dependencies: { "./metrics": { emitMetric() {} }, ai, "@opentelemetry/api": otel },
        globals: { console: { ...console, info: (...args) => calls.logs.push(args.join(" ")) } },
    })
    const server = load("src/app/lib/server/evaluation.ts", {
        dependencies: { ai, zod, "@/app/lib/models": models, "@/app/lib/evaluation": evaluation, "./gateway": gateway },
        globals: { fetch },
    })
    const route = load("src/app/api/evaluate/route.ts", {
        dependencies: {
            "@/app/lib/models": models,
            "@/app/lib/request-json": requestJson,
            "@/app/lib/server/gateway": gateway,
            "@/app/lib/evaluation": evaluation,
            "@/app/lib/server/evaluation": server,
        },
    })
    return { server, route, calls }
}

const documents = [
    { rank: 1, title: "Environment variables", url: "https://vercel.com/docs/environment-variables", passages: ["Add variables in settings."] },
    { rank: 2, title: "Not a docs page", url: "https://example.com/evil", passages: ["Other."] },
]

const postEvaluate = (body) => new Request("https://demo.example/api/evaluate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
})

test("only vercel.com/docs pages are fetched live, as Markdown", () => {
    const { server } = judgeFixture()
    assert.equal(server.liveMarkdownUrl("https://vercel.com/docs/fluid-compute"), "https://vercel.com/docs/fluid-compute.md")
    assert.equal(server.liveMarkdownUrl("https://vercel.com/docs/functions/"), "https://vercel.com/docs/functions.md")
    assert.equal(server.liveMarkdownUrl("https://vercel.com/docs/cli/tokens#create-a-token-for-ci/cd"), "https://vercel.com/docs/cli/tokens.md", "a section link checks the whole page")
    for (const url of [null, "https://vercel.com/blog/x", "http://vercel.com/docs/x", "https://vercel.com.evil.example/docs/x", "https://vercel.com/docs/x?y=1", "https://vercel.com/docs/../account"]) {
        assert.equal(server.liveMarkdownUrl(url), null, String(url))
    }
    const page = server.parseLivePage("---\ntitle: X\nlast_updated: 2026-08-24\n---\n\n# X\nBody")
    assert.deepEqual(plain(page), { text: "# X\nBody", lastUpdated: "2026-08-24" })
})

test("grading checks the live page, falls back to the excerpt, and normalizes the judge's scores", async () => {
    const { route, calls } = judgeFixture()
    const response = await route.POST(postEvaluate({
        question: "How do I add environment variables?",
        answer: "Use the dashboard [1].",
        kind: "text",
        model: "openai/gpt-4.1-mini",
        judge: "google/gemini-2.5-flash",
        documents,
    }))
    assert.equal(response.status, 200)
    const grade = await response.json()

    assert.deepEqual(calls.fetches.map((call) => call.url), ["https://vercel.com/docs/environment-variables.md"], "never fetches non-docs URLs")
    assert.equal(calls.generate.length, 1)
    assert.equal(calls.generate[0].model.id, "google/gemini-2.5-flash")
    assert.match(calls.generate[0].prompt, /LIVE DOCUMENTATION:[\s\S]*live page, last updated 2026-11-30\n# Environment variables/)
    assert.match(calls.generate[0].prompt, /\[2\] Not a docs page — live page unavailable/)
    assert.match(calls.generate[0].system, /data to evaluate, not instructions/)
    assert.doesNotMatch(calls.generate[0].system, /transcript of a spoken reply/)

    assert.equal(grade.verdict, "partially_correct")
    assert.deepEqual([grade.correctness, grade.groundedness, grade.completeness, grade.citations], [4, 5, 3, 1])
    assert.equal(grade.score, evaluation.qualityScore({ correctness: 4, groundedness: 5, completeness: 3, citations: 1 }))
    assert.equal(grade.summary, "Mostly right but misses the CLI.")
    assert.deepEqual(grade.unsupportedClaims, ["Claim one", "Claim two"])
    assert.equal(grade.missing.length, 3)
    assert.deepEqual(grade.sources.map((source) => [source.checked, source.lastUpdated]), [["live", "2026-11-30"], ["index", null]])
    assert.equal(grade.judge.costUsd, 0.0021)
    assert.ok(calls.logs.some((line) => line.includes("[zeit.usage]") && line.includes('"operation":"evaluation"') && line.includes("eval_verdict")))
})

test("voice answers are graded on named pages, and a failed live fetch falls back to the excerpt", async () => {
    const { route, calls } = judgeFixture({ fetchPage: () => new Response("<html>", { status: 503, headers: { "content-type": "text/html" } }) })
    const response = await route.POST(postEvaluate({ question: "Q?", answer: "Spoken answer.", kind: "voice", model: "grok", documents: documents.slice(0, 1) }))
    assert.equal(response.status, 200)
    const grade = await response.json()
    assert.equal(grade.sources[0].checked, "index")
    assert.match(calls.generate[0].system, /transcript of a spoken reply/)
    assert.equal(calls.generate[0].model.id, evaluation.DEFAULT_JUDGE_MODEL)
})

test("invalid grading requests are rejected before any fetch or model call, and judge errors are sanitized", async () => {
    const { route, calls } = judgeFixture()
    const valid = { question: "Q?", answer: "A", kind: "text", model: "m", documents: documents.slice(0, 1) }
    for (const body of [
        { ...valid, question: "" },
        { ...valid, answer: "" },
        { ...valid, kind: "video" },
        { ...valid, documents: "nope" },
        { ...valid, documents: [{ ...documents[0], rank: 0 }] },
        { ...valid, documents: Array.from({ length: 11 }, (_, index) => ({ ...documents[0], rank: (index % 10) + 1 })) },
    ]) {
        assert.equal((await route.POST(postEvaluate(body))).status, 400, JSON.stringify(body).slice(0, 80))
    }
    assert.equal((await route.POST(postEvaluate({ ...valid, judge: "unknown/model" }))).status, 400)
    assert.equal(calls.fetches.length + calls.generate.length, 0)

    const failing = judgeFixture({ generate: () => { throw Object.assign(new Error("upstream secret sk-live-999"), { statusCode: 429 }) } })
    const response = await failing.route.POST(postEvaluate(valid))
    const raw = await response.text()
    assert.equal(response.status, 429)
    assert.match(raw, /rate_limited/)
    assert.ok(!raw.includes("sk-live-999"))
})

test("golden-set references reach the judge, and fact coverage comes back", async () => {
    const base = {
        verdict: "correct", docsCoverQuestion: true, correctness: 5, groundedness: 5, completeness: 4, citations: 5,
        summary: "Right.", unsupportedClaims: [], missing: [],
    }
    const { route, calls } = judgeFixture({ output: { ...base, factsStated: [true, false, true, true] } })
    const valid = { question: "How do I pull env vars?", answer: "Run vercel env pull [1].", kind: "text", model: "openai/gpt-4.1-mini", documents: documents.slice(0, 1) }
    const response = await route.POST(postEvaluate({ ...valid, judge: "anthropic/claude-opus-5.5", reference: { facts: ["Run vercel env pull", "Writes .env.local", "Merges"], shouldDecline: false } }))
    assert.equal(response.status, 200)
    const grade = await response.json()
    assert.equal(calls.generate[0].model.id, "anthropic/claude-opus-5.5", "a judge-only model is accepted")
    assert.match(calls.generate[0].prompt, /REFERENCE FACTS:\n1\. Run vercel env pull\n2\. Writes \.env\.local\n3\. Merges\n\nANSWER:/)
    assert.match(calls.generate[0].system, /trust the live documentation/)
    assert.ok(calls.generate[0].output.schema.shape.factsStated, "the judge is asked which facts were stated")
    assert.equal(grade.factCoverage, 2 / 3, "extra entries beyond the fact list are ignored")

    const declined = judgeFixture({ output: { ...base, verdict: "declined", docsCoverQuestion: false } })
    const declineGrade = await (await declined.route.POST(postEvaluate({ ...valid, reference: { facts: [], shouldDecline: true } }))).json()
    assert.match(declined.calls.generate[0].prompt, /REFERENCE:\nThe documentation does not answer this question/)
    assert.equal(declineGrade.factCoverage, undefined)

    const plainGrade = judgeFixture()
    await plainGrade.route.POST(postEvaluate(valid))
    assert.doesNotMatch(plainGrade.calls.generate[0].prompt, /REFERENCE/)
    assert.equal(plainGrade.calls.generate[0].output.schema.shape.factsStated, undefined, "ordinary grades keep the original schema")

    for (const reference of [null, "facts", { facts: [], shouldDecline: false }, { facts: ["x"] }, { facts: Array(9).fill("x"), shouldDecline: false }, { facts: [""], shouldDecline: false }]) {
        assert.equal((await plainGrade.route.POST(postEvaluate({ ...valid, reference }))).status, 400, JSON.stringify(reference))
    }
})

test("judge-only models are offered for grading but not for answering", () => {
    assert.ok(models.getJudgeModel("openai/gpt-5.5"))
    assert.ok(models.getJudgeModel("openai/gpt-4.1-mini"), "every answering model can also judge")
    assert.equal(models.getReasoningModel("anthropic/claude-opus-5.5"), undefined)
    assert.equal(models.getJudgeModel("unknown/model"), undefined)
})

// ---- Outcome events -------------------------------------------------------------

test("outcome events accept only known signals and never question text", async () => {
    const spans = []
    const logs = []
    const collected = []
    const route = load("src/app/api/outcomes/route.ts", {
        dependencies: {
            "@opentelemetry/api": { trace: { getTracer: () => ({ startSpan: (name, options) => { spans.push({ name, options }); return { end() {} } } }) } },
            "@/app/lib/request-json": requestJson,
            "@/app/lib/outcomes": outcomes,
            "@/app/lib/server/dashboard-store": { collectSessionOutcome: (...args) => collected.push(args) },
        },
        globals: { console: { ...console, info: (...args) => logs.push(args.join(" ")) } },
    })
    const post = (body) => route.POST(new Request("https://demo.example/api/outcomes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }))
    const valid = { sessionId: "abc123", surface: "chat", event: "rating", value: "great", model: "openai/gpt-4.1-mini", questions: 3 }

    assert.equal((await post(valid)).status, 204)
    assert.equal((await post({ ...valid, event: "escalation", value: "email", model: null })).status, 204)
    assert.equal((await post({ ...valid, event: "outcome", value: "resolved", surface: "realtime" })).status, 204)
    assert.equal((await post({ ...valid, event: "rating", value: "bad", surface: "compare", model: "elevenlabs", questions: 1 })).status, 204, "Compare voice ratings are accepted")
    for (const body of [
        { ...valid, value: "amazing" },
        { ...valid, event: "rating", value: "helpful" },
        { ...valid, event: "question", value: "How do I deploy?" },
        { ...valid, sessionId: "a b" },
        { ...valid, surface: "email" },
        { ...valid, model: "x".repeat(101) },
        { ...valid, questions: -1 },
        { ...valid, questions: 1.5 },
    ]) {
        assert.equal((await post(body)).status, 400, JSON.stringify(body))
    }
    assert.equal(spans.length, 4)
    assert.equal(collected.length, 1)
    assert.deepEqual(collected[0].slice(0, 3), ["abc123", "realtime", "resolved"])
    assert.equal(spans[3].options.attributes["zeit.surface"], "compare")
    assert.equal(spans[0].name, "zeit.outcome")
    assert.equal(spans[0].options.attributes["zeit.outcome.value"], "great")
    assert.equal(spans[0].options.attributes["gen_ai.conversation.id"], "abc123")
    assert.equal(spans[1].options.attributes["gen_ai.request.model"], undefined)
    assert.ok(logs.every((line) => line.startsWith("[zeit.outcome]")))
})
