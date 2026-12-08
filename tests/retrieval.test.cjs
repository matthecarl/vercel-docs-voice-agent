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
    const retrieval = load("src/app/lib/server/retrieval.ts", {
        env: env ?? { ELASTICSEARCH_CAPSTONE_URL: "https://example.test", ELASTICSEARCH_CAPSTONE_API_KEY: "test-only" },
        dependencies: {
            "./metrics": load("src/app/lib/server/metrics.ts", {
                dependencies: { "@vercel/functions": { metric: (name, value, tags) => metrics.push({ name, value, ...tags }) }, "./dashboard-store": { collectDashboardMetric() {} } },
            }),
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

const SECTION_PAGE = [
    "# Tokens",
    "Intro before any section.",
    "## Token scoping levels",
    "Full Account, Team, or Project.",
    "## Project-scoped access token",
    "### Prerequisites",
    "- A Vercel account.",
    "```md",
    "## Not a heading inside a code block",
    "```",
    "## Dashboard",
    "### Options",
    "#### TypeScript",
    "Tab content.",
    "## CLI",
    "### Options",
    "### Create a token for CI/CD",
    "### Review a token's use (last used)?",
    "### `vercel.json` file",
    "### `addDomain(domain: string)`",
].join("\n")
const PAGE = "https://vercel.com/docs/accounts/access-tokens"

test("citations link to the H2 or H3 section of the top passage, with Vercel's heading ids", () => {
    const { retrieval } = retrievalFixture()
    const link = (headingLine, url = PAGE, content = SECTION_PAGE) => retrieval.sectionUrl(url, "Tokens", content, `${headingLine}\nBody text.`)
    assert.equal(link("Tokens > Token scoping levels"), `${PAGE}#token-scoping-levels`)
    assert.equal(link("Tokens > Project-scoped access token > Prerequisites"), `${PAGE}#prerequisites`)
    // H4s are mostly code-tab labels without an id, so the link stops at the H3 above.
    assert.equal(link("Tokens > Dashboard > Options > TypeScript"), `${PAGE}#options`)
    // A repeated id takes its parent heading's id in front.
    assert.equal(link("Tokens > CLI > Options"), `${PAGE}#cli-options`)
    // Vercel keeps / ' . and : in ids and drops ? ( ) and backticks.
    assert.equal(link("Tokens > CLI > Create a token for CI/CD"), `${PAGE}#create-a-token-for-ci/cd`)
    assert.equal(link("Tokens > CLI > Review a token's use (last used)?"), `${PAGE}#review-a-token's-use-last-used`)
    assert.equal(link("Tokens > CLI > `vercel.json` file"), `${PAGE}#vercel.json-file`)
    assert.equal(link("Tokens > CLI > `addDomain(domain: string)`"), `${PAGE}#adddomaindomain:-string`)
    // No section, a heading inside a code block, an unknown path, no page text, or a REST API page: the page URL.
    assert.equal(link("Tokens"), PAGE)
    assert.equal(link("Tokens > Not a heading inside a code block"), PAGE)
    assert.equal(link("Tokens > Token scoping"), PAGE)
    assert.equal(link("Tokens > Token scoping levels", PAGE, null), PAGE)
    const api = "https://vercel.com/docs/rest-api/deployments/create-a-new-deployment"
    assert.equal(link("Tokens > Token scoping levels", api), api)
})

test("retrieved documents carry the section link while the id stays the page URL", async () => {
    const { retrieval } = retrievalFixture({
        hits: [{ _id: PAGE, _score: 1, _source: { title: "Tokens", url: PAGE, content: SECTION_PAGE }, highlight: { content_semantic: ["Tokens > Project-scoped access token > Prerequisites\nA Vercel account.", "Tokens > Token scoping levels\nThree levels."] } }],
    })
    const [doc] = (await retrieval.retrieveVercelDocs("token for one project")).documents
    assert.equal(doc.url, `${PAGE}#prerequisites`, "links the top-scoring passage's section")
    assert.equal(doc.id, PAGE)
    assert.equal(doc.title, "Tokens")
})

test("invalid search queries never call Elasticsearch", async () => {
    const { route, calls } = retrievalFixture()
    assert.equal((await route.GET(request("  "))).status, 400)
    assert.equal((await route.GET(request("a".repeat(2001)))).status, 400)
    assert.equal(calls.length, 0)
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

test("missing Elasticsearch configuration fails closed", async () => {
    const { route } = retrievalFixture({ env: {} })
    const response = await route.GET(request("domains"))
    assert.equal(response.status, 503)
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
