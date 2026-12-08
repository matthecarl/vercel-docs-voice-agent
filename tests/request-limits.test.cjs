/* global require, Request, Response, ReadableStream */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const requestBody = load("src/app/lib/request-body.ts")
const voiceRoutes = load("src/app/lib/voice-routes.ts")

// A streamed body has no Content-Length, so only the bounded reader can stop it.
function streamedPost(url, contentType, bytes) {
    const request = new Request(url, {
        method: "POST",
        headers: { "content-type": contentType },
        body: new ReadableStream({
            start(controller) {
                controller.enqueue(new Uint8Array(bytes))
                controller.close()
            },
        }),
        duplex: "half",
    })
    assert.equal(request.headers.get("content-length"), null)
    return request
}

test("telemetry rejects an oversized streamed body before JSON parsing", async () => {
    const recorded = []
    const route = load("src/app/api/telemetry/route.ts", {
        dependencies: {
            "@/app/lib/telemetry-safety": { sanitizeTelemetry: (value) => value },
            "@/app/lib/server/realtime-trace": {
                REALTIME_TRACE_EVENTS: new Set(),
                getRealtimeTraceIds: () => ({}),
                parseRealtimeTrace: () => ({ error: "unused" }),
                recordRealtimeSession: () => recorded.push("session"),
                recordRealtimeTurn: () => recorded.push("turn"),
            },
            "@/app/lib/voice-routes": voiceRoutes,
            "@/app/lib/server/client-metrics": { APP_METRICS_EVENT: "app_metrics", appMetricsSchema: { safeParse: () => ({ success: false }) }, recordAppMetrics: () => recorded.push("metrics") },
            "@/app/lib/server/metrics": { emitMetric: () => recorded.push("metric") },
            "node:crypto": require("node:crypto"),
            "@/app/lib/request-body": requestBody,
            "next/server": { NextResponse: { json: (body, options) => Response.json(body, options) } },
            zod: require("zod"),
            "@opentelemetry/api": { trace: { getTracer: () => ({}) } },
        },
    })
    const response = await route.POST(streamedPost("https://example.test/api/telemetry", "application/json", 250_001))
    assert.equal(response.status, 413)
    assert.deepEqual(recorded, [])
})

test("transcription rejects an oversized streamed recording before multipart parsing", async () => {
    const calls = []
    const route = load("src/app/api/voice/transcribe/route.ts", {
        dependencies: {
            ai: { transcribe: async (options) => calls.push(options) },
            "@/app/lib/models": load("src/app/lib/models.ts", { dependencies: { "./voice-routes": voiceRoutes } }),
            "@/app/lib/request-body": requestBody,
            "@/app/lib/server/gateway": {
                describeModelError: () => ({ code: "upstream_error", message: "unused", status: 502 }),
                getGateway: () => ({ transcriptionModel: (id) => ({ id }) }),
                modelTelemetry: () => ({}),
                readGatewayMetadata: () => ({}),
                recordModelUsage: () => calls.push("usage"),
            },
        },
    })
    const response = await route.POST(streamedPost("https://demo.example/api/voice/transcribe", "multipart/form-data; boundary=fixture", 8 * 1024 * 1024 + 64_001))
    assert.equal(response.status, 413)
    assert.deepEqual(calls, [])
})
