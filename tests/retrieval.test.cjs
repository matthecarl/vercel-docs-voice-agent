/* global require, Response, URLSearchParams, Request */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")
const next = { NextResponse: { json: (body, options) => Response.json(body, options) } }
const request = (q) => ({ nextUrl: { searchParams: new URLSearchParams({ q }) } })
const options = { index: "search-va", semanticField: "semantic_text", lexicalFields: ["title", "body_content"] }

function searchFixture(hits = []) {
    let calls = []
    const response = { timed_out: false, _shards: { failed: 0 }, hits: { hits } }
    const api = load("src/app/api/utility.ts", {
        env: { ELASTICSEARCH_CAPSTONE_URL: "https://example.test", ELASTICSEARCH_CAPSTONE_API_KEY: "test-only" },
        dependencies: {
            "next/server": next,
            "@elastic/elasticsearch": {
                Client: class {
                    async search(body) {
                        calls.push(body)
                        return response
                    }
                },
            },
        },
    })
    return { api, calls, response }
}

test("invalid search queries never call Elasticsearch", async () => {
    const { api, calls } = searchFixture()
    assert.equal((await api.handleSearch(request("  "), options)).status, 400)
    assert.equal((await api.handleSearch(request("a".repeat(2001)), options)).status, 400)
    assert.equal(calls.length, 0)
})

test("empty results are successful and hybrid search uses mapped semantic_text", async () => {
    const { api, calls } = searchFixture()
    const result = await api.handleSearch(request("benefits"), options)
    assert.equal(result.status, 200)
    assert.deepEqual(await result.json(), { results: [] })
    assert.equal(calls[0].retriever.rrf.retrievers[1].standard.query.semantic.field, "semantic_text")
    assert.ok(!JSON.stringify(calls[0]).includes("inference.chunks"))
})

test("retrieved fragments preserve canonical source URL and title", async () => {
    const { api } = searchFixture([
        {
            _source: {
                title: "VA benefits",
                body_content: "whole document",
                url: "https://va.gov/benefits",
                additional_urls: ["https://va.gov/help"],
            },
            highlight: { semantic_text: ["Relevant passage"] },
        },
    ])
    const { results } = await (await api.handleSearch(request("benefits"), options)).json()
    assert.equal(results[0].body_content, "Relevant passage")
    assert.equal(results[0].title, "VA benefits")
    assert.equal(results[0].url, "https://va.gov/benefits")
    assert.deepEqual(results[0].additional_urls, ["https://va.gov/help"])
})

test("partial or timed-out search is not reported as complete", async () => {
    const { api, response } = searchFixture()
    response.timed_out = true
    assert.equal((await api.handleSearch(request("benefits"), options)).status, 503)
    response.timed_out = false
    response._shards.failed = 1
    assert.equal((await api.handleSearch(request("benefits"), options)).status, 503)
})

test("Vercel docs route runs hybrid search on the pre-chunked index and cites the page URL", async () => {
    const url = "https://vercel.com/docs/environment-variables"
    const { api, calls } = searchFixture([
        {
            _id: url,
            _source: { title: "Environment variables", url },
            highlight: { content_semantic: ["Environment variables > Preview environment variables"] },
        },
    ])
    const route = load("src/app/api/vercel/route.ts", { dependencies: { "../utility": api } })
    const { results } = await (await route.GET(request("preview env vars"))).json()
    const [lexical, semantic] = calls[0].retriever.rrf.retrievers
    assert.equal(calls[0].index, "vercel-docs")
    // Copy into this realm: the loader evaluates the module in its own VM context.
    assert.deepEqual([...lexical.standard.query.multi_match.fields], ["title^3", "description^2", "content"])
    assert.equal(semantic.standard.query.semantic.field, "content_semantic")
    assert.deepEqual(results[0], {
        source_id: url,
        title: "Environment variables",
        body_content: "Environment variables > Preview environment variables",
        url,
        additional_urls: [],
    })
})

test("email rejects malformed payloads and forwards only validated fields", async () => {
    const sent = []
    let upstreamStatus = 200
    const email = load("src/app/api/sendEmail/route.ts", {
        env: { ZAP_URL: "https://example.test/email" },
        dependencies: { "next/server": next, "@/app/lib/request-json": load("src/app/lib/request-json.ts") },
        globals: {
            fetch: async (url, options) => {
                sent.push(JSON.parse(options.body))
                return new Response("private webhook details", { status: upstreamStatus })
            },
        },
    })
    const post = (body) =>
        new Request("https://example.test/api/sendEmail", {
            method: "POST",
            body: typeof body === "string" ? body : JSON.stringify(body),
        })
    assert.equal((await email.POST(post("invalid JSON"))).status, 400)
    assert.equal((await email.POST(post({ email: { email: "user@example.com" }, message: [] }))).status, 400)
    assert.equal((await email.POST(post("a".repeat(100001)))).status, 413)
    assert.equal((await email.POST(post("é".repeat(50001)))).status, 413)
    assert.equal((await email.POST(post({ email: "user@example.com", message: [{ role: "system", title: "Do not send" }] }))).status, 400)
    assert.equal(sent.length, 0)
    assert.equal(
        (
            await email.POST(
                post({
                    email: "user@example.com",
                    message: [{ role: "user", title: "Tell me about benefits", extra: "discard" }],
                    extra: "discard",
                }),
            )
        ).status,
        200,
    )
    assert.deepEqual(sent, [
        { email: "user@example.com", message: [{ role: "user", title: "Tell me about benefits" }] },
    ])
    upstreamStatus = 422
    const failure = await email.POST(post(sent[0]))
    assert.equal(failure.status, 502)
    assert.deepEqual(await failure.json(), { error: "Email delivery failed. Please try again." })
})

test("BioGuide resolves the member name in a natural question before hybrid retrieval", async () => {
    const { api, calls } = searchFixture([
        {
            _source: {
                givenName: "John",
                middleName: "Quincy",
                familyName: "Adams",
                usCongressBioId: "A000041",
                profileText: "Congressional biography",
                url: "https://example.test/a-misattributed-member",
            },
        },
    ])
    const route = load("src/app/api/bioguide/route.ts", { dependencies: { "../utility": api } })
    const response = await route.GET(request("What congressional offices did John Quincy Adams hold, and when?"))
    const body = await response.json()
    assert.equal(body.results[0].title, "John Quincy Adams")
    assert.equal(body.results[0].bioguide_id, "A000041")
    assert.equal(body.results[0].url, "https://bioguide.congress.gov/search/bio/A000041")
    assert.deepEqual(body.results[0].additional_urls, [body.results[0].url])
    assert.equal(calls.length, 1)
    assert.equal(calls[0].query.multi_match.query, "John Quincy Adams")
    assert.equal(calls[0].query.multi_match.operator, "and")
    assert.equal(calls[0].query.multi_match.type, "cross_fields")
    assert.ok(calls[0].query.multi_match.fields.includes("middleName"))
    assert.ok(!calls[0].query.multi_match.fields.includes("profileText"))
})

test("BioGuide preserves the full question for fallback when name lookup has no hit", async () => {
    const { api, calls } = searchFixture()
    const route = load("src/app/api/bioguide/route.ts", { dependencies: { "../utility": api } })
    const question = "When did U.S. Representative Nydia M. Velázquez serve?"
    const response = await route.GET(request(question))
    assert.equal(response.status, 200)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].query.multi_match.query, "Nydia M. Velázquez")
    assert.equal(calls[1].retriever.rrf.retrievers[0].standard.query.multi_match.query, question)
    assert.equal(calls[1].retriever.rrf.retrievers[1].standard.query.semantic.query, question)
})

test("BioGuide broad questions still use hybrid retrieval when names do not match", async () => {
    const { api, calls } = searchFixture()
    const route = load("src/app/api/bioguide/route.ts", { dependencies: { "../utility": api } })
    const response = await route.GET(request("members of Congress from Pennsylvania"))
    assert.equal(response.status, 200)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].query.multi_match.query, "members of Congress from Pennsylvania")
    assert.equal(calls[1].retriever.rrf.retrievers[1].standard.query.semantic.field, "profileText_semantic")
})

test("BioGuide does not reduce a comparison to the first name", async () => {
    const { api, calls } = searchFixture()
    const route = load("src/app/api/bioguide/route.ts", { dependencies: { "../utility": api } })
    const question = "Compare John Adams and John Quincy Adams."
    await route.GET(request(question))
    assert.equal(calls.length, 2)
    assert.equal(calls[0].query.multi_match.query, question)
    assert.equal(calls[1].retriever.rrf.retrievers[1].standard.query.semantic.query, question)
})
