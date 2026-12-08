import { trace, type Attributes } from "@opentelemetry/api"
import { readRequestObject, InvalidRequestError } from "@/app/lib/request-json"
import { isSessionRating, toneReply } from "@/app/lib/outcomes"
import { capturesFullContent } from "@/app/lib/server/gateway"
import { assessTone } from "@/app/lib/server/tone"

export const maxDuration = 15

const headers = { "Cache-Control": "private, no-store, max-age=0" }
const tracer = trace.getTracer("zeit-docs-feedback")
const MAX_TEXT = 2000
const MAX_QUESTIONS = 3
const MAX_QUESTION_TEXT = 500

// POST /api/feedback
// { sessionId, surface: "chat" | "realtime", rating: "great" | "fine" | "bad", text, recentQuestions?: string[0..3] }
// "Tell us more" after a session rating. Reads the feedback's tone and answers
// with a fixed reply: thanks, a warm thanks, an apology, or (when the user is
// frustrated or asks for one) an offer of a person. Records a `zeit.feedback`
// span with the tone; the feedback text is recorded only when
// TELEMETRY_CAPTURE_FULL_CONTENT=true.
// Response: { action, reason, reply: { title, text }, tone, source }.
export async function POST(request: Request) {
    let body: Record<string, unknown>
    try {
        body = await readRequestObject(request, 16_000)
    } catch (error) {
        const status = error instanceof InvalidRequestError ? error.status : 400
        return Response.json({ error: error instanceof Error ? error.message : "Invalid request." }, { status, headers })
    }
    const { sessionId, surface, rating } = body
    const text = typeof body.text === "string" ? body.text.trim() : ""
    const recentQuestions = body.recentQuestions ?? []
    const valid =
        typeof sessionId === "string" &&
        /^[A-Za-z0-9_-]{4,64}$/.test(sessionId) &&
        (surface === "chat" || surface === "realtime") &&
        isSessionRating(rating) &&
        text.length > 0 &&
        text.length <= MAX_TEXT &&
        Array.isArray(recentQuestions) &&
        recentQuestions.length <= MAX_QUESTIONS &&
        recentQuestions.every((question) => typeof question === "string" && question.length <= MAX_QUESTION_TEXT)
    if (!valid) return Response.json({ error: "Provide the session, its rating, and feedback of up to 2,000 characters." }, { status: 400, headers })

    const assessment = await assessTone({
        text,
        kind: "feedback",
        rating,
        previous: recentQuestions as string[],
        signal: request.signal,
    })
    const reply = toneReply(assessment.action, assessment.reason === "asked_for_person")

    const attributes: Attributes = {
        "gen_ai.conversation.id": sessionId as string,
        "zeit.surface": surface,
        "zeit.feedback.rating": rating,
        "zeit.feedback.action": assessment.action,
        "zeit.feedback.source": assessment.source,
        "zeit.feedback.length": text.length,
        ...(assessment.reason && { "zeit.feedback.reason": assessment.reason }),
        ...(assessment.tone && {
            "zeit.feedback.sentiment": assessment.tone.sentiment,
            "zeit.feedback.frustration": assessment.tone.frustration,
            "zeit.feedback.profanity": assessment.tone.profanity,
            "zeit.feedback.sarcasm": assessment.tone.sarcasm,
            "zeit.feedback.wants_person": assessment.tone.wantsPerson,
        }),
        ...(capturesFullContent() && { "zeit.feedback.text": text }),
    }
    tracer.startSpan("zeit.feedback", { attributes }).end()
    console.info(
        "[zeit.feedback]",
        JSON.stringify({
            sessionId,
            surface,
            rating,
            action: assessment.action,
            reason: assessment.reason,
            source: assessment.source,
            tone: assessment.tone,
            length: text.length,
            at: new Date().toISOString(),
        }),
    )
    return Response.json({ ...assessment, reply }, { headers })
}
