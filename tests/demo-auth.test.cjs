/* global require, Buffer */
const test = require("node:test")
const assert = require("node:assert/strict")
const crypto = require("node:crypto")
const next = require("next/server")
const { unstable_doesMiddlewareMatch } = require("next/experimental/testing/server")
const load = require("./helpers/load-typescript.cjs")

const password = "test-only-strong-password:with-colon"
const authorization = (value = `demo:${password}`) => `Basic ${Buffer.from(value).toString("base64")}`
const request = (path = "/", headers = {}, method = "GET") =>
    new next.NextRequest(`https://demo.example${path}`, { headers, method })
const access = (env) => load("src/app/lib/demo-access.ts", { env, dependencies: { "node:crypto": crypto }, globals: { Buffer } })
const gate = (env = { DEMO_PASSWORD: password }) =>
    load("src/proxy.ts", { env, dependencies: { "next/server": next, "@/app/lib/demo-access": access(env) } })

function assertPrivate(response) {
    assert.match(response.headers.get("cache-control"), /private.*no-store/)
    assert.equal(response.headers.get("vercel-cdn-cache-control"), "no-store")
    assert.equal(response.headers.get("cdn-cache-control"), "no-store")
}

test("demo gate fails closed when password is absent, empty, whitespace, or weak", () => {
    for (const value of [undefined, "", " ".repeat(32), "short-password"]) {
        const response = gate({ DEMO_PASSWORD: value }).proxy(request("/api/session", {}, "POST"))
        assert.equal(response.status, 503)
        assertPrivate(response)
        assert.equal(response.headers.get("x-middleware-next"), null)
    }
})

test("missing, malformed, incorrect credentials cannot access pages or APIs", () => {
    const { proxy } = gate()
    for (const value of ["", "Bearer anything", "Basic !!!", "Basic ", authorization("demo:wrong"), authorization(`admin:${password}`), authorization(`demo:${password}extra`)]) {
        for (const path of ["/", "/api/session", "/api/docs/search?q=test", "/api/chat"]) {
            const response = proxy(request(path, { authorization: value }))
            assert.equal(response.status, 401)
            assert.match(response.headers.get("www-authenticate"), /^Basic realm="Zeit Docs demo"/)
            assertPrivate(response)
        }
    }
})

test("cached browser credentials cannot be used for cross-origin API GETs or writes", () => {
    const { proxy } = gate()
    for (const method of ["GET", "POST", "OPTIONS"]) {
        for (const extra of [{ origin: "https://attacker.example" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }]) {
            const response = proxy(request("/api/session", { authorization: authorization(), ...extra }, method))
            assert.equal(response.status, 403)
            assert.equal(response.headers.get("x-middleware-next"), null)
            assertPrivate(response)
        }
    }
})

test("preflight and internal-looking headers do not bypass credential checking", () => {
    const response = gate().proxy(request("/api/session", { "x-middleware-subrequest": "proxy:proxy:proxy:proxy:proxy", "x-middleware-prefetch": "1", "x-nextjs-data": "1" }, "OPTIONS"))
    assert.equal(response.status, 401)
})

test("the Next matcher protects pages, API, data, public, and dotted paths", () => {
    const { config } = gate()
    for (const url of ["/", "/api/session", "/api/chat", "/api/voice/speech", "/api/docs/search?q=test", "/_next/data/build/index.json", "/arrow.svg", "/private.json", "/error-test", "/.well-known/anything"]) {
        assert.equal(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url }), true, url)
    }
    // The eve agent's routes check demo access in agent/channels/eve.ts with the same helper.
    for (const url of ["/eve/v1/session", "/eve/v1/health"]) {
        assert.equal(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url }), false, url)
    }
})

test("only an explicit false disables the gate; absent or mistyped flags stay protected", () => {
    for (const value of [undefined, "true", "False", "0", ""]) {
        assert.equal(gate({ DEMO_PASSWORD_ENABLED: value }).proxy(request()).status, 503)
    }
    const { proxy } = gate({ DEMO_PASSWORD_ENABLED: "false" })
    for (const path of ["/", "/api/docs/search?q=test", "/_next/static/chunks/app.js"]) {
        const response = proxy(request(path))
        assert.equal(response.headers.get("x-middleware-next"), "1")
        assert.equal(response.headers.get("www-authenticate"), null)
        assertPrivate(response)
    }
})

test("voice token minting, email, and telemetry require demo access even when the general gate is disabled", () => {
    const { proxy } = gate({ DEMO_PASSWORD: password, DEMO_PASSWORD_ENABLED: "false" })
    const unconfigured = gate({ DEMO_PASSWORD_ENABLED: "false" }).proxy
    for (const path of ["/api/session", "/api/session/", "/api/session/gateway?agent=elevenlabs", "/api/chat", "/api/chat/", "/api/evaluate", "/api/outcomes", "/api/feedback", "/api/tone", "/api/voice/transcribe", "/api/voice/speech", "/api/telemetry", "/api/telemetry/"]) {
        assert.equal(unconfigured(request(path, {}, "POST")).status, 503)
        assert.equal(proxy(request(path, {}, "POST")).status, 401)
        assert.equal(proxy(request(path, { authorization: authorization(), origin: "https://other.example" }, "POST")).status, 403)
        const allowed = proxy(request(path, { authorization: authorization(), origin: "https://demo.example" }, "POST"))
        assert.equal(allowed.headers.get("x-middleware-next"), "1")
        assert.equal(allowed.headers.get("x-middleware-request-authorization"), null)
        assertPrivate(allowed)
    }
})


test("access bypass is ignored for mistyped values", () => {
    for (const value of ["1", "TRUE", "yes", ""]) {
        assert.equal(gate({ DEMO_ACCESS_BYPASS: value, DEMO_PASSWORD: password }).proxy(request("/api/session", {}, "POST")).status, 401)
    }
})
