/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")
const { sanitizeTelemetry } = load("src/app/lib/telemetry-safety.ts")

test("telemetry sanitization applies to every dotted segment and redacts gateway tokens", () => {
    const fields = {
        "gen_ai.transcript.full": "private fixture",
        "gateway.token.value": "another private fixture",
        detail: "token vcst_fixtureDemoKey123",
    }
    assert.deepEqual(JSON.parse(JSON.stringify(sanitizeTelemetry(fields))), { detail: "token [redacted]" })
    assert.deepEqual(JSON.parse(JSON.stringify(sanitizeTelemetry(fields, true))), {
        "gen_ai.transcript.full": "private fixture",
        detail: "token [redacted]",
    })
})

