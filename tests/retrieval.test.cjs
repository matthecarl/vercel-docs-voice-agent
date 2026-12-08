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
    const cache = new Map()
    const cacheWrites = []
    const functions = {
        getCache: () => ({
            get: async (key) => cache.get(key) ?? null,
            set: async (key, value, options) => {
                cacheWrites.push(options)
                cache.set(key, value)
            },
        }),
        waitUntil: (promise) => cacheWrites.push(promise),
    }
    const retrievalCache = load("src/app/lib/server/retrieval-cache.ts", {
        dependencies: {
            "@vercel/functions": functions,
            "./metrics": { emitMetric: (name, value, tags) => metrics.push({ name, value, ...tags }) },
            "./retrieval": retrieval,
        },
    })
    const route = load("src/app/api/docs/search/route.ts", {
        dependencies: { "next/server": next, "@/app/lib/server/retrieval": retrieval, "@/app/lib/server/retrieval-cache": retrievalCache },
    })
    const settle = () => Promise.all(cacheWrites.filter((item) => item instanceof Promise))
    return { retrieval, retrievalCache, route, calls, response, metrics, cache, cacheWrites, settle }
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

test("repeated searches reuse the Runtime Cache instead of Elasticsearch", async () => {
    const hit = { _id: "https://vercel.com/docs/domains", _score: 1, _source: { title: "Domains", url: "https://vercel.com/docs/domains", content: "Add a domain." } }
    const { route, calls, cache, cacheWrites, settle, metrics } = retrievalFixture({ hits: [hit] })
    const first = await route.GET(request("Custom  domains"))
    await settle()
    assert.equal(first.headers.get("X-Retrieval-Cache"), "miss")
    assert.equal(cache.size, 1)
    assert.ok(cacheWrites.some((options) => options?.ttl === 3600 && options.tags.includes("vercel-docs")))

    const second = await route.GET(request("custom domains"))
    assert.equal(second.headers.get("X-Retrieval-Cache"), "hit")
    assert.equal(calls.length, 1, "the second lookup is served from cache")
    const body = await second.json()
    assert.equal(body.query, "custom domains", "the cached result reports the caller's own query")
    assert.equal(body.documents[0].title, "Domains")
    assert.equal(body.cached, undefined, "the route reports cache state in a header, not the body")
    assert.deepEqual(metrics.filter(({ name }) => name === "retrieval.cache_hit_rate").map(({ value }) => value), [0, 1])
})

test("noCache always reaches Elasticsearch and leaves the cache alone", async () => {
    const hit = { _id: "https://vercel.com/docs/domains", _score: 1, _source: { title: "Domains", url: "https://vercel.com/docs/domains", content: "Add a domain." } }
    const { retrievalCache, calls, cache, settle } = retrievalFixture({ hits: [hit] })
    await retrievalCache.cachedRetrieveVercelDocs("domains")
    await settle()
    const fresh = await retrievalCache.cachedRetrieveVercelDocs("domains", { noCache: true })
    assert.equal(fresh.cached, false)
    assert.equal(calls.length, 2)
    assert.equal(cache.size, 1)
    assert.equal((await retrievalCache.cachedRetrieveVercelDocs("domains")).cached, true)
    assert.equal(calls.length, 2)
})

test("failed and empty searches are not cached", async () => {
    const empty = retrievalFixture()
    await empty.route.GET(request("nothing matches"))
    await empty.settle()
    assert.equal(empty.cache.size, 0)

    const failed = retrievalFixture({ fail: Object.assign(new Error("down"), { name: "ConnectionError" }) })
    assert.equal((await failed.route.GET(request("domains"))).status, 503)
    await failed.settle()
    assert.equal(failed.cache.size, 0)
})
