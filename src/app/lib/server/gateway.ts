import { createGateway } from "ai"
import { trace, SpanStatusCode, type Attributes } from "@opentelemetry/api"
import { emitMetric } from "./metrics"

// All model invocation goes through Vercel AI Gateway. Credentials stay on
// the server: an AI Gateway API key when configured, otherwise the realtime
// Gateway key, otherwise the deployment's Vercel OIDC token.
export function getGateway() {
    const apiKey = process.env.AI_GATEWAY_API_KEY?.trim() || process.env.AI_GATEWAY_REALTIME_API_KEY?.trim() || undefined
    return createGateway(apiKey ? { apiKey } : {})
}

export interface ModelFailure {
    code: "rate_limited" | "unauthorized" | "plan_restricted" | "model_unavailable" | "timeout" | "cancelled" | "bad_request" | "upstream_error" | "empty_output"
    message: string
    status: number
}

function numberProp(value: unknown, key: string): number | undefined {
    if (!value || typeof value !== "object" || !(key in value)) return undefined
    const raw = (value as Record<string, unknown>)[key]
    return typeof raw === "number" ? raw : undefined
}

function upstreamErrorType(error: unknown): string | undefined {
    const cause = error && typeof error === "object" && "cause" in error ? (error as { cause: unknown }).cause : undefined
    const data = cause && typeof cause === "object" && "data" in cause ? (cause as { data: unknown }).data : undefined
    const inner = data && typeof data === "object" && "error" in data ? (data as { error: unknown }).error : undefined
    return inner && typeof inner === "object" && "type" in inner ? String((inner as { type: unknown }).type) : undefined
}

/**
 * Map Gateway and provider errors to a safe, user-facing description. Never forwards upstream bodies.
 * Pass the request's signal so a client disconnect is reported as cancelled, not as a model timeout.
 */
export function describeModelError(error: unknown, label: string, requestSignal?: AbortSignal): ModelFailure {
    const status = numberProp(error, "statusCode") ?? numberProp(error, "status")
    const name = error instanceof Error ? error.name : ""
    const type = error && typeof error === "object" && "type" in error ? String((error as { type: unknown }).type) : ""
    if (name === "AI_NoContentGeneratedError") {
        return { code: "empty_output", message: `${label} did not return an answer.`, status: 502 }
    }
    if (requestSignal?.aborted) {
        // 499: the client closed the request before the model finished.
        return { code: "cancelled", message: `${label} request was cancelled.`, status: 499 }
    }
    if (name === "AbortError" || name === "TimeoutError") {
        return { code: "timeout", message: `${label} did not respond in time.`, status: 504 }
    }
    if (status === 403 && upstreamErrorType(error) === "no_providers_available") {
        // The Gateway account's plan (for example free tier) does not include this model.
        return { code: "plan_restricted", message: `${label} is not available on this AI Gateway plan. Add AI Gateway credits or choose another model.`, status: 503 }
    }
    if (status === 429 || type === "rate_limit_exceeded") {
        return { code: "rate_limited", message: `${label} is rate limited right now. Try again shortly.`, status: 429 }
    }
    if (status === 401 || status === 403 || type === "authentication_error") {
        return { code: "unauthorized", message: "AI Gateway did not authorize this request. Check the server's AI Gateway credentials.", status: 503 }
    }
    if (status === 404 || type === "model_not_found" || name === "GatewayModelNotFoundError" || name === "AI_NoSuchModelError") {
        return { code: "model_unavailable", message: `${label} is not available through AI Gateway right now.`, status: 503 }
    }
    if (status === 400 || name === "AI_UnsupportedFunctionalityError" || name === "GatewayInvalidRequestError") {
        return { code: "bad_request", message: `${label} rejected the request for this capability.`, status: 502 }
    }
    return { code: "upstream_error", message: `${label} is temporarily unavailable.`, status: 502 }
}

export interface GatewayCost {
    costUsd?: number
    generationId?: string
    resolvedProvider?: string
    fallback?: boolean
}

/** Extract cost and routing details AI Gateway attaches as provider metadata. */
export function readGatewayMetadata(metadata: unknown): GatewayCost {
    const gateway = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>).gateway : undefined
    if (!gateway || typeof gateway !== "object") return {}
    const record = gateway as Record<string, unknown>
    // Gateway sends cost as a number or a numeric string. A missing or null cost is unknown, not $0.
    const cost = typeof record.cost === "number" || (typeof record.cost === "string" && record.cost.trim()) ? Number(record.cost) : NaN
    const routing = record.routing && typeof record.routing === "object" ? (record.routing as Record<string, unknown>) : {}
    const provider = routing.finalProvider ?? routing.resolvedProvider
    const models = Array.isArray(routing.modelAttempts) ? routing.modelAttempts : []
    const modelAttempts = numberProp(routing, "modelAttemptCount") ?? models.length
    const providerAttempts = numberProp(routing, "totalProviderAttemptCount") ??
        models.reduce((total, model) => total + (numberProp(model, "providerAttemptCount") ??
            (Array.isArray(model?.providerAttempts) ? model.providerAttempts.length : 0)), 0)
    return {
        ...((modelAttempts > 0 || providerAttempts > 0) && { fallback: modelAttempts > 1 || providerAttempts > 1 }),
        ...(Number.isFinite(cost) && cost >= 0 && { costUsd: cost }),
        ...(typeof record.generationId === "string" && { generationId: record.generationId }),
        ...(typeof provider === "string" && { resolvedProvider: provider }),
    }
}

const CAPTURE_FULL_CONTENT = process.env.TELEMETRY_CAPTURE_FULL_CONTENT === "true"

/** True when telemetry may record prompt, transcript, and feedback text (TELEMETRY_CAPTURE_FULL_CONTENT=true). */
export const capturesFullContent = () => CAPTURE_FULL_CONTENT

type ModelOperation = "chat" | "transcription" | "speech" | "evaluation" | "tone"

/**
 * Per-call AI SDK telemetry options for the @ai-sdk/otel integration
 * registered in src/instrumentation.ts. Prompts, transcripts, and spoken text
 * are recorded only when TELEMETRY_CAPTURE_FULL_CONTENT=true. The side of an
 * audio call that holds no text stays on: speech output is audio size and
 * format, transcription input is audio size and media type.
 */
export function modelTelemetry(operation: ModelOperation) {
    return {
        functionId: `zeit.${operation}`,
        recordInputs: CAPTURE_FULL_CONTENT || operation === "transcription",
        recordOutputs: CAPTURE_FULL_CONTENT || operation === "speech",
    }
}

const tracer = trace.getTracer("zeit-docs-gateway")

type ModelUsage = {
    operation: ModelOperation
    model: string
    ok: boolean
    cancelled?: boolean
    providerMetadata?: unknown
    latencyMs: number
    attributes?: Record<string, string | number | boolean | undefined>
}

export function recordGatewayMetrics(event: ModelUsage) {
    const routing = readGatewayMetadata(event.providerMetadata)
    const outcome = event.cancelled ? "cancelled" : event.ok ? "success" : "error"
    const tags = {
        operation: event.operation,
        model: event.model,
        provider: routing.resolvedProvider ?? "unknown",
        outcome,
        ...(typeof event.attributes?.error_code === "string" && { error_code: event.attributes.error_code }),
        ...(typeof event.attributes?.partial === "boolean" && { partial: String(event.attributes.partial) }),
    }
    emitMetric("gateway.duration_ms", event.latencyMs, tags)
    if (!event.cancelled) emitMetric("gateway.error_rate", Number(!event.ok), tags)
    if (routing.fallback !== undefined) emitMetric("gateway.fallback_rate", Number(routing.fallback), tags)
    if (typeof event.attributes?.ttft_ms === "number") emitMetric("gateway.ttft_ms", event.attributes.ttft_ms, tags)
    if (event.operation === "transcription") {
        emitMetric("voice.stt_ms", event.latencyMs, tags)
        const seconds = event.attributes?.audio_seconds
        if (event.ok && typeof seconds === "number" && seconds > 0) {
            emitMetric("voice.stt_realtime_factor", event.latencyMs / (seconds * 1000), tags)
        }
    }
    if (event.operation === "speech") emitMetric("voice.tts_ms", event.latencyMs, tags)
}

/**
 * Structured usage log line (Vercel runtime logs) plus a `zeit.*` summary span.
 * The AI SDK spans omit Gateway cost unless full content capture is on, so this
 * span keeps cost, error class, and latency in traces regardless of content capture.
 */
export function recordModelUsage(event: ModelUsage) {
    if (event.operation !== "evaluation") recordGatewayMetrics(event)
    const attributes: Attributes = {
        "gen_ai.operation.name": event.operation,
        "gen_ai.request.model": event.model,
        "gen_ai.system": event.model.split("/")[0],
        "zeit.latency_ms": event.latencyMs,
    }
    for (const [key, value] of Object.entries(event.attributes ?? {})) {
        if (value !== undefined) attributes[`zeit.${key}`] = value
    }
    const span = tracer.startSpan(`zeit.${event.operation}`, { attributes })
    if (!event.ok) span.setStatus({ code: SpanStatusCode.ERROR })
    span.end()
    console.info("[zeit.usage]", JSON.stringify({ ...event, providerMetadata: undefined, at: new Date().toISOString() }))
}
