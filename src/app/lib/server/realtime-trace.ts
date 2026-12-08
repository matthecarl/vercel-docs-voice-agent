import { createHash } from "node:crypto"
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, TraceFlags, trace, type Attributes, type Context, type HrTime, type Span, type Tracer } from "@opentelemetry/api"
import type { OpenTelemetryIdGenerator } from "@ai-sdk/otel"
import { VOICE_ROUTES } from "@/app/lib/voice-routes"

// Server side of realtime voice tracing. The browser reports each response
// turn and, at hang-up, the session (see lib/realtimeTrace.ts). This module
// turns them into spans with @ai-sdk/otel's names, kinds, and GenAI attributes:
//
//   invoke_agent {model}        INTERNAL  one per voice session
//   └─ step {n}                 INTERNAL  one per response turn
//      ├─ chat {model}          CLIENT    the model call
//      └─ execute_tool {name}   INTERNAL  tools the turn called
//
// Turns and the session arrive in separate requests, often on different
// instances, and the session span arrives last. With the @ai-sdk/otel
// OpenTelemetryIdGenerator registered as the SDK's id generator (see
// instrumentation.node.ts), span ids derive from the session id, so every span
// joins one trace. Without it, each step is its own trace root, correlated by
// gen_ai.conversation.id.

export const REALTIME_TRACE_EVENTS = new Set(["realtime_turn", "realtime_session"])
export const REALTIME_TRACE_IDS_KEY = "__zeitRealtimeTraceIds"

const SESSION_ID = /^[A-Za-z0-9-]{16,64}$/
const PROVIDER_ID = /^[A-Za-z0-9_.:-]{1,128}$/
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/
const WORD = /^[a-z_-]{1,32}$/
const ERROR_CODE = /^[a-z0-9_.-]{1,64}$/
const MAX_TOKENS = 67_108_864
const MAX_TURN_MS = 15 * 60_000
const MAX_SESSION_MS = 4 * 60 * 60_000
const MAX_AGE_MS = 24 * 60 * 60_000
const MAX_SKEW_MS = 5 * 60_000
const MAX_TOOLS = 32
const MAX_STEPS = 10_000

type Usage = {
    inputTokens?: number
    outputTokens?: number
    inputTextTokens?: number
    inputAudioTokens?: number
    cachedInputTokens?: number
    outputTextTokens?: number
    outputAudioTokens?: number
}
type Tool = { callId: string; name: string; startedAt: number; endedAt: number; ok: boolean; completed: boolean }
type Base = { traceSessionId: string; agent: string; conversationId?: string }
export type RealtimeTurn = Base & {
    step: number
    responseId?: string
    startedAt: number
    firstChunkAt?: number
    chatEndedAt: number
    endedAt: number
    status: string
    finishReason: string
    usage: Usage
    tools: Tool[]
}
export type RealtimeSession = Base & {
    startedAt: number
    endedAt: number
    steps: number
    usage: { inputTokens: number; outputTokens: number }
    finishReasons: string[]
    errors: number
    errorCodes: string[]
    endReason: string
}

const isRecord = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value)
const isCount = (value: unknown, max = MAX_TOKENS): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= max

function readTime(value: unknown, now: number): number | null {
    return typeof value === "number" && Number.isFinite(value) && value >= now - MAX_AGE_MS && value <= now + MAX_SKEW_MS ? value : null
}

function readSpan(data: Record<string, any>, start: string, end: string, maxMs: number, now: number) {
    const startedAt = readTime(data[start], now)
    const endedAt = readTime(data[end], now)
    if (startedAt === null || endedAt === null || endedAt < startedAt || endedAt - startedAt > maxMs) return null
    return { startedAt, endedAt }
}

function readBase(data: Record<string, any>): Base | string {
    if (typeof data.traceSessionId !== "string" || !SESSION_ID.test(data.traceSessionId)) return "Realtime traces require a session id"
    if (typeof data.agent !== "string" || !Object.hasOwn(VOICE_ROUTES, data.agent)) return "Realtime traces require a configured voice agent"
    if (data.conversationId != null && (typeof data.conversationId !== "string" || !PROVIDER_ID.test(data.conversationId))) {
        return "Realtime conversation ids must be short identifiers"
    }
    return { traceSessionId: data.traceSessionId, agent: data.agent, conversationId: data.conversationId ?? undefined }
}

function readUsage(value: unknown): Usage | string {
    if (value == null) return {}
    if (!isRecord(value)) return "Realtime usage must be an object"
    const usage: Usage = {}
    for (const key of ["inputTokens", "outputTokens", "inputTextTokens", "inputAudioTokens", "cachedInputTokens", "outputTextTokens", "outputAudioTokens"] as const) {
        if (value[key] == null) continue
        if (!isCount(value[key])) return "Token counts must be bounded non-negative integers"
        usage[key] = value[key]
    }
    return usage
}

/** Validates an untrusted realtime trace payload. Returns the typed value or an error message. */
export function parseRealtimeTrace(
    eventType: string,
    data: unknown,
    now = Date.now(),
): { turn: RealtimeTurn } | { session: RealtimeSession } | { error: string } {
    if (!isRecord(data)) return { error: "eventData must be an object" }
    const base = readBase(data)
    if (typeof base === "string") return { error: base }
    if (eventType === "realtime_session") {
        const time = readSpan(data, "startedAt", "endedAt", MAX_SESSION_MS, now)
        if (!time) return { error: "Realtime sessions require bounded start and end times" }
        const usage = readUsage(data.usage)
        if (typeof usage === "string") return { error: usage }
        const reasons = Array.isArray(data.finishReasons) ? data.finishReasons : []
        const errorCodes = Array.isArray(data.errorCodes) ? data.errorCodes : []
        if (!isCount(data.steps, MAX_STEPS) || !isCount(data.errors, MAX_STEPS) || reasons.length > 8 ||
            !reasons.every((reason: unknown) => typeof reason === "string" && WORD.test(reason)) ||
            errorCodes.length > 8 || !errorCodes.every((code: unknown) => typeof code === "string" && ERROR_CODE.test(code)) ||
            typeof data.endReason !== "string" || !WORD.test(data.endReason)) {
            return { error: "Realtime session summaries are malformed" }
        }
        return {
            session: {
                ...base, ...time, steps: data.steps, errors: data.errors, errorCodes, endReason: data.endReason, finishReasons: reasons,
                usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 },
            },
        }
    }
    const time = readSpan(data, "startedAt", "endedAt", MAX_TURN_MS, now)
    const chatEndedAt = readTime(data.chatEndedAt, now)
    if (!time || chatEndedAt === null || chatEndedAt < time.startedAt || chatEndedAt > time.endedAt) {
        return { error: "Realtime turns require bounded start and end times" }
    }
    const firstChunkAt = data.firstChunkAt == null ? undefined : readTime(data.firstChunkAt, now)
    if (firstChunkAt === null || (firstChunkAt !== undefined && (firstChunkAt < time.startedAt || firstChunkAt > chatEndedAt))) {
        return { error: "Realtime first-chunk time must fall inside the model call" }
    }
    if (!isCount(data.step, MAX_STEPS) || data.step < 1) return { error: "Realtime turns require a step number" }
    if (data.responseId != null && (typeof data.responseId !== "string" || !PROVIDER_ID.test(data.responseId))) {
        return { error: "Realtime response ids must be short identifiers" }
    }
    if (typeof data.status !== "string" || !WORD.test(data.status) || typeof data.finishReason !== "string" || !WORD.test(data.finishReason)) {
        return { error: "Realtime turns require a status and finish reason" }
    }
    const usage = readUsage(data.usage)
    if (typeof usage === "string") return { error: usage }
    const rawTools = Array.isArray(data.tools) ? data.tools : []
    if (rawTools.length > MAX_TOOLS) return { error: "Realtime turns report at most 32 tool calls" }
    const tools: Tool[] = []
    for (const tool of rawTools) {
        const toolTime = isRecord(tool) ? readSpan(tool, "startedAt", "endedAt", MAX_TURN_MS, now) : null
        if (!toolTime || toolTime.startedAt < time.startedAt || toolTime.endedAt > time.endedAt ||
            typeof tool.callId !== "string" || !PROVIDER_ID.test(tool.callId) ||
            typeof tool.name !== "string" || !TOOL_NAME.test(tool.name) ||
            typeof tool.ok !== "boolean" || typeof tool.completed !== "boolean") {
            return { error: "Realtime tool calls are malformed" }
        }
        tools.push({ callId: tool.callId, name: tool.name, ok: tool.ok, completed: tool.completed, ...toolTime })
    }
    return {
        turn: {
            ...base, ...time, chatEndedAt, firstChunkAt, step: data.step, responseId: data.responseId ?? undefined,
            status: data.status, finishReason: data.finishReason, usage, tools,
        },
    }
}

function hex(sessionId: string, part: string, length: number) {
    const value = createHash("sha256").update(`zeit-realtime:${sessionId}:${part}`).digest("hex").slice(0, length)
    return /^0+$/.test(value) ? `${value.slice(0, -1)}1` : value
}

/** Deterministic ids so spans reported in separate requests share one trace. */
export function realtimeTraceIds(sessionId: string) {
    return {
        traceId: hex(sessionId, "trace", 32),
        rootSpanId: hex(sessionId, "root", 16),
        stepSpanId: (step: number) => hex(sessionId, `step:${step}`, 16),
    }
}

function routeAttributes(base: Base, directModel: string) {
    const route = VOICE_ROUTES[base.agent as keyof typeof VOICE_ROUTES]
    // The registry, not the caller, names the model and provider.
    const model: string = route.transport === "direct" ? directModel : route.model
    const attributes: Attributes = {
        "gen_ai.provider.name": route.transport === "gateway" ? "gateway" : "openai",
        "gen_ai.request.model": model,
        "gen_ai.conversation.id": base.conversationId ?? base.traceSessionId,
        "zeit.realtime.trace_session_id": base.traceSessionId,
        "zeit.realtime.transport": route.transport,
        "zeit.realtime.upstream_provider": route.provider.toLowerCase(),
    }
    return { model, attributes }
}

function usageAttributes(usage: Usage): Attributes {
    const attributes: Attributes = {
        "gen_ai.usage.input_tokens": usage.inputTokens,
        "gen_ai.usage.output_tokens": usage.outputTokens,
        "gen_ai.usage.input_text_tokens": usage.inputTextTokens,
        "gen_ai.usage.input_audio_tokens": usage.inputAudioTokens,
        "gen_ai.usage.cached_tokens": usage.cachedInputTokens,
        "gen_ai.usage.output_text_tokens": usage.outputTextTokens,
        "gen_ai.usage.output_audio_tokens": usage.outputAudioTokens,
    }
    return Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== undefined))
}

const seconds = (ms: number) => ms / 1000
// Epoch milliseconds as HrTime. A plain number earlier than the process start
// would be read as a performance.now() offset, and turns often predate the
// serverless instance that records them.
const at = (ms: number): HrTime => [Math.floor(ms / 1000), (ms % 1000) * 1_000_000]

export type RealtimeTraceDeps = {
    tracer: Tracer
    directModel: string
    /** The @ai-sdk/otel id bridge registered with the SDK, when there is one. */
    ids?: OpenTelemetryIdGenerator
}

export function getRealtimeTraceIds(): OpenTelemetryIdGenerator | undefined {
    return (globalThis as Record<string, unknown>)[REALTIME_TRACE_IDS_KEY] as OpenTelemetryIdGenerator | undefined
}

function remoteParent(traceId: string, spanId: string): Context {
    return trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId, traceFlags: TraceFlags.SAMPLED, isRemote: true })
}

function fail(span: Span, message: string) {
    span.setStatus({ code: SpanStatusCode.ERROR, message })
}

export function recordRealtimeTurn(turn: RealtimeTurn, { tracer, directModel, ids }: RealtimeTraceDeps) {
    const { model, attributes: base } = routeAttributes(turn, directModel)
    const traceIds = realtimeTraceIds(turn.traceSessionId)
    const finishReasons = [turn.finishReason]
    const startStep = () => tracer.startSpan(`step ${turn.step}`, {
        kind: SpanKind.INTERNAL,
        startTime: at(turn.startedAt),
        attributes: {
            ...base,
            "gen_ai.operation.name": "agent_step",
            "gen_ai.response.finish_reasons": finishReasons,
            ...usageAttributes(turn.usage),
        },
    }, ids ? remoteParent(traceIds.traceId, traceIds.rootSpanId) : ROOT_CONTEXT)
    const step = ids ? ids.withIds({ spanId: traceIds.stepSpanId(turn.step) }, startStep) : startStep()
    const stepContext = trace.setSpan(ROOT_CONTEXT, step)

    const chat = tracer.startSpan(`chat ${model}`, {
        kind: SpanKind.CLIENT,
        startTime: at(turn.startedAt),
        attributes: {
            ...base,
            "gen_ai.operation.name": "chat",
            "gen_ai.response.model": model,
            "gen_ai.response.finish_reasons": finishReasons,
            ...(turn.responseId && { "gen_ai.response.id": turn.responseId }),
            ...usageAttributes(turn.usage),
            "gen_ai.client.operation.duration": seconds(turn.chatEndedAt - turn.startedAt),
            ...(turn.firstChunkAt !== undefined && {
                "gen_ai.client.operation.time_to_first_chunk": seconds(turn.firstChunkAt - turn.startedAt),
            }),
            "zeit.realtime.response_status": turn.status,
        },
    }, stepContext)
    if (turn.finishReason === "error") fail(chat, "The voice provider failed the response.")
    chat.end(at(turn.chatEndedAt))

    for (const tool of turn.tools) {
        const span = tracer.startSpan(`execute_tool ${tool.name}`, {
            kind: SpanKind.INTERNAL,
            startTime: at(tool.startedAt),
            attributes: {
                "gen_ai.operation.name": "execute_tool",
                "gen_ai.tool.name": tool.name,
                "gen_ai.tool.call.id": tool.callId,
                "gen_ai.tool.type": "function",
                "gen_ai.execute_tool.duration": seconds(tool.endedAt - tool.startedAt),
                "zeit.realtime.tool_completed": tool.completed,
            },
        }, stepContext)
        if (!tool.completed) fail(span, "The tool returned no output before the next turn.")
        else if (!tool.ok) fail(span, "The tool reported an error.")
        span.end(at(tool.endedAt))
    }
    if (turn.finishReason === "error") fail(step, "The voice provider failed the response.")
    step.end(at(turn.endedAt))
}

export function recordRealtimeSession(session: RealtimeSession, { tracer, directModel, ids }: RealtimeTraceDeps) {
    const { model, attributes: base } = routeAttributes(session, directModel)
    const traceIds = realtimeTraceIds(session.traceSessionId)
    const start = () => tracer.startSpan(`invoke_agent ${model}`, {
        kind: SpanKind.INTERNAL,
        startTime: at(session.startedAt),
        attributes: {
            ...base,
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.agent.name": session.agent,
            "gen_ai.response.finish_reasons": session.finishReasons,
            ...usageAttributes(session.usage),
            "zeit.realtime.steps": session.steps,
            "zeit.realtime.errors": session.errors,
            ...(session.errorCodes.length && { "zeit.realtime.error_codes": session.errorCodes }),
            "zeit.realtime.end_reason": session.endReason,
        },
    }, ROOT_CONTEXT)
    const span = ids
        ? ids.withIds({ traceId: traceIds.traceId, spanId: traceIds.rootSpanId, samplingDecision: 2 }, start)
        : start()
    if (session.endReason === "error") fail(span, "The voice session ended with a connection error.")
    span.end(at(session.endedAt))
}
