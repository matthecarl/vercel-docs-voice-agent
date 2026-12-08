// Which voice answers missed the Vercel docs, read from the call transcript. Browser-safe.
import { DOCS_GAP_TOOL, isDocsGapReason, looksUnansweredVoice, type DocsGapReason } from "./outcomes"

/** The transcript fields this check reads (a subset of TranscriptItem). */
export interface VoiceTranscriptItem {
    itemId: string
    type: string
    role?: string
    title?: string
    status?: string
    isHidden?: boolean
    data?: Record<string, any>
}

export interface VoiceAnswerCheck {
    /** The assistant message checked. */
    replyId: string
    /** The caller question it answers. */
    questionId: string
    /** Its docs searches found nothing, or it opens by saying the docs do not cover the question. */
    unanswered: boolean
}

const SEARCH_RESULT = "Function result: searchVercelDocs"
const GAP_RESULT = `Function result: ${DOCS_GAP_TOOL}`

/**
 * Every finished assistant message with the caller question it answers. It
 * reads the transcript, not playback, so a spoken answer is checked once its
 * text is final, whichever model or transport spoke it, even if the caller
 * interrupted it. A reply is left out until its question is transcribed
 * (`isQuestion`). Docs count across every search after the question, so a
 * later empty search does not undo an earlier one that found the sources; with
 * no search (a greeting, a follow-up), only the reply's words count.
 */
export function voiceAnswerChecks<T extends VoiceTranscriptItem>(items: T[], isQuestion: (item: T) => boolean): VoiceAnswerCheck[] {
    const checks: VoiceAnswerCheck[] = []
    let question: T | null = null
    let found: number | null = null
    for (const item of items) {
        if (item.isHidden) continue
        if (item.type === "MESSAGE" && item.role === "user" && item.title?.trim()) {
            question = item
            found = null
        } else if (item.type === "BREADCRUMB" && item.title === SEARCH_RESULT && question) {
            const results = item.data?.result?.results
            found = (found ?? 0) + (Array.isArray(results) ? results.length : 0)
        } else if (item.type === "MESSAGE" && item.role === "assistant" && item.status === "DONE" && item.title?.trim() && question && isQuestion(question)) {
            checks.push({ replyId: item.itemId, questionId: question.itemId, unanswered: looksUnansweredVoice(item.title, found) })
        }
    }
    return checks
}

export interface VoiceDocsGap {
    /** The tool-result breadcrumb. */
    reportId: string
    /** The caller question it reports on: the latest one before the call. */
    questionId: string
    reason: DocsGapReason
}

/**
 * Each report_docs_gap call the voice model made, with the caller question it
 * reports on. The model's own report is the main docs-gap signal;
 * voiceAnswerChecks reads the reply's words as the fallback. A report is left out
 * until its question is transcribed (`isQuestion`).
 */
export function voiceDocsGaps<T extends VoiceTranscriptItem>(items: T[], isQuestion: (item: T) => boolean): VoiceDocsGap[] {
    const gaps: VoiceDocsGap[] = []
    let question: T | null = null
    for (const item of items) {
        if (item.isHidden) continue
        if (item.type === "MESSAGE" && item.role === "user" && item.title?.trim()) question = item
        else if (item.type === "BREADCRUMB" && item.title === GAP_RESULT && question && isQuestion(question) && isDocsGapReason(item.data?.reason)) {
            gaps.push({ reportId: item.itemId, questionId: question.itemId, reason: item.data.reason })
        }
    }
    return gaps
}

/** What Realtime has already acted on, so each report, reply and question counts once. */
export interface VoiceGapLedger {
    reports: Set<string>
    replies: Set<string>
    /** Questions whose docs-gap outcome is decided: counted unanswered, or reported out of scope. */
    settled: Set<string>
}

export interface VoiceGapSignal {
    questionId: string
    reason: "unknown_answer" | "asked_for_person"
}

/**
 * The docs-gap signals that are new since the last call. The model's own
 * reports go first, and the reply's wording is checked only for a question with
 * no report, so an out_of_scope report holds even when a late transcription
 * makes it and the reply eligible at once. A report that arrives after its
 * reply was already checked cannot take back that offer. With no ledger yet
 * (the view just mounted), everything already on screen is recorded as handled.
 */
export function voiceGapSignals<T extends VoiceTranscriptItem>(
    items: T[],
    isQuestion: (item: T) => boolean,
    ledger: VoiceGapLedger | null,
): { ledger: VoiceGapLedger; signals: VoiceGapSignal[] } {
    const reports = voiceDocsGaps(items, isQuestion)
    const checks = voiceAnswerChecks(items, isQuestion)
    if (!ledger) {
        return { ledger: { reports: new Set(reports.map((report) => report.reportId)), replies: new Set(checks.map((check) => check.replyId)), settled: new Set() }, signals: [] }
    }
    const signals: VoiceGapSignal[] = []
    const reported = new Set(reports.map((report) => report.questionId))
    for (const report of reports) {
        if (ledger.reports.has(report.reportId)) continue
        ledger.reports.add(report.reportId)
        if (report.reason === "asked_for_person") {
            signals.push({ questionId: report.questionId, reason: "asked_for_person" })
            continue
        }
        if (ledger.settled.has(report.questionId)) continue
        ledger.settled.add(report.questionId)
        if (report.reason === "not_in_docs") signals.push({ questionId: report.questionId, reason: "unknown_answer" })
    }
    for (const check of checks) {
        if (ledger.replies.has(check.replyId)) continue
        ledger.replies.add(check.replyId)
        if (!check.unanswered || reported.has(check.questionId) || ledger.settled.has(check.questionId)) continue
        ledger.settled.add(check.questionId)
        signals.push({ questionId: check.questionId, reason: "unknown_answer" })
    }
    return { ledger, signals }
}
