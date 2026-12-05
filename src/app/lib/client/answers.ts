// Keep one finished answer in this browser's Results history, grading it first
// against the live Vercel docs when grading is on. Shared by Compare, Chat and
// Realtime voice so every model's answers land in one cross-run table.
import { DEFAULT_JUDGE_MODEL, type AnswerGrade, type AnswerKind, type AnswerSurface, type EvalRecord } from "@/app/lib/evaluation"
import { getReasoningModel } from "@/app/lib/models"
import { evalHistory, newRecordId } from "./history"
import { evaluateAnswer, type RetrievedDocument } from "./zeit"

export interface FinishedAnswer {
    kind: AnswerKind
    model: string
    label: string
    answer: string
    firstResponseMs: number | null
    totalMs: number | null
    costUsd: number | null
    outputTokens: number | null
}

/**
 * The judge chosen under Grading in Compare, or null when grading is off.
 * Chat and Realtime grade with the same setting, so one switch covers every tab.
 * Grading is off until someone turns it on: each grade is an extra paid model call.
 */
export function storedJudge(): string | null {
    try {
        const grade: unknown = JSON.parse(localStorage.getItem("zeit.compare.grade") ?? "false")
        if (grade !== true) return null
        const judge: unknown = JSON.parse(localStorage.getItem("zeit.compare.judge") ?? "null")
        return typeof judge === "string" && getReasoningModel(judge) ? judge : DEFAULT_JUDGE_MODEL
    } catch {
        return null
    }
}

export function recordAnswer(
    context: {
        surface: AnswerSurface
        question: string
        documents: RetrievedDocument[]
        judge: string | null
        signal?: AbortSignal
        /** Grading progress for the caller's own UI. */
        onGrade?: (state: { status: "pending" } | { status: "done"; grade: AnswerGrade } | { status: "error"; error: string }) => void
    },
    finished: FinishedAnswer,
) {
    const { answer, ...measured } = finished
    const base: Omit<EvalRecord, "score" | "verdict" | "docsCoverQuestion" | "judge"> = {
        ...measured,
        id: newRecordId(),
        at: new Date().toISOString(),
        surface: context.surface,
        question: context.question,
    }
    const keep = (grade: AnswerGrade | null) =>
        evalHistory.upsert({ ...base, score: grade?.score ?? null, verdict: grade?.verdict ?? null, docsCoverQuestion: grade?.docsCoverQuestion ?? null, judge: grade?.judge.model ?? null })
    if (!context.judge || !answer.trim()) {
        keep(null)
        return
    }
    context.onGrade?.({ status: "pending" })
    evaluateAnswer({ question: context.question, answer, kind: finished.kind, model: finished.model, judge: context.judge, documents: context.documents }, context.signal)
        .then((grade) => {
            context.onGrade?.({ status: "done", grade })
            keep(grade)
        })
        .catch((failure) => {
            if (context.signal?.aborted) return
            context.onGrade?.({ status: "error", error: failure instanceof Error ? failure.message : "Grading failed." })
            keep(null)
        })
}
