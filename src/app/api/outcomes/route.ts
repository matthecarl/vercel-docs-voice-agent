import { trace } from "@opentelemetry/api"
import type { Attributes } from "@opentelemetry/api"
import { readRequestObject, InvalidRequestError } from "@/app/lib/request-json"
import { isAnswerFeedback, isEscalationChannel, isEscalationReason, isOutcomeSurface, isSessionOutcome, isSessionRating, isToneAction, SWITCH_REASONS } from "@/app/lib/outcomes"
import { collectSessionOutcome } from "@/app/lib/server/dashboard-store"

const headers = { "Cache-Control": "private, no-store, max-age=0" }
const tracer = trace.getTracer("zeit-docs-outcomes")

const MODEL_ID = /^[A-Za-z0-9._/-]{1,100}$/

const VALUE_CHECKS: Record<string, (value: unknown) => boolean> = {
    rating: isSessionRating,
    answer_feedback: isAnswerFeedback,
    escalation: isEscalationChannel,
    // A handoff offer shown to the user, by reason; with escalation events this gives an acceptance rate per reason.
    escalation_offer: isEscalationReason,
    // The reply chosen for "Tell us more" feedback (the text itself goes to /api/feedback, never here).
    feedback: isToneAction,
    // "Try another model" shown, by reason; model_switch is the switch taken (value: the new model, model: the old one).
    switch_offer: (value) => isEscalationReason(value) && SWITCH_REASONS.includes(value),
    model_switch: (value) => typeof value === "string" && MODEL_ID.test(value),
    outcome: isSessionOutcome,
}

// POST /api/outcomes
// { sessionId, surface: "chat" | "realtime" | "compare", event: "rating" | "answer_feedback" | "escalation" | "escalation_offer" | "feedback" | "outcome", value, model, questions }
// Records one session outcome signal as a `zeit.outcome` span and a
// `[zeit.outcome]` log line, so resolution, escalation, and rating rates can be
// charted per model alongside cost and latency. No question or answer text is accepted.
export async function POST(request: Request) {
    let body: Record<string, unknown>
    try {
        body = await readRequestObject(request, 2_000)
    } catch (error) {
        const status = error instanceof InvalidRequestError ? error.status : 400
        return Response.json({ error: error instanceof Error ? error.message : "Invalid request." }, { status, headers })
    }
    const { sessionId, surface, event, value, model, questions, observedAt } = body
    const valid =
        typeof sessionId === "string" &&
        /^[A-Za-z0-9_-]{4,64}$/.test(sessionId) &&
        isOutcomeSurface(surface) &&
        typeof event === "string" &&
        event in VALUE_CHECKS &&
        VALUE_CHECKS[event](value) &&
        (model === null || (typeof model === "string" && MODEL_ID.test(model))) &&
        Number.isInteger(questions) &&
        (questions as number) >= 0 &&
        (questions as number) <= 1000
    if (!valid) return Response.json({ error: "Invalid outcome event." }, { status: 400, headers })

    const attributes: Attributes = {
        "gen_ai.conversation.id": sessionId as string,
        "zeit.surface": surface as string,
        "zeit.outcome.event": event as string,
        "zeit.outcome.value": value as string,
        "zeit.outcome.questions": questions as number,
        ...(model ? { "gen_ai.request.model": model as string } : {}),
    }
    tracer.startSpan("zeit.outcome", { attributes }).end()
    console.info("[zeit.outcome]", JSON.stringify({ sessionId, surface, event, value, model, questions, at: new Date().toISOString() }))
    if (event === "outcome" && (surface === "chat" || surface === "realtime") && isSessionOutcome(value) && typeof sessionId === "string") {
        const now = Date.now()
        const at = typeof observedAt === "number" && Number.isSafeInteger(observedAt) && observedAt >= now - 86_400_000 && observedAt <= now + 60_000
            ? observedAt : now
        try {
            collectSessionOutcome(sessionId, surface, value, at)
        } catch {
            // Analytics must not interrupt feedback.
        }
    }
    return new Response(null, { status: 204, headers })
}
