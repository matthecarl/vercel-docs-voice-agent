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
const gate = (env = { DEMO_PASSWORD: password }) =>
    load("src/proxy.ts", { env, dependencies: { "node:crypto": crypto, "next/server": next } })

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

test("valid credentials proceed without forwarding the demo password to handlers", () => {
    const response = gate().proxy(request("/api/session", { authorization: authorization(), "x-request-id": "test-request", origin: "https://demo.example", "sec-fetch-site": "same-origin" }, "POST"))
    assert.equal(response.headers.get("x-middleware-next"), "1")
    assert.equal(response.headers.get("x-middleware-request-authorization"), null)
    assert.ok(!response.headers.get("x-middleware-override-headers").split(",").includes("authorization"))
    assert.equal(response.headers.get("x-middleware-request-x-request-id"), "test-request")
    assertPrivate(response)
    assert.ok(!JSON.stringify([...response.headers]).includes(password))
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
})

test("the Next matcher skips hashed build assets, image optimization, and metadata files", () => {
    const { config } = gate()
    for (const url of ["/_next/static/chunks/app.js", "/_next/static/media/font.woff2", "/_next/image?url=%2Fimage.png&w=100&q=75", "/favicon.ico", "/robots.txt"]) {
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

test("disabled password gate still blocks cross-origin API requests", () => {
    const { proxy } = gate({ DEMO_PASSWORD_ENABLED: "false" })
    for (const method of ["GET", "POST", "OPTIONS"]) {
        for (const headers of [{ origin: "https://attacker.example" }, { "sec-fetch-site": "cross-site" }]) {
            const response = proxy(request("/api/docs/search?q=test", headers, method))
            assert.equal(response.status, 403)
            assert.equal(response.headers.get("x-middleware-next"), null)
            assertPrivate(response)
        }
    }
    assert.equal(proxy(request("/api/docs/search?q=test", { origin: "https://demo.example" })).headers.get("x-middleware-next"), "1")
})

test("paid model calls require demo access when the general password gate is disabled", () => {
    const { proxy } = gate({ DEMO_PASSWORD: password, DEMO_PASSWORD_ENABLED: "false" })
    for (const method of ["GET", "POST"]) {
        assert.equal(proxy(request("/api/chat", {}, method)).status, 401)
        assert.equal(proxy(request("/api/chat", { authorization: authorization(), origin: "https://other.example" }, method)).status, 403)
        assert.equal(proxy(request("/api/chat", { authorization: authorization() }, method)).headers.get("x-middleware-next"), "1")
    }
})

test("voice token minting, email, and telemetry require demo access even when the general gate is disabled", () => {
    const { proxy } = gate({ DEMO_PASSWORD: password, DEMO_PASSWORD_ENABLED: "false" })
    const unconfigured = gate({ DEMO_PASSWORD_ENABLED: "false" }).proxy
    for (const path of ["/api/session", "/api/session/", "/api/session/gateway?agent=elevenlabs", "/api/chat", "/api/chat/", "/api/evaluate", "/api/outcomes", "/api/voice/transcribe", "/api/voice/speech", "/api/telemetry", "/api/telemetry/"]) {
        assert.equal(unconfigured(request(path, {}, "POST")).status, 503)
        assert.equal(proxy(request(path, {}, "POST")).status, 401)
        assert.equal(proxy(request(path, { authorization: authorization(), origin: "https://other.example" }, "POST")).status, 403)
        const allowed = proxy(request(path, { authorization: authorization(), origin: "https://demo.example" }, "POST"))
        assert.equal(allowed.headers.get("x-middleware-next"), "1")
        assert.equal(allowed.headers.get("x-middleware-request-authorization"), null)
        assertPrivate(allowed)
    }
})

test("disabled password gate strips cached Authorization credentials before handlers", () => {
    const response = gate({ DEMO_PASSWORD_ENABLED: "false" }).proxy(request("/api/docs/search?q=test", { authorization: authorization(), "x-request-id": "disabled-gate-check" }))
    assert.equal(response.headers.get("x-middleware-next"), "1")
    assert.equal(response.headers.get("x-middleware-request-authorization"), null)
    assert.ok(!response.headers.get("x-middleware-override-headers").split(",").includes("authorization"))
    assert.equal(response.headers.get("x-middleware-request-x-request-id"), "disabled-gate-check")
    assert.ok(!JSON.stringify([...response.headers]).includes(password))
})

test("access bypass skips the demo login in every environment", () => {
    for (const env of [
        { DEMO_ACCESS_BYPASS: "true" },
        { DEMO_ACCESS_BYPASS: "true", VERCEL_ENV: "preview", DEMO_PASSWORD: password },
        { DEMO_ACCESS_BYPASS: "true", VERCEL_ENV: "production", DEMO_PASSWORD: password },
    ]) {
        const { proxy } = gate(env)
        for (const path of ["/", "/api/session", "/api/session/gateway?agent=elevenlabs", "/api/chat", "/api/telemetry"]) {
            const response = proxy(request(path, { origin: "https://demo.example" }, "POST"))
            assert.equal(response.headers.get("x-middleware-next"), "1", path)
            assert.equal(response.headers.get("www-authenticate"), null)
            assertPrivate(response)
        }
        assert.equal(proxy(request("/api/session", { origin: "https://attacker.example" }, "POST")).status, 403)
    }
})

test("access bypass is ignored for mistyped values", () => {
    for (const value of ["1", "TRUE", "yes", ""]) {
        assert.equal(gate({ DEMO_ACCESS_BYPASS: value, DEMO_PASSWORD: password }).proxy(request("/api/session", {}, "POST")).status, 401)
    }
})

test("background telemetry denies unauthenticated requests without a browser sign-in challenge", () => {
    const { proxy } = gate({ DEMO_PASSWORD: password, DEMO_PASSWORD_ENABLED: "false" })
    const response = proxy(request("/api/telemetry", { origin: "https://demo.example" }, "POST"))
    assert.equal(response.status, 401)
    assert.equal(response.headers.get("www-authenticate"), null)
    assert.equal(proxy(request("/api/outcomes", { origin: "https://demo.example" }, "POST")).headers.get("www-authenticate"), null)
    assert.match(proxy(request("/api/session", {}, "POST")).headers.get("www-authenticate"), /^Basic/)
    assertPrivate(response)
})
