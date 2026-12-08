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
import { trace } from "@opentelemetry/api"

const CAPTURE_FULL_CONTENT = process.env.TELEMETRY_CAPTURE_FULL_CONTENT === "true"
const VOICE_SWITCH_EVENT = "voice_model_switch"
const EVENT_TYPES = new Set([...REALTIME_TRACE_EVENTS, VOICE_SWITCH_EVENT, APP_METRICS_EVENT])

const directModel = process.env.OPENAI_REALTIME_MODEL || VOICE_ROUTES["openai-direct"].model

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

/** Realtime spans and handoff metrics arrive with their own timing. */
function recordEvent(eventType: string, eventData: unknown, metric: EmitMetric): void {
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

function validateEventData(eventType: string, eventData: unknown): string | null {
    if (eventType === APP_METRICS_EVENT) {
        return appMetricsSchema.safeParse(eventData).success ? null : "Invalid app metrics event."
    }
    if (eventType === VOICE_SWITCH_EVENT) {
        return voiceSwitchSchema.safeParse(eventData).success ? null : "Invalid voice model switch event."
    }
    const parsed = parseRealtimeTrace(eventType, eventData)
    return "error" in parsed ? parsed.error : null
}

/** Records browser realtime traces and app metrics through server-side OpenTelemetry. */
export async function POST(req: NextRequest) {
    try {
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

        // Browsers post one envelope; scripts/publish-eval-metrics.mjs posts an array of app_metrics.
        for (const { eventType, eventData } of Array.isArray(data) ? data : [data]) {
            recordEvent(eventType, eventData, metric)
        }
        return NextResponse.json({ success: true })
    } catch (error) {
        console.error("Telemetry processing failed:", error)
        return NextResponse.json(
            {
                success: false,
                error: "Telemetry processing failed.",
                errorType: error instanceof Error ? error.constructor.name : "UnknownError",
            },
            { status: 500 },
        )
    }
}
