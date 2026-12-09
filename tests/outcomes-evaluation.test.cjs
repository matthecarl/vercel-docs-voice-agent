/* global require, Request, Response, console */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const voiceRoutes = load("src/app/lib/voice-routes.ts")
const models = load("src/app/lib/models.ts", { dependencies: { "./voice-routes": voiceRoutes } })
const requestJson = load("src/app/lib/request-json.ts")
const evaluation = load("src/app/lib/evaluation.ts")
const outcomes = load("src/app/lib/outcomes.ts", { dependencies: { zod: require("zod") } })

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

test("spoken non-answers count a docs search that found nothing, not a turn without a search", () => {
    const { looksUnansweredVoice } = outcomes
    assert.equal(looksUnansweredVoice("You can set that in Project Settings.", 0), true, "search found nothing")
    assert.equal(looksUnansweredVoice("I couldn't find that in the Vercel docs. Would you like to talk to a person?", 4), true)
    assert.equal(looksUnansweredVoice("The docs don't cover SAML for Hobby teams.", null), true, "no new search, but says the docs miss it")
    assert.equal(looksUnansweredVoice("Hi! What can I help you with on Vercel today?", null), false, "a greeting without a search")
    assert.equal(looksUnansweredVoice("Add it under Project Settings, Environment Variables.", 3), false)
})

test("spoken misses count the realtime prompt's cues: rephrase, offer a person, nothing listed", () => {
    const { looksUnansweredVoice } = outcomes
    // Live GPT Realtime 2.1 answer to "What's Vercel's office address in Tokyo?" (10 docs found).
    const live =
        "Hey, it’s GPT Realtime 2.1 by OpenAI. I looked in the Vercel documentation, but there’s no office address for Tokyo listed. The closest result is about Tokyo pricing, and that’s not an office location. You can rephrase the question or ask about a specific Vercel feature, and I can help with that."
    assert.equal(looksUnansweredVoice(live, 10), true)
    assert.equal(looksUnansweredVoice("Vercel lists Tokyo only as the hnd1 region. Would you like to talk to a person or send an email to support?", 10), true)
    assert.equal(looksUnansweredVoice("That's not something I can see here. Could you try rephrasing, or name the Vercel feature you mean?", 10), true)
    assert.equal(looksUnansweredVoice("There isn't an office address documented for Tokyo; Tokyo appears as the hnd1 region.", 10), true)
    // Real answers, including ones that state a negative fact from the docs.
    assert.equal(looksUnansweredVoice("Hobby projects are limited to one concurrent build. That's on the Limits page.", 6), false)
    assert.equal(looksUnansweredVoice("SAML single sign-on is not included in the Pro plan; it's an Enterprise feature, per the SAML SSO page.", 6), false)
    assert.equal(looksUnansweredVoice("Tokyo is region hnd1. You can pick it under Project Settings, Functions, Region.", 6), false)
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

// ---- Scoring and aggregation --------------------------------------------------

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
    assert.equal((await post({ ...valid, event: "escalation_offer", value: "frustration" })).status, 204)
    assert.equal((await post({ ...valid, event: "feedback", value: "thank_warmly" })).status, 204)
    assert.equal((await post({ ...valid, event: "switch_offer", value: "wrong_answer" })).status, 204)
    assert.equal((await post({ ...valid, event: "model_switch", value: "google/gemini-2.5-flash" })).status, 204)
    for (const body of [
        { ...valid, value: "amazing" },
        { ...valid, event: "rating", value: "helpful" },
        { ...valid, event: "question", value: "How do I deploy?" },
        { ...valid, event: "escalation_offer", value: "angry" },
        { ...valid, event: "feedback", value: "this is useless" },
        { ...valid, event: "switch_offer", value: "frustration" },
        { ...valid, event: "model_switch", value: "How do I deploy?" },
        { ...valid, sessionId: "a b" },
        { ...valid, surface: "email" },
        { ...valid, model: "x".repeat(101) },
        { ...valid, questions: -1 },
        { ...valid, questions: 1.5 },
    ]) {
        assert.equal((await post(body)).status, 400, JSON.stringify(body))
    }
    assert.equal(spans.length, 8)
    assert.equal(collected.length, 1)
    assert.deepEqual(collected[0].slice(0, 3), ["abc123", "realtime", "resolved"])
    assert.equal(spans[3].options.attributes["zeit.surface"], "compare")
    assert.equal(spans[4].options.attributes["zeit.outcome.value"], "frustration")
    assert.equal(spans[0].name, "zeit.outcome")
    assert.equal(spans[0].options.attributes["zeit.outcome.value"], "great")
    assert.equal(spans[0].options.attributes["gen_ai.conversation.id"], "abc123")
    assert.equal(spans[1].options.attributes["gen_ai.request.model"], undefined)
    assert.ok(logs.every((line) => line.startsWith("[zeit.outcome]")))
})
