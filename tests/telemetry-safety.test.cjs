/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const { sanitizeTelemetry } = load("src/app/lib/telemetry-safety.ts")
const plain = (value) => JSON.parse(JSON.stringify(value))

test("telemetry redacts credentials at any depth and makes transcript capture opt-in", () => {
    const value = {
        totalTokens: 100,
        content: "private transcript",
        "gen_ai.transcript.full": "private fixture",
        "gateway.token.value": "another private fixture",
        detail: "token vcst_fixtureDemoKey123",
        raw: {
            client_secret: { value: "key" },
            Authorization: "Bearer test",
            token_usage: { input_tokens: 5 },
            message: "secret conversation",
            status: "uses sk-abcdefghijklmno",
        },
    }
    const sanitized = plain(sanitizeTelemetry(value))
    assert.equal(sanitized.content, undefined)
    assert.equal(sanitized["gen_ai.transcript.full"], undefined)
    assert.equal(sanitized["gateway.token.value"], undefined, "every dotted segment is checked")
    assert.equal(sanitized.detail, "token [redacted]", "Gateway realtime tokens are redacted inside text")
    assert.equal(sanitized.raw.client_secret, undefined)
    assert.equal(sanitized.raw.Authorization, undefined)
    assert.equal(sanitized.raw.message, undefined)
    assert.equal(sanitized.raw.token_usage.input_tokens, 5)
    assert.equal(sanitized.raw.status, "uses [redacted]")

    const full = plain(sanitizeTelemetry(value, true))
    assert.equal(full.content, "private transcript")
    assert.equal(full["gen_ai.transcript.full"], "private fixture")
    assert.equal(full["gateway.token.value"], undefined, "credentials stay out even with full capture")
    assert.equal(full.raw.client_secret, undefined)
})
