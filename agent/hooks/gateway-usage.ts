import { defineState } from "eve/context"
import { defineHook } from "eve/hooks"
import { recordGatewayMetrics } from "../../src/app/lib/server/gateway"

// Chat model calls feed the same gateway.* metrics and [zeit.usage] log line as the
// Compare route, so the Admin dashboard's error rate and cost cover both surfaces.
// eve's own OpenTelemetry spans (invoke_agent > chat > execute_tool) carry the rest.
const runs = defineState("zeit.chat-runs", () => ({} as Record<string, { model: string; startedAt: number }>))

export default defineHook({
    events: {
        "model.started"(event, ctx) {
            const { runId, modelId } = event.data
            runs.update((state) => ({ ...state, [runId]: { model: modelId, startedAt: ctx.now.getTime() } }))
        },
        "model.settled"(event, ctx) {
            const { runId, outcome, finishReason } = event.data
            const run = runs.get()[runId]
            if (!run) return
            runs.update((state) => {
                const rest = { ...state }
                delete rest[runId]
                return rest
            })
            const latencyMs = Math.max(0, ctx.now.getTime() - run.startedAt)
            recordGatewayMetrics({
                operation: "chat",
                model: run.model,
                ok: outcome === "completed",
                cancelled: outcome === "interrupted" || outcome === "abandoned",
                latencyMs,
            })
            console.info("[zeit.usage]", JSON.stringify({ operation: "chat", model: run.model, outcome, finishReason, latencyMs, sessionId: ctx.session.id, at: ctx.now.toISOString() }))
        },
        "usage.recorded"(event, ctx) {
            const { inputTokens, outputTokens, costUsd } = event.data.usage
            console.info("[zeit.usage]", JSON.stringify({ operation: "chat", inputTokens, outputTokens, costUsd: costUsd ?? null, sessionId: ctx.session.id, at: ctx.now.toISOString() }))
        },
    },
})
