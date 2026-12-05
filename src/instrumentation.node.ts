import os from "os"
import { OpenTelemetryIdGenerator } from "@ai-sdk/otel"
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto"
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto"
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http"
import { BatchLogRecordProcessor } from "@opentelemetry/sdk-logs"
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics"
import { registerOTel } from "@vercel/otel"
import { REALTIME_TRACE_IDS_KEY } from "./app/lib/server/realtime-trace"

type OtelRuntimeState = {
    metricReader: PeriodicExportingMetricReader | null
    started: boolean
    shutdownRegistered: boolean
}

const OTEL_STATE_KEY = "__realtimeOtelRuntimeState"

declare global {
    var __realtimeOtelRuntimeState: OtelRuntimeState | undefined
}

function debugLog(...args: unknown[]) {
    if (process.env.OTEL_LOG_LEVEL === "debug") {
        console.log("[otel]", ...args)
    }
}

const runtimeState =
    (globalThis as typeof globalThis & Record<string, OtelRuntimeState | undefined>)[OTEL_STATE_KEY] ||
    ((globalThis as typeof globalThis & Record<string, OtelRuntimeState | undefined>)[OTEL_STATE_KEY] = {
        metricReader: null,
        started: false,
        shutdownRegistered: false,
    })

async function flushMetrics() {
    try {
        await runtimeState.metricReader?.forceFlush()
    } catch (error) {
        console.warn("Warning: error flushing OTel metrics", error)
    }
}

if (!runtimeState.started) {
    // Metrics and logs go only to the OTLP endpoint (Elastic); Vercel's
    // tracing view takes spans only.
    const hasOtlpEndpoint = Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT)
    const metricReader = hasOtlpEndpoint
        ? new PeriodicExportingMetricReader({
              exportIntervalMillis: 60000,
              exporter: new OTLPMetricExporter({ timeoutMillis: 30000 }),
          })
        : null

    // Lets /api/telemetry give realtime voice spans ids derived from the voice
    // session, so turns reported in separate requests join one trace. Only the
    // id generator is replaced; OTEL_TRACES_SAMPLER still controls sampling.
    const realtimeTraceIds = new OpenTelemetryIdGenerator()
    ;(globalThis as Record<string, unknown>)[REALTIME_TRACE_IDS_KEY] = realtimeTraceIds

    // The default "auto" span processors export every span to Vercel's
    // tracing view when deployed on Vercel, and also to the OTLP endpoint
    // (OTEL_EXPORTER_OTLP_*) when one is set, so spans reach both Vercel and
    // Elastic. @vercel/otel flushes spans at the end of each request.
    // Next.js already opens the server span for each request (the one Vercel
    // shows), so HttpInstrumentation only traces outgoing calls; tracing
    // incoming requests too added a duplicate root transaction outside Vercel.
    registerOTel({
        idGenerator: realtimeTraceIds,
        instrumentations: ["auto", new HttpInstrumentation({ disableIncomingRequestInstrumentation: true })],
        logRecordProcessors: hasOtlpEndpoint
            ? [new BatchLogRecordProcessor({ exporter: new OTLPLogExporter({ timeoutMillis: 30000 }) })]
            : [],
        metricReaders: metricReader ? [metricReader] : [],
    })

    runtimeState.metricReader = metricReader
    runtimeState.started = true
    debugLog("OpenTelemetry registered via @vercel/otel")
}

if (!runtimeState.shutdownRegistered) {
    process.on("SIGTERM", async () => {
        await flushMetrics()
        process.exit(128 + os.constants.signals.SIGTERM)
    })

    process.once("beforeExit", async () => {
        await flushMetrics()
    })

    runtimeState.shutdownRegistered = true
}
