// Browser-side timing for realtime voice sessions. It watches the normalized
// wire events both transports share (Gateway and direct WebRTC) and reports
// one `realtime_turn` per response and one `realtime_session` per connection.
// /api/telemetry turns them into spans shaped like @ai-sdk/otel's
// generateText trace: invoke_agent > step n > chat / execute_tool.
// Only timings, ids, statuses, token counts, and tool names leave the browser.
// This module has no imports so tests can load it directly.

export type RealtimeTraceUsage = {
    inputTokens?: number
    outputTokens?: number
    inputTextTokens?: number
    inputAudioTokens?: number
    cachedInputTokens?: number
    outputTextTokens?: number
    outputAudioTokens?: number
}

export type RealtimeTraceTool = {
    callId: string
    name: string
    startedAt: number
    endedAt: number
    ok: boolean
    completed: boolean
}

export type RealtimeTurnTrace = {
    traceSessionId: string
    agent: string
    conversationId?: string
    step: number
    responseId?: string
    startedAt: number
    firstChunkAt?: number
    chatEndedAt: number
    endedAt: number
    status: string
    finishReason: string
    usage?: RealtimeTraceUsage
    tools: RealtimeTraceTool[]
}

export type RealtimeSessionTrace = {
    traceSessionId: string
    agent: string
    conversationId?: string
    startedAt: number
    endedAt: number
    steps: number
    usage: { inputTokens: number; outputTokens: number }
    finishReasons: string[]
    errors: number
    endReason: string
}

type Sender = {
    turn: (turn: RealtimeTurnTrace) => void
    session: (session: RealtimeSessionTrace, final: { beacon: boolean }) => void
}

type OpenTool = { name: string; startedAt: number; endedAt?: number; ok?: boolean }
type PendingStep = Omit<RealtimeTurnTrace, "tools" | "endedAt"> & { tools: Map<string, OpenTool> }

const MAX_TOOLS_PER_STEP = 32
const CHUNK_EVENTS = new Set([
    "response.output_audio_transcript.delta",
    "response.output_text.delta",
    "response.output_audio.delta",
    "output_audio_buffer.started",
])

function count(value: unknown): number | undefined {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function readUsage(usage: any): RealtimeTraceUsage | undefined {
    if (!usage || typeof usage !== "object") return undefined
    const result: RealtimeTraceUsage = {
        inputTokens: count(usage.input_tokens),
        outputTokens: count(usage.output_tokens),
        inputTextTokens: count(usage.input_token_details?.text_tokens),
        inputAudioTokens: count(usage.input_token_details?.audio_tokens),
        cachedInputTokens: count(usage.input_token_details?.cached_tokens),
        outputTextTokens: count(usage.output_token_details?.text_tokens),
        outputAudioTokens: count(usage.output_token_details?.audio_tokens),
    }
    return Object.values(result).some((value) => value !== undefined) ? result : undefined
}

// AI SDK finish reasons, so realtime turns read like generateText steps.
function finishReason(response: any, hasToolCalls: boolean): string {
    const status = response?.status
    if (status === "completed") return hasToolCalls ? "tool-calls" : "stop"
    if (status === "failed") return "error"
    if (status === "incomplete") {
        const reason = response?.status_details?.reason
        if (reason === "max_output_tokens") return "length"
        if (reason === "content_filter") return "content-filter"
    }
    return "other"
}

function toolFailed(output: unknown): boolean {
    if (typeof output !== "string") return false
    try {
        const parsed = JSON.parse(output)
        return !!parsed && typeof parsed === "object" && "error" in parsed && !!parsed.error
    } catch {
        return false
    }
}

export class RealtimeTraceRecorder {
    private readonly startedAt: number
    private conversationId?: string
    private steps = 0
    private errors = 0
    private inputTokens = 0
    private outputTokens = 0
    private readonly finishReasons = new Set<string>()
    private requestedAt?: number
    private activeResponse?: string
    private readonly responses = new Map<string, { startedAt: number; firstChunkAt?: number }>()
    private pending: PendingStep | null = null
    private ended = false

    constructor(
        private readonly options: { traceSessionId: string; agent: string; send: Sender; now?: () => number },
    ) {
        this.startedAt = this.now()
    }

    private now() {
        return this.options.now?.() ?? Date.now()
    }

    // Telemetry must never interrupt the voice pipeline that feeds it.
    private report(send: () => void) {
        try {
            send()
        } catch (error) {
            console.warn("Realtime trace was not reported:", error)
        }
    }

    /** Outgoing client events, before they reach the transport. */
    observeClient(event: any) {
        if (this.ended || !event || typeof event !== "object") return
        if (event.type === "response.create") {
            this.requestedAt ??= this.now()
        } else if (event.type === "conversation.item.create" && event.item?.type === "function_call_output") {
            const tool = this.pending?.tools.get(event.item.call_id)
            if (!tool || tool.endedAt !== undefined) return
            tool.endedAt = this.now()
            tool.ok = !toolFailed(event.item.output)
            if ([...this.pending!.tools.values()].every((candidate) => candidate.endedAt !== undefined)) this.flush()
        }
    }

    /** Normalized server events from either transport. */
    observeServer(event: any) {
        if (this.ended || !event || typeof event !== "object") return
        const at = this.now()
        switch (event.type) {
            case "session.created":
                if (typeof event.session?.id === "string") this.conversationId ??= event.session.id
                return
            case "response.created": {
                const id = event.response?.id
                if (typeof id !== "string" || this.responses.has(id)) return
                // A new model call ends the previous step even if a tool never answered.
                this.flush()
                this.responses.set(id, { startedAt: Math.min(this.requestedAt ?? at, at) })
                this.requestedAt = undefined
                this.activeResponse = id
                return
            }
            case "response.done":
                this.completeResponse(event.response, at)
                return
            case "error":
                this.errors++
                return
        }
        if (CHUNK_EVENTS.has(event.type)) {
            const id = typeof event.response_id === "string" ? event.response_id : this.activeResponse
            const response = id ? this.responses.get(id) : undefined
            if (response) response.firstChunkAt ??= at
        }
    }

    private completeResponse(response: any, at: number) {
        const id = typeof response?.id === "string" ? response.id : undefined
        const started = id ? this.responses.get(id) : undefined
        if (id) this.responses.delete(id)
        if (this.activeResponse === id) this.activeResponse = undefined
        const startedAt = started?.startedAt ?? Math.min(this.requestedAt ?? at, at)
        if (!started) this.requestedAt = undefined
        const calls = (Array.isArray(response?.output) ? response.output : [])
            .filter((item: any) => item?.type === "function_call" && typeof item.call_id === "string" && typeof item.name === "string")
            .slice(0, MAX_TOOLS_PER_STEP)
        this.flush()
        const usage = readUsage(response?.usage)
        this.pending = {
            traceSessionId: this.options.traceSessionId,
            agent: this.options.agent,
            conversationId: this.conversationId,
            step: ++this.steps,
            responseId: id,
            startedAt,
            firstChunkAt: started?.firstChunkAt,
            chatEndedAt: at,
            status: typeof response?.status === "string" ? response.status : "unknown",
            finishReason: finishReason(response, calls.length > 0),
            usage,
            tools: new Map(calls.map((call: any) => [call.call_id, { name: call.name, startedAt: at }])),
        }
        // Tool-calling turns wait for their outputs so execute_tool spans get real durations.
        if (calls.length === 0 || response?.status !== "completed") this.flush()
    }

    private flush() {
        const step = this.pending
        if (!step) return
        this.pending = null
        const at = this.now()
        const tools = [...step.tools.entries()].map(([callId, tool]) => ({
            callId,
            name: tool.name,
            startedAt: tool.startedAt,
            endedAt: tool.endedAt ?? at,
            ok: tool.ok ?? false,
            completed: tool.endedAt !== undefined,
        }))
        const endedAt = Math.max(step.chatEndedAt, ...tools.map((tool) => tool.endedAt))
        this.inputTokens += step.usage?.inputTokens ?? 0
        this.outputTokens += step.usage?.outputTokens ?? 0
        this.finishReasons.add(step.finishReason)
        this.report(() => this.options.send.turn({ ...step, endedAt, tools }))
    }

    /** Close the session span. Safe to call more than once; only the first call reports. */
    end(endReason: string, { beacon = false } = {}) {
        if (this.ended) return
        this.flush()
        // A response that never finished still took model time; report it as an interrupted step.
        for (const id of [...this.responses.keys()]) {
            this.completeResponse({ id, status: "cancelled", output: [] }, this.now())
        }
        this.ended = true
        this.report(() => this.options.send.session({
            traceSessionId: this.options.traceSessionId,
            agent: this.options.agent,
            conversationId: this.conversationId,
            startedAt: this.startedAt,
            endedAt: this.now(),
            steps: this.steps,
            usage: { inputTokens: this.inputTokens, outputTokens: this.outputTokens },
            finishReasons: [...this.finishReasons],
            errors: this.errors,
            endReason,
        }, { beacon }))
    }
}
