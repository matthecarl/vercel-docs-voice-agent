// Joins the eve Chat agent's session stream to Chat's per-question records.
// useEveAgent owns the conversation (messages, streaming, Stop); this module
// reads what the Chat UI shows and measures from it: each turn's answer text and
// search_docs sources and report_docs_gap reasons from `messages`, and its model, usage, cost, and outcome
// from stream events. Pure, so it is tested without a browser.
import type { EveMessage } from "eve/react"
import { DOCS_GAP_TOOL, isDocsGapReason, type DocsGapReason } from "../outcomes"
import type { AnswerMetrics, RetrievalPayload } from "./zeit"

export interface EveTurnInfo {
    model: string | null
    inputTokens: number | null
    outputTokens: number | null
    costUsd: number | null
    finishReason: string | null
    outcome: "completed" | "failed" | "cancelled" | null
    error: ChatError | null
}

export interface EveChatLog {
    /** delivery id (returned by send) to the turn eve ran it in. */
    turnByDelivery: Record<string, string>
    turns: Record<string, EveTurnInfo>
}

export interface ChatError {
    code?: string
    message: string
}

export const emptyEveChatLog = (): EveChatLog => ({ turnByDelivery: {}, turns: {} })

const emptyTurn = (): EveTurnInfo => ({ model: null, inputTokens: null, outputTokens: null, costUsd: null, finishReason: null, outcome: null, error: null })

const add = (total: number | null, value: number | undefined) => (typeof value === "number" ? (total ?? 0) + value : total)

interface StreamEvent {
    type: string
    scope?: { turnId?: string }
    data?: unknown
}

/** Map an eve error to a safe, user-facing description, using the codes Chat already shows. */
export function describeTurnError(info: { code?: string; message?: string } | undefined, label: string): ChatError {
    const text = `${info?.code ?? ""} ${info?.message ?? ""}`
    if (/no_providers_available|not available on (?:this|your) .*plan|requires? credits/i.test(text)) {
        return { code: "plan_restricted", message: `${label} is not available on this AI Gateway plan. Add AI Gateway credits or choose another model.` }
    }
    if (/rate.?limit|\b429\b/i.test(text)) return { code: "rate_limited", message: `${label} is rate limited right now. Try again shortly.` }
    if (/model_not_found|no such model|\b404\b/i.test(text)) return { code: "model_unavailable", message: `${label} is not available through AI Gateway right now.` }
    if (/timed? ?out|timeout/i.test(text)) return { code: "timeout", message: `${label} did not respond in time.` }
    if (/unauthori[sz]ed|authentication|no credentials|\b401\b/i.test(text)) {
        return { code: "unauthorized", message: "AI Gateway did not authorize this request. Check the agent's AI Gateway credentials." }
    }
    return { code: "upstream_error", message: `${label} is temporarily unavailable.` }
}

/** Fold one eve stream event into the log. Returns the same object when nothing changed. */
export function reduceEveEvent(log: EveChatLog, event: StreamEvent, label = "The model"): EveChatLog {
    const data = (event.data ?? {}) as Record<string, any>
    if (event.type === "delivery.consumed" && data.deliveryId && data.turnId) {
        return {
            turnByDelivery: { ...log.turnByDelivery, [data.deliveryId]: data.turnId },
            turns: log.turns[data.turnId] ? log.turns : { ...log.turns, [data.turnId]: emptyTurn() },
        }
    }
    // A failed model call ends the session; the error arrives on model.settled and
    // session.ended, while the turn itself settles as cancelled.
    const turnId: string | undefined = data.turnId ?? event.scope?.turnId ?? (event.type === "session.ended" ? data.cause?.turnId : undefined)
    if (!turnId) return log
    const turn = log.turns[turnId] ?? emptyTurn()
    let next: EveTurnInfo | null = null
    if (event.type === "model.started") next = { ...turn, model: data.modelId ?? turn.model }
    else if (event.type === "model.settled") {
        const error = data.outcome === "failed" ? describeTurnError(data.error, label) : data.outcome === "completed" ? null : turn.error
        next = { ...turn, finishReason: data.finishReason ?? turn.finishReason, error }
    }
    else if (event.type === "usage.recorded" && data.usage) {
        next = {
            ...turn,
            inputTokens: add(turn.inputTokens, data.usage.inputTokens),
            outputTokens: add(turn.outputTokens, data.usage.outputTokens),
            costUsd: add(turn.costUsd, data.usage.costUsd),
        }
    } else if (event.type === "turn.settled") {
        const outcome = data.outcome === "cancelled" && turn.error ? "failed" : data.outcome
        next = { ...turn, outcome, error: outcome === "failed" ? (data.error ? describeTurnError(data.error, label) : turn.error ?? describeTurnError(undefined, label)) : null }
    } else if (event.type === "session.ended" && data.outcome === "failed" && turn.outcome !== "completed") {
        next = { ...turn, outcome: "failed", error: turn.error ?? describeTurnError(data.error, label) }
    }
    return next ? { ...log, turns: { ...log.turns, [turnId]: next } } : log
}

export interface TurnAnswer {
    text: string
    retrieval: RetrievalPayload | null
    /** search_docs is running or has not returned yet. */
    searching: boolean
    /** What the model reported with report_docs_gap in this turn, once each. */
    docsGaps: DocsGapReason[]
}

/** The answer text, the latest search_docs result, and the docs-gap reports of one eve turn. */
export function turnAnswer(messages: readonly EveMessage[], turnId: string | undefined): TurnAnswer {
    let text = ""
    let retrieval: RetrievalPayload | null = null
    let searching = false
    const docsGaps: DocsGapReason[] = []
    if (!turnId) return { text, retrieval, searching, docsGaps }
    for (const message of messages) {
        if (message.role !== "assistant" || message.metadata?.turnId !== turnId) continue
        for (const part of message.parts) {
            if (part.type === "text") text += part.text
            else if (part.type === "tool" && part.name === "search_docs") {
                const output = part.output as Partial<RetrievalPayload> | undefined
                if (part.state === "completed" && output && Array.isArray(output.documents)) {
                    retrieval = {
                        query: output.query ?? "",
                        index: output.index ?? "",
                        strategy: "hybrid-linear",
                        latencyMs: output.latencyMs ?? 0,
                        documents: output.documents,
                    }
                    searching = false
                } else if (part.state !== "failed" && part.state !== "cancelled" && part.state !== "rejected") searching = true
            } else if (part.type === "tool" && part.name === DOCS_GAP_TOOL && part.state === "completed") {
                const reason = (part.input as { reason?: unknown } | undefined)?.reason
                if (isDocsGapReason(reason) && !docsGaps.includes(reason)) docsGaps.push(reason)
            }
        }
    }
    return { text, retrieval, searching, docsGaps }
}

/** Answer metrics in the shape Chat and Results already use. Latency is measured in the browser. */
export function turnMetrics(info: EveTurnInfo | undefined, answer: TurnAnswer, timing: { firstTokenMs: number | null; totalMs: number }): AnswerMetrics {
    const inputTokens = info?.inputTokens ?? null
    const outputTokens = info?.outputTokens ?? null
    return {
        retrievalMs: answer.retrieval?.latencyMs ?? 0,
        timeToFirstTokenMs: timing.firstTokenMs,
        totalMs: timing.totalMs,
        inputTokens,
        outputTokens,
        totalTokens: inputTokens === null && outputTokens === null ? null : (inputTokens ?? 0) + (outputTokens ?? 0),
        reasoningTokens: null,
        costUsd: info?.costUsd ?? null,
        finishReason: info?.finishReason ?? null,
        responseModel: info?.model ?? null,
        resolvedProvider: null,
        generationId: null,
    }
}
