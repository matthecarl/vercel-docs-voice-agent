/* global require, Request */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const registry = load("src/app/lib/voice-routes.ts")
const url = "https://demo.example/api/session/gateway"
const gatewaySocket = (model) => `wss://ai-gateway.vercel.sh/v4/ai/realtime-model?ai-model-id=${encodeURIComponent(model)}`
const makeRequest = (query, body) => new Request(`${url}${query}`, {
    method: "POST",
    ...(body && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
})

const fixtures = {
    elevenlabs: ["elevenlabs/eleven-realtime-v1-max", "ElevenLabs"],
    gemini: ["google/gemini-3.8-live", "Google"],
    grok: ["spacexai/grok-voice-3.0", "xAI"],
    openai: ["openai/gpt-realtime-2.1", "OpenAI"],
}

function gatewayRoute(getToken, options = {}) {
    return load("src/app/api/session/gateway/route.ts", {
        env: options.env ?? { AI_GATEWAY_REALTIME_API_KEY: "fixture-only-realtime-key" },
        dependencies: {
            ai: { createGateway: (config) => {
                options.onCreate?.(config)
                return { experimental_realtime: { getToken } }
            } },
            "@/app/lib/voice-routes": registry,
        },
    })
}

test("Gateway route mints a model-bound short-lived token for each approved agent", async () => {
    for (const [agent, [model, provider]] of Object.entries(fixtures)) {
        const minted = { token: "vcst_fixture", url: gatewaySocket(model), expiresAt: 1_900_000_000 }
        const route = gatewayRoute(async (options) => {
            assert.equal(options.model, model)
            assert.equal(options.expiresAfterSeconds, 60)
            return { ...minted, apiKey: "synthetic server credential" }
        })
        const response = await route.POST(makeRequest(`?agent=${agent}`, { model: "unapproved/model" }))
        assert.equal(response.status, 200)
        assert.match(response.headers.get("cache-control"), /private.*no-store/)
        assert.deepEqual(await response.json(), { ...minted, agent, model, provider })
    }
})

test("invalid agents, duplicate selectors, and query-level model overrides are rejected before minting", async () => {
    const route = gatewayRoute(() => assert.fail("invalid request touched AI Gateway"))
    for (const query of ["", "?agent=openai-direct", "?agent=unknown", "?agent=__proto__", "?agent=elevenlabs&agent=gemini", "?agent=elevenlabs&model=unapproved/model"]) {
        assert.equal((await route.POST(makeRequest(query))).status, 400)
    }
})

test("invalid or mismatched token responses fail closed without exposing raw credentials", async () => {
    const matchingUrl = gatewaySocket(fixtures.elevenlabs[0])
    const expected = { token: "vcst_fixture", url: matchingUrl }
    for (const invalid of [
        { ...expected, token: "synthetic project credential" },
        { ...expected, url: matchingUrl.replace("ai-gateway.vercel.sh", "unknown.example") },
        { ...expected, url: matchingUrl.replace("wss:", "ws:") },
        { ...expected, url: gatewaySocket(fixtures.gemini[0]) },
    ]) {
        const response = await gatewayRoute(async () => invalid).POST(makeRequest("?agent=elevenlabs"))
        assert.equal(response.status, 502)
        assert.deepEqual(Object.keys(await response.json()), ["error"])
    }
    const route = gatewayRoute(async () => {
        throw Object.assign(new Error("synthetic server credential"), { statusCode: 403 })
    })
    const denied = await route.POST(makeRequest("?agent=elevenlabs"))
    assert.equal(denied.status, 503)
    assert.doesNotMatch(await denied.text(), /synthetic server credential/)
})

test("the Realtime tab starts on the direct WebRTC route", () => {
    const route = registry.getVoiceRoute(registry.DEFAULT_VOICE_PROFILE)
    assert.equal(registry.DEFAULT_VOICE_PROFILE, "openai-direct")
    assert.equal(route.transport, "direct")
    assert.equal(route.label, "GPT Realtime 2.1 mini (direct WebRTC)")
})
