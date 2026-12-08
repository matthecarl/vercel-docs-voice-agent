import { getJudgeModel } from "@/app/lib/models"
import { readRequestObject, InvalidRequestError } from "@/app/lib/request-json"
import { describeModelError, recordModelUsage } from "@/app/lib/server/gateway"
import { DEFAULT_JUDGE_MODEL, type GradeReference } from "@/app/lib/evaluation"
import { gradeAnswer, type GradeDocument } from "@/app/lib/server/evaluation"

export const maxDuration = 90

const headers = { "Cache-Control": "private, no-store, max-age=0" }
const MAX_DOCUMENTS = 10

function readDocuments(value: unknown): GradeDocument[] | null {
    if (!Array.isArray(value) || value.length > MAX_DOCUMENTS) return null
    const documents: GradeDocument[] = []
    for (const item of value) {
        if (!item || typeof item !== "object") return null
        const { rank, title, url, passages } = item as Record<string, unknown>
        if (!Number.isInteger(rank) || (rank as number) < 1 || (rank as number) > MAX_DOCUMENTS) return null
        if (typeof title !== "string" || title.length > 300) return null
        if (url !== null && (typeof url !== "string" || url.length > 500)) return null
        if (!Array.isArray(passages) || passages.length > 4 || passages.some((passage) => typeof passage !== "string" || passage.length > 3000)) return null
        documents.push({ rank: rank as number, title, url: url as string | null, passages: passages as string[] })
    }
    return documents
}

// Optional golden-set expectation: { facts: string[0..8], shouldDecline: boolean }.
function readReference(value: unknown): GradeReference | null | undefined {
    if (value === undefined) return undefined
    if (!value || typeof value !== "object") return null
    const { facts, shouldDecline } = value as Record<string, unknown>
    if (typeof shouldDecline !== "boolean" || !Array.isArray(facts) || facts.length > 8) return null
    if (facts.some((fact) => typeof fact !== "string" || !fact.trim() || fact.length > 500)) return null
    if (!shouldDecline && !facts.length) return null
    return { facts: facts as string[], shouldDecline }
}

// POST /api/evaluate
// { question, answer, kind: "text" | "voice", model, judge?, documents: [{ rank, title, url, passages }], reference? }
// Grades one answer against the live Vercel docs pages for the retrieved
// documents (falling back to the indexed excerpt per page). Response: AnswerGrade.
export async function POST(request: Request) {
    let body: Record<string, unknown>
    try {
        body = await readRequestObject(request, 120_000)
    } catch (error) {
        const status = error instanceof InvalidRequestError ? error.status : 400
        return Response.json({ error: error instanceof Error ? error.message : "Invalid request." }, { status, headers })
    }

    const question = typeof body.question === "string" ? body.question.trim() : ""
    const answer = typeof body.answer === "string" ? body.answer.trim() : ""
    const kind = body.kind === "voice" ? "voice" : body.kind === "text" ? "text" : null
    const model = typeof body.model === "string" && body.model.length <= 100 ? body.model : null
    const judge = getJudgeModel(body.judge ?? DEFAULT_JUDGE_MODEL)
    const documents = readDocuments(body.documents)
    const reference = readReference(body.reference)
    if (reference === null) return Response.json({ error: "A reference needs up to 8 facts and a shouldDecline flag." }, { status: 400, headers })
    if (!question || question.length > 2000 || !answer || answer.length > 12_000 || !kind || !model || !documents) {
        return Response.json({ error: "Provide a question, an answer, its kind and model, and the retrieved documents." }, { status: 400, headers })
    }
    if (!judge) return Response.json({ error: "Choose a supported judge model." }, { status: 400, headers })

    const started = performance.now()
    try {
        const grade = await gradeAnswer({ question, answer, kind, documents, judge, signal: request.signal, ...(reference && { reference }) })
        recordModelUsage({
            operation: "evaluation",
            model: judge.id,
            ok: true,
            latencyMs: Math.round(performance.now() - started),
            attributes: {
                evaluated_model: model,
                evaluated_kind: kind,
                eval_verdict: grade.verdict,
                eval_score: grade.score,
                eval_docs_cover_question: grade.docsCoverQuestion,
                live_sources: grade.sources.filter((source) => source.checked === "live").length,
                cost_usd: grade.judge.costUsd ?? undefined,
            },
        })
        return Response.json(grade, { headers })
    } catch (error) {
        const failure = describeModelError(error, `Judge ${judge.label}`, request.signal)
        recordModelUsage({
            operation: "evaluation",
            model: judge.id,
            ok: false,
            cancelled: request.signal.aborted,
            latencyMs: Math.round(performance.now() - started),
            attributes: { evaluated_model: model, error_code: failure.code },
        })
        return Response.json({ error: failure.message, code: failure.code }, { status: failure.status, headers })
    }
}
