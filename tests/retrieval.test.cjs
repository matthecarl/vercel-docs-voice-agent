/* global require, Response, URLSearchParams */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")
const next = { NextResponse: { json: (body, options) => Response.json(body, options) } }
const request = (q) => ({ nextUrl: { searchParams: new URLSearchParams({ q }) }, signal: undefined })

function retrievalFixture({ hits = [], fail, env } = {}) {
    const calls = []
    const metrics = []
    const response = { took: 1, timed_out: false, _shards: { failed: 0 }, hits: { hits } }
    const searchEnv = env ?? { ELASTICSEARCH_CAPSTONE_URL: "https://example.test", ELASTICSEARCH_CAPSTONE_API_KEY: "test-only" }
    const elasticsearch = {
        Client: class {
            async search(body) {
                calls.push(body)
                if (fail) throw fail
                return response
            }
        },
    }
    const retrieval = load("src/app/lib/server/retrieval.ts", {
        env: searchEnv,
        dependencies: {
            "./elasticsearch": load("src/app/lib/server/elasticsearch.ts", { env: searchEnv, dependencies: { "@elastic/elasticsearch": elasticsearch } }),
            "./metrics": load("src/app/lib/server/metrics.ts", {
                dependencies: { "@vercel/functions": { metric: (name, value, tags) => metrics.push({ name, value, ...tags }) }, "./dashboard-store": { collectDashboardMetric() {} } },
            }),
        },
    })
    const route = load("src/app/api/docs/search/route.ts", {
        dependencies: { "next/server": next, "@/app/lib/server/retrieval": retrieval },
    })
    return { retrieval, route, calls, response, metrics }
}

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

test("search failures and timeouts return a sanitized 503", async () => {
    const secret = "ApiKey super-secret"
    const { route } = retrievalFixture({ fail: Object.assign(new Error(secret), { name: "ConnectionError" }) })
    const response = await route.GET(request("domains"))
    assert.equal(response.status, 503)
    assert.ok(!(await response.text()).includes("super-secret"))

    const timedOut = retrievalFixture()
    timedOut.response.timed_out = true
    assert.equal((await timedOut.route.GET(request("domains"))).status, 503)
    assert.equal(timedOut.metrics.find(({ name }) => name === "retrieval.error_rate").value, 1)
    assert.equal(timedOut.metrics.find(({ name }) => name === "retrieval.duration_ms").outcome, "search_timeout")
    assert.ok(!timedOut.metrics.some(({ name }) => name === "retrieval.empty_context_rate"))
})

