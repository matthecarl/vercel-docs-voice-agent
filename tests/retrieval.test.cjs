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
    const route = load("src/app/api/docs/search/route.ts", {
        dependencies: { "next/server": next, "@/app/lib/server/retrieval": retrieval },
    })
    return { retrieval, route, calls, response, metrics }
}

test("every query targets only the shared vercel-docs index with a 70/30 semantic-weighted hybrid", async () => {
    const { retrieval, calls, metrics } = retrievalFixture()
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
    assert.equal(metrics.find(({ name }) => name === "retrieval.search_took_ms").value, 1)
    assert.ok(metrics.find(({ name }) => name === "retrieval.search_overhead_ms").value >= 0)
    assert.equal(metrics.find(({ name }) => name === "retrieval.empty_context_rate").value, 1)
    assert.equal(metrics.find(({ name }) => name === "retrieval.error_rate").value, 0)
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
    assert.equal(timedOut.metrics.find(({ name }) => name === "retrieval.error_rate").value, 1)
    assert.equal(timedOut.metrics.find(({ name }) => name === "retrieval.duration_ms").outcome, "search_timeout")
    assert.ok(!timedOut.metrics.some(({ name }) => name === "retrieval.empty_context_rate"))
})

test("missing Elasticsearch configuration fails closed", async () => {
    const { route } = retrievalFixture({ env: {} })
    const response = await route.GET(request("domains"))
    assert.equal(response.status, 503)
})
