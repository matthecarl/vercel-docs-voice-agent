import { transcriptOf, type TranscriptMessage } from "eve/client"
import { sessions } from "eve/server"

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
const MAX_MESSAGES = 40

/**
 * The conversation to carry into a new session: user questions that got an answer, and the
 * answers. A question whose turn failed, or that is about to be retried with another model,
 * has no answer after it, so it is left out rather than asked twice.
 */
export function answeredHistory(messages: readonly TranscriptMessage[]) {
    return messages
        .filter((message, index) => message.role === "assistant" || messages[index + 1]?.role === "assistant")
        .map(({ role, text }) => ({ role, text }))
}

/**
 * Reads an earlier session of the same principal and returns its answered conversation, or
 * nothing when the session is unknown, unreadable, or was started by someone else.
 */
export async function priorHistory(sessionId: unknown, principalId: string | undefined) {
    if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId) || !principalId) return []
    const events = []
    try {
        for await (const event of sessions.attach(sessionId).stream({ startIndex: -2000, follow: false, signal: AbortSignal.timeout(5_000) })) {
            events.push(event)
        }
    } catch (error) {
        console.warn("[zeit.chat] could not read the earlier session", error instanceof Error ? error.name : "unknown")
        return []
    }
    const admitted = events.find((event) => event.type === "delivery.admitted")
    const owner = admitted?.type === "delivery.admitted" ? admitted.data.principal?.id : undefined
    if (owner !== principalId) return []
    return answeredHistory(transcriptOf(events, { maxMessages: MAX_MESSAGES }).messages)
}
