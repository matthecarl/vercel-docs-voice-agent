import { readRequestObject, InvalidRequestError } from "@/app/lib/request-json"
import { assessTone } from "@/app/lib/server/tone"

export const maxDuration = 15

const headers = { "Cache-Control": "private, no-store, max-age=0" }
const MAX_TEXT = 2000
const MAX_PREVIOUS = 2
const MAX_PREVIOUS_TEXT = 500

// POST /api/tone
// { text, previous?: string[0..2], voice?: boolean }
// Reads the tone of one conversation question so a frustrated user can be
// offered a person. The browser calls it only when its own scan finds a cue;
// the server checks again and skips the model when there is none.
// Response: { action, reason, tone, source } (see ToneAssessment).
export async function POST(request: Request) {
    let body: Record<string, unknown>
    try {
        body = await readRequestObject(request, 8_000)
    } catch (error) {
        const status = error instanceof InvalidRequestError ? error.status : 400
        return Response.json({ error: error instanceof Error ? error.message : "Invalid request." }, { status, headers })
    }
    const text = typeof body.text === "string" ? body.text.trim() : ""
    const previous = body.previous ?? []
    const voice = body.voice ?? false
    const valid =
        text.length > 0 &&
        text.length <= MAX_TEXT &&
        Array.isArray(previous) &&
        previous.length <= MAX_PREVIOUS &&
        previous.every((question) => typeof question === "string" && question.length <= MAX_PREVIOUS_TEXT) &&
        typeof voice === "boolean"
    if (!valid) return Response.json({ error: "Provide the question text (up to 2,000 characters) and up to 2 previous questions." }, { status: 400, headers })

    const assessment = await assessTone({ text, kind: "question", previous: previous as string[], voice, signal: request.signal })
    return Response.json(assessment, { headers })
}
