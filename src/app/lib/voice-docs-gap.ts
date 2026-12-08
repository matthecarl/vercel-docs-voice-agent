// Which voice answers missed the Vercel docs, read from the call transcript. Browser-safe.
import { looksUnansweredVoice } from "./outcomes"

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
