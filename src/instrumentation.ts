// OpenTelemetry instrumentation registration for Next.js
// This file is auto-imported by Next.js when instrumentation is enabled

/**
 * Registers OpenTelemetry instrumentation when running in a Node.js environment
 *
 */
export async function register() {
    if (process.env.NEXT_RUNTIME !== "nodejs") {
        return
    }

    // AI SDK calls (streamText, transcribe, generateSpeech) emit GenAI spans
    // through the global OpenTelemetry API. Without a registered SDK, whether
    // NodeSDK below or EDOT via --require, the spans are no-ops.
    // Realtime voice sessions are not covered: they run in the browser and are
    // traced through /api/telemetry instead.
    const [{ registerTelemetry }, { OpenTelemetry }] = await Promise.all([import("ai"), import("@ai-sdk/otel")])
    registerTelemetry(new OpenTelemetry({ usage: true, providerMetadata: true }))

    // Runs in every environment (local dev, preview, production) unless
    // ENABLE_OTEL=false. On Vercel spans go to Vercel's tracing view; spans,
    // logs and metrics also go to OTEL_EXPORTER_OTLP_ENDPOINT when it is set.
    if (process.env.ENABLE_OTEL !== "false" && (process.env.VERCEL === "1" || process.env.OTEL_EXPORTER_OTLP_ENDPOINT)) {
        try {
            await import("./instrumentation.node")
        } catch (error) {
            console.error("Failed to load OpenTelemetry instrumentation:", error)
        }
    }
}
