import { createGateway } from "ai"
import { trace, SpanStatusCode, type Attributes } from "@opentelemetry/api"

// All model invocation goes through Vercel AI Gateway. Credentials stay on
// the server: an AI Gateway API key when configured, otherwise the realtime
// Gateway key, otherwise the deployment's Vercel OIDC token.
export function getGateway() {
    const apiKey = process.env.AI_GATEWAY_API_KEY?.trim() || process.env.AI_GATEWAY_REALTIME_API_KEY?.trim() || undefined
    return createGateway(apiKey ? { apiKey } : {})
}

export interface ModelFailure {
    code: "rate_limited" | "unauthorized" | "plan_restricted" | "model_unavailable" | "timeout" | "bad_request" | "upstream_error"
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

/** Map Gateway and provider errors to a safe, user-facing description. Never forwards upstream bodies. */
export function describeModelError(error: unknown, label: string): ModelFailure {
    const status = numberProp(error, "statusCode") ?? numberProp(error, "status")
    const name = error instanceof Error ? error.name : ""
    const type = error && typeof error === "object" && "type" in error ? String((error as { type: unknown }).type) : ""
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
}

/** Extract cost and routing details AI Gateway attaches as provider metadata. */
export function readGatewayMetadata(metadata: unknown): GatewayCost {
    const gateway = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>).gateway : undefined
    if (!gateway || typeof gateway !== "object") return {}
    const record = gateway as Record<string, unknown>
    const cost = Number(record.cost)
    const routing = record.routing && typeof record.routing === "object" ? (record.routing as Record<string, unknown>) : {}
    const provider = routing.finalProvider ?? routing.resolvedProvider
    return {
        ...(Number.isFinite(cost) && { costUsd: cost }),
        ...(typeof record.generationId === "string" && { generationId: record.generationId }),
        ...(typeof provider === "string" && { resolvedProvider: provider }),
    }
}

const CAPTURE_FULL_CONTENT = process.env.TELEMETRY_CAPTURE_FULL_CONTENT === "true"

type ModelOperation = "chat" | "transcription" | "speech" | "evaluation"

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

/**
 * Structured usage log line (Vercel runtime logs) plus a `zeit.*` summary span.
 * The AI SDK spans omit Gateway cost unless full content capture is on, so this
 * span keeps cost, error class, and latency in traces regardless of content capture.
 */
export function recordModelUsage(event: {
    operation: ModelOperation
    model: string
    ok: boolean
    latencyMs: number
    attributes?: Record<string, string | number | boolean | undefined>
}) {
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
    console.info("[zeit.usage]", JSON.stringify({ ...event, at: new Date().toISOString() }))
}
