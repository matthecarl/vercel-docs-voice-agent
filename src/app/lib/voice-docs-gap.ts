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
