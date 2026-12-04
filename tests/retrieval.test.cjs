/* global require, Response, URLSearchParams */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")
const next = { NextResponse: { json: (body, options) => Response.json(body, options) } }
const request = (q) => ({ nextUrl: { searchParams: new URLSearchParams({ q }) }, signal: undefined })

function retrievalFixture({ hits = [], fail, env } = {}) {
    const calls = []
    const response = { timed_out: false, _shards: { failed: 0 }, hits: { hits } }
    const retrieval = load("src/app/lib/server/retrieval.ts", {
        env: env ?? { ELASTICSEARCH_CAPSTONE_URL: "https://example.test", ELASTICSEARCH_CAPSTONE_API_KEY: "test-only" },
        dependencies: {
            "@elastic/elasticsearch": {
                Client: class {
                    async search(body) {
                        calls.push(body)
                        if (fail) throw fail
                        return response
                    }
                },
            },
        },
    })
    const route = load("src/app/api/docs/search/route.ts", {
        dependencies: { "next/server": next, "@/app/lib/server/retrieval": retrieval },
    })
    return { retrieval, route, calls, response }
}

test("every query targets only the shared vercel-docs index with a 70/30 semantic-weighted hybrid", async () => {
    const { retrieval, calls } = retrievalFixture()
    const result = await retrieval.retrieveVercelDocs("preview environment variables")
    assert.equal(calls.length, 1)
    assert.equal(calls[0].index, "vercel-docs")
    assert.equal(result.index, "vercel-docs")
    assert.equal(result.strategy, "hybrid-linear")
    const [semantic, lexical] = calls[0].retriever.linear.retrievers
    assert.equal(semantic.retriever.standard.query.semantic.field, "content_semantic")
    assert.equal(semantic.weight, 0.7)
    assert.deepEqual(Array.from(lexical.retriever.standard.query.multi_match.fields), ["title^3", "description^2", "content"])
    assert.ok(Math.abs(lexical.weight - 0.3) < 1e-9)
    assert.ok([semantic, lexical].every((item) => item.normalizer === "minmax"))
    assert.equal(calls[0].size, retrieval.RETRIEVAL_SIZE)
    assert.ok(!JSON.stringify(calls[0]).match(/search-irs|search-va|search-medicare|"person"|search-labs-blogs/))
})

test("retrieved documents keep rank, title, source URL, and highlighted passages", async () => {
    const { retrieval } = retrievalFixture({
        hits: [
            { _id: "https://vercel.com/docs/environment-variables", _score: 0.9, _source: { title: "Environment variables", url: "https://vercel.com/docs/environment-variables", content: "whole page" }, highlight: { content_semantic: ["Preview environment variables apply to preview deployments."] } },
            { _id: "x", _source: { title: "No highlight", description: "Short description", url: "javascript:alert(1)" } },
        ],
    })
    const { documents } = await retrieval.retrieveVercelDocs("preview env")
    assert.equal(documents[0].rank, 1)
    assert.equal(documents[0].title, "Environment variables")
    assert.equal(documents[0].url, "https://vercel.com/docs/environment-variables")
    assert.deepEqual(Array.from(documents[0].passages), ["Preview environment variables apply to preview deployments."])
    assert.equal(documents[1].rank, 2)
    assert.deepEqual(Array.from(documents[1].passages), ["Short description"])
    assert.equal(documents[1].url, null, "non-HTTPS source URLs are never surfaced as citations")
})

test("invalid search queries never call Elasticsearch", async () => {
    const { route, calls } = retrievalFixture()
    assert.equal((await route.GET(request("  "))).status, 400)
    assert.equal((await route.GET(request("a".repeat(2001)))).status, 400)
    assert.equal(calls.length, 0)
})

test("the search route returns the shared retrieval result", async () => {
    const { route } = retrievalFixture({ hits: [{ _id: "a", _source: { title: "Domains", url: "https://vercel.com/docs/domains" }, highlight: { content_semantic: ["Add a domain"] } }] })
    const response = await route.GET(request("custom domain"))
    assert.equal(response.status, 200)
    assert.match(response.headers.get("cache-control"), /no-store/)
    const body = await response.json()
    assert.equal(body.query, "custom domain")
    assert.equal(body.documents[0].url, "https://vercel.com/docs/domains")
})

test("search failures and timeouts return a sanitized 503", async () => {
    const secret = "ApiKey super-secret"
    const { route } = retrievalFixture({ fail: Object.assign(new Error(secret), { name: "ConnectionError" }) })
    const response = await route.GET(request("domains"))
    assert.equal(response.status, 503)
    assert.ok(!(await response.text()).includes("super-secret"))

    const timedOut = retrievalFixture()
    timedOut.response.timed_out = true
    assert.equal((await timedOut.route.GET(request("domains"))).status, 503)
})

test("missing Elasticsearch configuration fails closed", async () => {
    const { route } = retrievalFixture({ env: {} })
    const response = await route.GET(request("domains"))
    assert.equal(response.status, 503)
})
