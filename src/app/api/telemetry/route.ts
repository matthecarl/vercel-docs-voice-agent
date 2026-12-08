import { sanitizeTelemetry } from "@/app/lib/telemetry-safety"
import {
    REALTIME_TRACE_EVENTS,
    getRealtimeTraceIds,
    parseRealtimeTrace,
    recordRealtimeSession,
    recordRealtimeTurn,
} from "@/app/lib/server/realtime-trace"
import { VOICE_ROUTES, type VoiceProfileId } from "@/app/lib/voice-routes"
import { APP_METRICS_EVENT, appMetricsSchema, recordAppMetrics } from "@/app/lib/server/client-metrics"
import { emitMetric, type EmitMetric } from "@/app/lib/server/metrics"
import { createHash, timingSafeEqual } from "node:crypto"
import { readBoundedBody, RequestBodyTooLargeError } from "@/app/lib/request-body"
import { NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import {
    trace,
    context,
    propagation,
    SpanKind,
    SpanStatusCode,
    Attributes,
    Span,
    SpanAttributeValue,
    Context,
    metrics,
} from "@opentelemetry/api"
import { performance } from "perf_hooks"
import {
    ATTR_GEN_AI_OPERATION_NAME,
    ATTR_GEN_AI_SYSTEM,
    ATTR_GEN_AI_USAGE_INPUT_TOKENS,
    ATTR_GEN_AI_USAGE_OUTPUT_TOKENS,
    ATTR_GEN_AI_TOKEN_TYPE,
    ATTR_GEN_AI_RESPONSE_MODEL,
    ATTR_GEN_AI_TOOL_CALLED,
    ATTR_GEN_AI_TOOL_NAME,
    ATTR_GEN_AI_TOTAL_TOKENS,
    ATTR_GEN_AI_INPUT_TEXT_TOKENS,
    ATTR_GEN_AI_INPUT_AUDIO_TOKENS,
    ATTR_GEN_AI_OUTPUT_TEXT_TOKENS,
    ATTR_GEN_AI_OUTPUT_AUDIO_TOKENS,
    ATTR_GEN_AI_CACHED_TOKENS,
    ATTR_GEN_AI_CACHED_TEXT_TOKENS,
    ATTR_GEN_AI_CACHED_AUDIO_TOKENS,
    ATTR_GEN_AI_CONVERSATION_ID,
    ATTR_GEN_AI_TRANSCRIPT_ROLE,
    METRIC_GEN_AI_CLIENT_TOKEN_USAGE,
    METRIC_GEN_AI_CLIENT_OPERATION_DURATION,
    ATTR_GEN_AI_TRANSCRIPT_SOURCE,
    ATTR_GEN_AI_CONTENT_INDEX,
    ATTR_GEN_AI_CONTENT_TYPES,
    ATTR_GEN_AI_EVENT_ID,
    ATTR_GEN_AI_HAS_AUDIO_CONTENT,
    ATTR_GEN_AI_HAS_TRANSCRIPT,
    ATTR_GEN_AI_ITEM_ID,
    ATTR_GEN_AI_MAX_OUTPUT_TOKENS,
    ATTR_GEN_AI_MODALITIES,
    ATTR_GEN_AI_OUTPUT_AUDIO_FORMAT,
    ATTR_GEN_AI_OUTPUT_ITEM_ID,
    ATTR_GEN_AI_OUTPUT_ITEM_ROLE,
    ATTR_GEN_AI_OUTPUT_ITEM_STATUS,
    ATTR_GEN_AI_OUTPUT_ITEM_TYPE,
    ATTR_GEN_AI_RESPONSE_ID,
    ATTR_GEN_AI_RESPONSE_STATUS,
    ATTR_GEN_AI_TEMPERATURE,
    ATTR_GEN_AI_TOOL_RESULT_COUNT,
    ATTR_GEN_AI_TOOL_SUCCESS,
    ATTR_GEN_AI_TRANSCRIPT_FULL,
    ATTR_GEN_AI_TRANSCRIPT_LENGTH,
    ATTR_GEN_AI_TRANSCRIPT_PREVIEW,
    ATTR_GEN_AI_TRANSCRIPT_TIMESTAMP,
    ATTR_GEN_AI_VOICE,
} from "@/app/lib/semconv"

// Debug mode configuration
const DEBUG_MODE = process.env.DEBUG_TELEMETRY === "true"
const CAPTURE_FULL_CONTENT = process.env.TELEMETRY_CAPTURE_FULL_CONTENT === "true"
const MAX_TOKEN_COUNT = 67_108_864
const VOICE_SWITCH_EVENT = "voice_model_switch"
const REALTIME_EVENTS = new Set([...REALTIME_TRACE_EVENTS, VOICE_SWITCH_EVENT, APP_METRICS_EVENT])
const EVENT_TYPES = new Set([
    "token_usage", "tool_call", "realtime_fetch", "response_details", "full_transcript", "user_transcript",
    "response.done", "session.created", "conversation.item.input_audio_transcription.completed", "error",
    "conversation.item.create", "response.cancel", "session.update", "session.update.after.transfer",
    ...REALTIME_EVENTS,
])

// Debug logger implementation
function debug(...args: any[]) {
    if (DEBUG_MODE) {
        console.log("[telemetry-debug]", ...args)
    }
}

// Sampling configuration (process a percentage of events)
const SAMPLING_RATE = parseFloat(process.env.TELEMETRY_SAMPLING_RATE || "1.0") // Default to 100%

const voiceProviders = new Map<string, string>(
    Object.values(VOICE_ROUTES).map(({ model, provider }) => [model, provider.toLowerCase()]),
)
const directModel = process.env.OPENAI_REALTIME_MODEL || VOICE_ROUTES["openai-direct"].model
if (!voiceProviders.has(directModel)) voiceProviders.set(directModel, "openai")

function voiceAttributes(eventData: Record<string, unknown>): Attributes {
    // Caller data is untrusted. Use the configured model registry for both
    // provider and model labels, even if the caller supplies a provider label.
    const model = typeof eventData.model === "string" ? eventData.model : ""
    const provider = voiceProviders.get(model)
    return {
        [ATTR_GEN_AI_SYSTEM]: provider ?? "openai",
        ...(provider && { [ATTR_GEN_AI_RESPONSE_MODEL]: model }),
    }
}

// Get a tracer instance
const tracer = trace.getTracer("gen_ai-realtime-server")
// Same instrumentation scope as @ai-sdk/otel, whose span shapes these follow.
const realtimeTracer = trace.getTracer("gen_ai")

const voiceProfileSchema = z.enum(Object.keys(VOICE_ROUTES) as VoiceProfileId[])
const voiceSwitchRouteSchema = { fromAgent: voiceProfileSchema, toAgent: voiceProfileSchema }
const voiceSwitchSchema = z.discriminatedUnion("outcome", [
    z.strictObject({ ...voiceSwitchRouteSchema, outcome: z.literal("connected") }),
    z.strictObject({
        ...voiceSwitchRouteSchema,
        outcome: z.literal("failed"),
        failureReason: z.enum(["connection_failed", "connection_timeout", "connection_closed"]),
    }),
    z.strictObject({
        ...voiceSwitchRouteSchema,
        outcome: z.literal("first_audio"),
        firstAudioMs: z.number().int().min(0).max(60_000),
    }),
]).refine(({ fromAgent, toAgent }) => fromAgent !== toAgent)

const switchModel = (agent: VoiceProfileId) => {
    const route = VOICE_ROUTES[agent]
    return route.transport === "direct" ? directModel : route.model
}

/** Realtime spans and handoff metrics arrive with their own timing and bypass event sampling. */
function recordRealtimeEvent(eventType: string, eventData: unknown, metric: EmitMetric): void {
    if (eventType === APP_METRICS_EVENT) {
        recordAppMetrics(appMetricsSchema.parse(eventData), metric, directModel)
        return
    }
    if (eventType === VOICE_SWITCH_EVENT) {
        const data = voiceSwitchSchema.parse(eventData)
        const models = { from_model: switchModel(data.fromAgent), to_model: switchModel(data.toAgent) }
        if (data.outcome === "first_audio") {
            metric("zeit.voice_switch.first_audio_ms", data.firstAudioMs, models)
        } else {
            const failed = data.outcome === "failed"
            metric("zeit.voice_switch.success", Number(!failed), models)
            metric("zeit.voice_switch.failure", Number(failed), {
                ...models,
                ...(failed && { failure_reason: data.failureReason }),
            })
        }
        return
    }
    const parsed = parseRealtimeTrace(eventType, eventData)
    const deps = { tracer: realtimeTracer, directModel, ids: getRealtimeTraceIds() }
    if ("turn" in parsed) {
        recordRealtimeTurn(parsed.turn, deps)
        const route = VOICE_ROUTES[parsed.turn.agent as VoiceProfileId]
        for (const tool of parsed.turn.tools) {
            if (tool.name !== "searchVercelDocs") continue
            metric("voice.realtime_tool_ms", tool.endedAt - tool.startedAt, {
                model: switchModel(route.agent),
                transport: route.transport,
                outcome: tool.ok ? "success" : tool.completed ? "error" : "incomplete",
            })
        }
    }
    else if ("session" in parsed) recordRealtimeSession(parsed.session, deps)
}

// Create a meter instance for metrics
const meter = metrics.getMeter("gen_ai-realtime-server")

// Create histogram metrics
const genAiTokenUsage = meter.createHistogram(METRIC_GEN_AI_CLIENT_TOKEN_USAGE, {
    description: "Measures number of input and output tokens used",
    unit: "{token}",
    advice: {
        explicitBucketBoundaries: [
            1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864,
        ],
    },
})

const genAiOperationDuration = meter.createHistogram(METRIC_GEN_AI_CLIENT_OPERATION_DURATION, {
    description: "GenAI operation duration",
    unit: "s",
    advice: {
        explicitBucketBoundaries: [
            0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92,
        ],
    },
})

/**
 * Helper function to safely set span attributes based on eventData
 */
function setAttributeIfExists(span: Span, attributeName: string, value: unknown): void {
    if (value !== undefined && value !== null) {
        span.setAttribute(attributeName, value as SpanAttributeValue)
    }
}

/**
 * Helper function to handle array attributes
 */
function setArrayAttribute(span: Span, attributeName: string, value: unknown): void {
    if (!value) return

    if (Array.isArray(value)) {
        span.setAttribute(attributeName, value.join(","))
    } else {
        span.setAttribute(attributeName, String(value))
    }
}

function enrichEventDataFromResponse(eventData: Record<string, any>): void {
    const response = eventData.response
    if (!response) {
        return
    }

    if (response.usage) {
        const usage = response.usage
        eventData.totalTokens = usage.total_tokens
        eventData.inputTokens = usage.input_tokens
        eventData.outputTokens = usage.output_tokens
        eventData.input_token_details = usage.input_token_details
        eventData.output_token_details = usage.output_token_details
    }

    eventData.responseId = response.id
    eventData.responseStatus = response.status
    eventData.conversationId = response.conversation_id
    eventData.model ??= response.model
    eventData.voice = response.voice
    eventData.outputAudioFormat = response.output_audio_format
    eventData.temperature = response.temperature
    eventData.maxOutputTokens = response.max_output_tokens
    eventData.modalities = response.modalities

    const output = Array.isArray(response.output) ? response.output[0] : null
    if (!output) {
        return
    }

    eventData.outputItemId = output.id
    eventData.outputItemType = output.type
    eventData.outputItemStatus = output.status
    eventData.outputItemRole = output.role

    const content = Array.isArray(output.content) ? output.content : []
    eventData.contentTypes = content.map((item: any) => item?.type).filter(Boolean)
    eventData.hasAudioContent = content.some((item: any) => item?.type === "audio")

    const transcriptContent = content.find(
        (item: any) => typeof item?.transcript === "string" && item.transcript.trim(),
    )
    if (transcriptContent) {
        eventData.transcript = transcriptContent.transcript
        eventData.hasTranscript = true
        eventData.transcriptLength = transcriptContent.transcript.length
        eventData.transcriptPreview = transcriptContent.transcript.slice(0, 150)
    }
}

/**
 * Process token usage data
 */
function processTokenUsage(span: Span, eventData: Record<string, any>): void {
    debug("Processing token usage")

    // If we have usage data in the response, use that
    if (eventData.response?.usage) {
        const usage = eventData.response.usage
        eventData.totalTokens = usage.total_tokens
        eventData.inputTokens = usage.input_tokens
        eventData.outputTokens = usage.output_tokens
        eventData.input_token_details = usage.input_token_details
        eventData.output_token_details = usage.output_token_details
    } else if (eventData.usage) {
        const usage = eventData.usage
        eventData.totalTokens = usage.total_tokens
        eventData.inputTokens = usage.input_tokens
        eventData.outputTokens = usage.output_tokens
        eventData.input_token_details = usage.input_token_details
        eventData.output_token_details = usage.output_token_details
    }

    // Basic token counts
    setAttributeIfExists(span, ATTR_GEN_AI_TOTAL_TOKENS, eventData.totalTokens)
    setAttributeIfExists(span, ATTR_GEN_AI_USAGE_INPUT_TOKENS, eventData.inputTokens)
    setAttributeIfExists(span, ATTR_GEN_AI_USAGE_OUTPUT_TOKENS, eventData.outputTokens)

    // Process input token details if available
    if (eventData.inputTokenDetails || eventData.input_token_details) {
        const inputDetails = eventData.inputTokenDetails || eventData.input_token_details

        if (inputDetails) {
            setAttributeIfExists(span, ATTR_GEN_AI_INPUT_TEXT_TOKENS, inputDetails.text_tokens)
            setAttributeIfExists(span, ATTR_GEN_AI_INPUT_AUDIO_TOKENS, inputDetails.audio_tokens)

            // Process cached tokens if available
            if (inputDetails.cached_tokens) {
                setAttributeIfExists(span, ATTR_GEN_AI_CACHED_TOKENS, inputDetails.cached_tokens)

                if (inputDetails.cached_tokens_details) {
                    setAttributeIfExists(
                        span,
                        ATTR_GEN_AI_CACHED_TEXT_TOKENS,
                        inputDetails.cached_tokens_details.text_tokens,
                    )
                    setAttributeIfExists(
                        span,
                        ATTR_GEN_AI_CACHED_AUDIO_TOKENS,
                        inputDetails.cached_tokens_details.audio_tokens,
                    )
                }
            }
        }
    } else {
        // Fall back to flat properties if details object isn't available
        setAttributeIfExists(span, ATTR_GEN_AI_INPUT_TEXT_TOKENS, eventData.inputTextTokens)
        setAttributeIfExists(span, ATTR_GEN_AI_INPUT_AUDIO_TOKENS, eventData.inputAudioTokens)
    }

    // Process output token details if available
    if (eventData.outputTokenDetails || eventData.output_token_details) {
        const outputDetails = eventData.outputTokenDetails || eventData.output_token_details
        if (outputDetails) {
            setAttributeIfExists(span, ATTR_GEN_AI_OUTPUT_TEXT_TOKENS, outputDetails.text_tokens)
            setAttributeIfExists(span, ATTR_GEN_AI_OUTPUT_AUDIO_TOKENS, outputDetails.audio_tokens)
        }
    } else {
        // Fall back to flat properties if details object isn't available
        setAttributeIfExists(span, ATTR_GEN_AI_OUTPUT_TEXT_TOKENS, eventData.outputTextTokens)
        setAttributeIfExists(span, ATTR_GEN_AI_OUTPUT_AUDIO_TOKENS, eventData.outputAudioTokens)
    }

    // Record token usage metrics
    const commonAttrs: Attributes = {
        ...voiceAttributes(eventData),
        [ATTR_GEN_AI_OPERATION_NAME]: "realtime",
        "telemetry.source": "client",
    }

    // Record input tokens
    if (eventData.inputTokens) {
        genAiTokenUsage.record(eventData.inputTokens, {
            ...commonAttrs,
            [ATTR_GEN_AI_TOKEN_TYPE]: "input",
        })
    }

    // Record output tokens
    if (eventData.outputTokens) {
        genAiTokenUsage.record(eventData.outputTokens, {
            ...commonAttrs,
            [ATTR_GEN_AI_TOKEN_TYPE]: "output",
        })
    }

    // Record total tokens
    if (eventData.totalTokens) {
        genAiTokenUsage.record(eventData.totalTokens, {
            ...commonAttrs,
            [ATTR_GEN_AI_TOKEN_TYPE]: "total",
        })
    }

    // Record cached tokens if available
    const inputDetails = eventData.inputTokenDetails || eventData.input_token_details
    if (inputDetails && inputDetails.cached_tokens) {
        genAiTokenUsage.record(inputDetails.cached_tokens, {
            ...commonAttrs,
            [ATTR_GEN_AI_TOKEN_TYPE]: "cached",
        })
    }
}

/**
 * Process tool call data
 */
function processToolCall(span: Span, eventData: Record<string, any>): void {
    span.setAttribute(ATTR_GEN_AI_TOOL_CALLED, true)
    setAttributeIfExists(span, ATTR_GEN_AI_TOOL_NAME, eventData.toolName)
    setAttributeIfExists(span, ATTR_GEN_AI_TOOL_SUCCESS, eventData.success)
    setAttributeIfExists(span, ATTR_GEN_AI_TOOL_RESULT_COUNT, eventData.resultCount)

    if (eventData.error) {
        span.setStatus({
            code: SpanStatusCode.ERROR,
            message: eventData.error,
        })
    }
}

/**
 * Process API fetch data
 */
function processRealtimeFetch(span: Span, eventData: Record<string, any>): void {
    setAttributeIfExists(span, "http.url", eventData.url)
    setAttributeIfExists(span, "http.method", eventData.method)
    setAttributeIfExists(span, "http.status_code", eventData.statusCode)

    if (eventData.error) {
        span.setStatus({
            code: SpanStatusCode.ERROR,
            message: eventData.error,
        })
    }
}

/**
 * Process response details data
 */
function processResponseDetails(span: Span, eventData: Record<string, any>): void {
    // Response metadata
    setAttributeIfExists(span, ATTR_GEN_AI_RESPONSE_ID, eventData.responseId)
    setAttributeIfExists(span, ATTR_GEN_AI_RESPONSE_STATUS, eventData.responseStatus)
    setAttributeIfExists(span, ATTR_GEN_AI_CONVERSATION_ID, eventData.conversationId)
    setAttributeIfExists(span, ATTR_GEN_AI_VOICE, eventData.voice)
    setAttributeIfExists(span, ATTR_GEN_AI_OUTPUT_AUDIO_FORMAT, eventData.outputAudioFormat)
    setAttributeIfExists(span, ATTR_GEN_AI_TEMPERATURE, eventData.temperature)
    setAttributeIfExists(span, ATTR_GEN_AI_MAX_OUTPUT_TOKENS, eventData.maxOutputTokens)
    setArrayAttribute(span, ATTR_GEN_AI_MODALITIES, eventData.modalities)

    // Output item details
    setAttributeIfExists(span, ATTR_GEN_AI_OUTPUT_ITEM_ID, eventData.outputItemId)
    setAttributeIfExists(span, ATTR_GEN_AI_OUTPUT_ITEM_TYPE, eventData.outputItemType)
    setAttributeIfExists(span, ATTR_GEN_AI_OUTPUT_ITEM_STATUS, eventData.outputItemStatus)
    setAttributeIfExists(span, ATTR_GEN_AI_OUTPUT_ITEM_ROLE, eventData.outputItemRole)

    // Content details
    setAttributeIfExists(span, ATTR_GEN_AI_HAS_AUDIO_CONTENT, eventData.hasAudioContent)
    setArrayAttribute(span, ATTR_GEN_AI_CONTENT_TYPES, eventData.contentTypes)

    // Transcript information
    setAttributeIfExists(span, ATTR_GEN_AI_HAS_TRANSCRIPT, eventData.hasTranscript)
    setAttributeIfExists(span, ATTR_GEN_AI_TRANSCRIPT_LENGTH, eventData.transcriptLength)
    if (CAPTURE_FULL_CONTENT) {
        setAttributeIfExists(span, ATTR_GEN_AI_TRANSCRIPT_PREVIEW, eventData.transcriptPreview)
    }
}

/**
 * Process full transcript data
 */
function processFullTranscript(span: Span, eventData: Record<string, any>): void {
    setAttributeIfExists(span, ATTR_GEN_AI_RESPONSE_ID, eventData.responseId)
    setAttributeIfExists(span, ATTR_GEN_AI_OUTPUT_ITEM_ID, eventData.outputItemId)
    setAttributeIfExists(span, ATTR_GEN_AI_OUTPUT_ITEM_ROLE, eventData.role)
    setAttributeIfExists(span, ATTR_GEN_AI_RESPONSE_STATUS, eventData.status)
    setAttributeIfExists(span, ATTR_GEN_AI_CONVERSATION_ID, eventData.conversationId)
    if (CAPTURE_FULL_CONTENT) {
        setAttributeIfExists(span, ATTR_GEN_AI_TRANSCRIPT_FULL, eventData.transcript)
    }
    setAttributeIfExists(span, ATTR_GEN_AI_TRANSCRIPT_TIMESTAMP, eventData.timestamp)
    setAttributeIfExists(span, ATTR_GEN_AI_TRANSCRIPT_SOURCE, eventData.transcriptSource)
    setAttributeIfExists(span, ATTR_GEN_AI_TRANSCRIPT_ROLE, eventData.role)
}

/**
 * Process user transcript data
 */
function processUserTranscript(span: Span, eventData: Record<string, any>): void {
    setAttributeIfExists(span, ATTR_GEN_AI_EVENT_ID, eventData.eventId)
    setAttributeIfExists(span, ATTR_GEN_AI_ITEM_ID, eventData.itemId)
    setAttributeIfExists(span, ATTR_GEN_AI_TRANSCRIPT_TIMESTAMP, eventData.timestamp)
    setAttributeIfExists(span, ATTR_GEN_AI_CONTENT_INDEX, eventData.contentIndex)
    if (CAPTURE_FULL_CONTENT) {
        setAttributeIfExists(span, ATTR_GEN_AI_TRANSCRIPT_FULL, eventData.transcript)
    }

    // Always mark these as from user
    span.setAttribute(ATTR_GEN_AI_TRANSCRIPT_SOURCE, "user")
    span.setAttribute(ATTR_GEN_AI_TRANSCRIPT_ROLE, "user")
}

function processEventByType(span: Span, eventType: string, eventData: Record<string, any>): void {
    switch (eventType) {
        case "token_usage":
            processTokenUsage(span, eventData)
            break

        case "tool_call":
            processToolCall(span, eventData)
            break

        case "realtime_fetch":
            processRealtimeFetch(span, eventData)
            break

        case "response_details":
            processResponseDetails(span, eventData)
            break

        case "full_transcript":
            processFullTranscript(span, eventData)
            break

        case "user_transcript":
            processUserTranscript(span, eventData)
            break

        case "response.done":
            processTokenUsage(span, eventData)
            processResponseDetails(span, eventData)
            break

        default:
            debug(`Unknown event type: ${eventType}`)
    }
}

/**
 * API endpoint to record OpenAI realtime telemetry from client-side events
 * This allows us to leverage server-side OpenTelemetry instrumentation
 * for events that occur in the browser
 */
/**
 * Batch processor for handling multiple telemetry events efficiently
 */
class BatchTelemetryProcessor {
    private events: Array<{ eventType: string; eventData: Record<string, any> }> = []
    private startTime: number
    private parentContext: Context

    constructor(parentContext: Context) {
        this.startTime = performance.now()
        this.parentContext = parentContext
    }

    /**
     * Add an event to the batch
     */
    addEvent(eventType: string, eventData: Record<string, any>) {
        this.events.push({ eventType, eventData })
    }

    /**
     * Process all events in the batch
     */
    process(): void {
        debug(`Processing batch of ${this.events.length} events`)

        // Create a parent span for the batch
        const batchSpan = tracer.startSpan(
            `gen_ai.realtime.batch`,
            {
                kind: SpanKind.SERVER,
                attributes: {
                    [ATTR_GEN_AI_OPERATION_NAME]: "realtime_batch",
                    "batch.size": this.events.length,
                },
            },
            this.parentContext,
        )

        const batchCtx = trace.setSpan(context.active(), batchSpan)

        // Process each event
        context.with(batchCtx, () => {
            this.events.forEach(({ eventType, eventData }) => {
                this.processEvent(eventType, eventData, batchCtx)
            })
        })

        // Record batch processing duration
        const durationSec = (performance.now() - this.startTime) / 1000
        genAiOperationDuration.record(durationSec, {
            [ATTR_GEN_AI_OPERATION_NAME]: "realtime_batch",
            "batch.size": this.events.length,
        })

        batchSpan.end()
    }

    /**
     * Process a single event
     */
    private processEvent(eventType: string, eventData: Record<string, any>, parentCtx: Context): void {
        // Apply sampling if configured
        if (Math.random() > SAMPLING_RATE) {
            debug(`Sampling out event: ${eventType}`)
            return
        }

        const eventStartTime = performance.now()

        // Common attributes for all spans
        const commonAttrs: Attributes = {
            ...voiceAttributes(eventData),
            [ATTR_GEN_AI_OPERATION_NAME]: "realtime",
            "telemetry.source": "client",
            "batch.processing": true,
        }

        // Create span based on event type
        const span = tracer.startSpan(
            `gen_ai.realtime.${eventType}`,
            {
                kind: SpanKind.SERVER,
                attributes: commonAttrs,
            },
            parentCtx,
        )

        // Create context with span
        const ctx: Context = trace.setSpan(context.active(), span)

        // Process event data using context
        context.with(ctx, () => {
            debug(`Processing batch event: ${eventType}`)
            processEventByType(span, eventType, eventData)

            // Record processing duration
            span.setAttribute("processing.duration_ms", performance.now() - eventStartTime)
        })

        // Record operation duration metric
        const durationSec = (performance.now() - eventStartTime) / 1000
        genAiOperationDuration.record(durationSec, {
            ...voiceAttributes(eventData),
            [ATTR_GEN_AI_OPERATION_NAME]: "realtime",
            event_type: eventType,
        })

        // End the span
        span.end()
    }
}

/**
 * Validate required fields in event data
 */
function validateEventData(eventType: string, eventData: any): string | null {
    if (!eventData || typeof eventData !== "object" || Array.isArray(eventData)) {
        return "eventData must be an object"
    }
    if (eventType === APP_METRICS_EVENT) {
        return appMetricsSchema.safeParse(eventData).success ? null : "Invalid app metrics event."
    }
    if (eventType === VOICE_SWITCH_EVENT) {
        return voiceSwitchSchema.safeParse(eventData).success ? null : "Invalid voice model switch event."
    }
    if (REALTIME_TRACE_EVENTS.has(eventType)) {
        const parsed = parseRealtimeTrace(eventType, eventData)
        return "error" in parsed ? parsed.error : null
    }

    // If we receive an event with type property, extract it as the eventType
    if (eventData.type === "response.done" && eventType !== "response.done") {
        debug(`Converting event type from ${eventType} to response.done`)
        return validateEventData("response.done", eventData)
    }

    switch (eventType) {
        case "token_usage":
            enrichEventDataFromResponse(eventData)
            // Check if we have basic token counts OR usage data in nested structure
            if (
                !eventData.totalTokens &&
                !eventData.inputTokens &&
                !eventData.outputTokens &&
                !(eventData.usage || eventData.response?.usage)
            ) {
                return "Token usage events require at least one token count or usage object"
            }
            if (eventData.usage && !eventData.totalTokens) {
                const usage = eventData.usage
                eventData.totalTokens = usage.total_tokens
                eventData.inputTokens = usage.input_tokens
                eventData.outputTokens = usage.output_tokens
                eventData.input_token_details = usage.input_token_details
                eventData.output_token_details = usage.output_token_details
            }
            break

        case "tool_call":
            if (!eventData.toolName) {
                return "Tool call events require toolName"
            }
            break

        case "realtime_fetch":
            if (!eventData.url) {
                return "Realtime fetch events require url"
            }
            break

        case "full_transcript":
        case "user_transcript":
            if (CAPTURE_FULL_CONTENT && typeof eventData.transcript !== "string") {
                return "Transcript events require transcript content"
            }
            break

        case "response.done":
            enrichEventDataFromResponse(eventData)
            // Some client event shapes use response_id instead of a full response object.
            if (!eventData.responseId && eventData.response_id) {
                eventData.responseId = eventData.response_id
            }

            if (!eventData.response && !eventData.responseId) {
                return "response.done events require response payload data"
            }
            break
    }

    if (eventType === "token_usage" || eventType === "response.done") {
        const nested = eventData.response?.usage ?? eventData.usage
        const input = eventData.inputTokenDetails ?? eventData.input_token_details ?? nested?.input_token_details
        const output = eventData.outputTokenDetails ?? eventData.output_token_details ?? nested?.output_token_details
        const cached = input?.cached_tokens_details
        const counts = [
            eventData.inputTokens, eventData.outputTokens, eventData.totalTokens,
            eventData.inputTextTokens, eventData.inputAudioTokens, eventData.outputTextTokens, eventData.outputAudioTokens,
            nested?.input_tokens, nested?.output_tokens, nested?.total_tokens,
            input?.text_tokens, input?.audio_tokens, input?.cached_tokens, cached?.text_tokens, cached?.audio_tokens,
            output?.text_tokens, output?.audio_tokens,
        ]
        if (counts.some((count) => count != null && (
            !Number.isSafeInteger(count) || count < 0 || count > MAX_TOKEN_COUNT
        ))) return "Token counts must be bounded non-negative integers"
    }
    return null
}

/**
 * Extract distributed tracing context from headers
 */
function extractTraceContext(req: NextRequest): Context {
    const carrier: Record<string, string> = {}

    // Extract tracing headers
    req.headers.forEach((value, key) => {
        if (
            key.toLowerCase().startsWith("traceparent") ||
            key.toLowerCase().startsWith("tracestate") ||
            key.toLowerCase().startsWith("baggage")
        ) {
            carrier[key] = value
        }
    })

    // Extract the context
    return propagation.extract(context.active(), carrier)
}

/**
 * API endpoint to record OpenAI realtime telemetry from client-side events
 * This allows us to leverage server-side OpenTelemetry instrumentation
 * for events that occur in the browser
 */
export async function POST(req: NextRequest) {
    const startTime = performance.now()

    try {
        // Extract distributed tracing context if available
        const parentContext = extractTraceContext(req)

        // Parse the request body
        let data: any
        try {
            const body = await readBoundedBody(req, 250_000)
            data = JSON.parse(new TextDecoder().decode(body))
        } catch (error) {
            if (error instanceof RequestBodyTooLargeError) {
                return NextResponse.json({ error: "Telemetry payload is too large." }, { status: 413 })
            }
            return NextResponse.json({ error: "Invalid telemetry JSON." }, { status: 400 })
        }
        const envelopes = Array.isArray(data) ? data : [data]
        if (
            !envelopes.length ||
            envelopes.length > 100 ||
            envelopes.some(
                (item: any) =>
                    !item ||
                    typeof item !== "object" ||
                    typeof item.eventType !== "string" ||
                    !EVENT_TYPES.has(item.eventType) ||
                    !item.eventData ||
                    typeof item.eventData !== "object" ||
                    Array.isArray(item.eventData),
            )
        ) {
            return NextResponse.json({ error: "Provide 1 to 100 valid telemetry event objects." }, { status: 400 })
        }
        // Validate before stripping optional transcript content.
        for (const envelope of envelopes) {
            const validationError = validateEventData(envelope.eventType, envelope.eventData)
            if (validationError) return NextResponse.json({ error: validationError }, { status: 400 })
        }
        if (envelopes.some((event) => event.eventType === APP_METRICS_EVENT &&
            (event.eventData.kind === "retrieval_eval" || event.eventData.kind === "stt_eval"))) {
            const token = process.env.METRICS_EVAL_TOKEN
            const supplied = req.headers.get("x-zeit-metrics-token")
            const digest = (value: string) => createHash("sha256").update(value).digest()
            if (!token || !supplied || !timingSafeEqual(digest(token), digest(supplied))) {
                return NextResponse.json({ error: "Evaluation metric publishing requires a valid token." }, { status: 403 })
            }
        }
        data = sanitizeTelemetry(data, CAPTURE_FULL_CONTENT)
        // The Vercel limit applies across all events in this invocation.
        let remainingMetrics = 100
        const metric: EmitMetric = (name, value, attributes) => {
            if (remainingMetrics <= 0) return
            remainingMetrics--
            emitMetric(name, value, attributes)
        }

        // Handle batch or single event
        if (Array.isArray(data)) {
            debug(`Received batch of ${data.length} events`)

            // Validate batch structure
            if (data.length === 0) {
                throw new Error("Empty batch received")
            }

            const batchProcessor = new BatchTelemetryProcessor(parentContext)

            // Add each valid event to the batch
            const skipped: string[] = []
            for (const item of data) {
                const { eventType, eventData, schemaVersion, timestamp } = item

                if (!eventType) {
                    debug("Skipping item with missing eventType")
                    skipped.push("unknown")
                    continue
                }

                debug(`Received telemetry envelope`, { eventType, schemaVersion, timestamp })

                const validationError = validateEventData(eventType, eventData)
                if (validationError) {
                    debug(`Skipping invalid event (${eventType}): ${validationError}`)
                    skipped.push(eventType)
                    continue
                }
                if (REALTIME_EVENTS.has(eventType)) {
                    recordRealtimeEvent(eventType, eventData, metric)
                    continue
                }

                batchProcessor.addEvent(eventType, eventData)
            }

            // Process the batch
            batchProcessor.process()

            // An event can pass the first check and fail after content is stripped. Say so instead of dropping it silently.
            if (skipped.length) console.warn("[telemetry] skipped events that failed validation after sanitizing:", skipped.join(","))
            return NextResponse.json({
                success: true,
                message: `Processed ${data.length - skipped.length} of ${data.length} telemetry events`,
                processed: data.length - skipped.length,
                skipped: skipped.length,
            })
        } else {
            // Handle single event
            const { eventType, eventData, schemaVersion, timestamp } = data

            if (!eventType) {
                throw new Error("Missing required eventType parameter")
            }

            debug(`Received telemetry envelope`, { eventType, schemaVersion, timestamp })

            // Validate event data
            const validationError = validateEventData(eventType, eventData)
            if (validationError) {
                throw new Error(`Invalid event data: ${validationError}`)
            }
            if (REALTIME_EVENTS.has(eventType)) {
                recordRealtimeEvent(eventType, eventData, metric)
                return NextResponse.json({ success: true, message: `Telemetry recorded for ${eventType}` })
            }

            // Apply sampling if configured
            if (Math.random() > SAMPLING_RATE) {
                debug(`Sampling out event: ${eventType}`)
                return NextResponse.json({
                    success: true,
                    message: `Event sampled out (sampling rate: ${SAMPLING_RATE})`,
                })
            }

            debug(`Processing single event: ${eventType}`)

            // Common attributes for all spans
            const commonAttrs: Attributes = {
                ...voiceAttributes(eventData),
                [ATTR_GEN_AI_OPERATION_NAME]: "realtime",
                "telemetry.source": "client",
            }

            // Create span based on event type
            const span = tracer.startSpan(
                `gen_ai.realtime.${eventType}`,
                {
                    kind: SpanKind.SERVER,
                    attributes: commonAttrs,
                },
                parentContext,
            )

            // Create context with span
            const ctx: Context = trace.setSpan(context.active(), span)

            // Process event data using context
            context.with(ctx, () => {
                processEventByType(span, eventType, eventData)

                // Record processing duration
                span.setAttribute("processing.duration_ms", performance.now() - startTime)
            })

            // Record operation duration metric
            const durationSec = (performance.now() - startTime) / 1000
            genAiOperationDuration.record(durationSec, {
                ...voiceAttributes(eventData),
                [ATTR_GEN_AI_OPERATION_NAME]: "realtime",
                event_type: eventType,
            })

            // End the span
            span.end()

            return NextResponse.json({
                success: true,
                message: `Telemetry recorded for ${eventType}`,
            })
        }
    } catch (error) {
        debug("Error processing telemetry:", error)

        const endTime = performance.now()
        const durationSec = (endTime - startTime) / 1000

        // Create error span if needed
        const errorSpan = tracer.startSpan("gen_ai.realtime.error", {
            kind: SpanKind.SERVER,
            attributes: {
                [ATTR_GEN_AI_OPERATION_NAME]: "realtime_error",
                [ATTR_GEN_AI_SYSTEM]: "openai",
                "error.type": error instanceof Error ? error.constructor.name : "UnknownError",
                "error.message": error instanceof Error ? error.message : String(error),
                "processing.duration_ms": endTime - startTime,
            },
        })

        errorSpan.setStatus({
            code: SpanStatusCode.ERROR,
            message: error instanceof Error ? error.message : "Unknown error",
        })

        // Record error in metrics
        genAiOperationDuration.record(durationSec, {
            [ATTR_GEN_AI_OPERATION_NAME]: "realtime_error",
            [ATTR_GEN_AI_SYSTEM]: "openai",
            "error.type": error instanceof Error ? error.constructor.name : "UnknownError",
        })

        // Log the error using the logger API (similar to instrumentation.ts)
        const errorType = error instanceof Error ? error.constructor.name : "UnknownError"

        // End the span
        errorSpan.end()

        return NextResponse.json(
            {
                success: false,
                error: "Telemetry processing failed.",
                errorType,
            },
            { status: 500 },
        )
    }
}
