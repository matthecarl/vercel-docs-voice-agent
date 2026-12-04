// Session outcomes for the docs assistant. An outcome is the proxy for value:
// a session that resolved the user's question (they said an answer helped, or
// rated the session great or fine) is the unit you would pay for under
// outcome-based pricing. Escalations and unresolved sessions are not.
// Browser-safe: no credentials, no server imports.

export type SessionRating = "great" | "fine" | "bad"
export type AnswerFeedback = "helpful" | "not_helpful"
export type EscalationChannel = "person" | "email"
export type SessionOutcome = "resolved" | "escalated" | "unresolved" | "open"
export type EscalationReason = "unknown_answer" | "not_helpful" | "bad_rating" | "repeated_questions"
/** Chat, a live Realtime voice session, or one voice model's answer in Compare. */
export type OutcomeSurface = "chat" | "realtime" | "compare"

export const SESSION_RATINGS: { id: SessionRating; label: string }[] = [
    { id: "great", label: "Great" },
    { id: "fine", label: "Fine" },
    { id: "bad", label: "Bad" },
]

export const OUTCOME_LABELS: Record<SessionOutcome, string> = {
    resolved: "Resolved",
    escalated: "Escalated",
    unresolved: "Unresolved",
    open: "No signal",
}

export const isSessionRating = (value: unknown): value is SessionRating => value === "great" || value === "fine" || value === "bad"
export const isAnswerFeedback = (value: unknown): value is AnswerFeedback => value === "helpful" || value === "not_helpful"
export const isEscalationChannel = (value: unknown): value is EscalationChannel => value === "person" || value === "email"
export const isOutcomeSurface = (value: unknown): value is OutcomeSurface => value === "chat" || value === "realtime" || value === "compare"
export const isSessionOutcome = (value: unknown): value is SessionOutcome =>
    value === "resolved" || value === "escalated" || value === "unresolved" || value === "open"

/** Offer a person after this many questions in a row without a resolution signal, and again at each multiple. */
export const UNRESOLVED_QUESTION_LIMIT = 3

// Phrases a grounded answer uses when the retrieved docs do not answer the
// question (the shared system prompt tells every model to say so plainly).
// Each pattern needs the docs themselves to be what falls short. A negative
// fact taken from the docs ("the docs say Edge Functions do not include…",
// "SAML is not included in the Pro plan") is an answer, not a non-answer.
const DOCS = "(?:excerpts?|documentation|docs|passages?|sources?)"
const UNANSWERED_PATTERNS = [
    // "The excerpts (provided) do not cover…": the negation belongs to the docs, not to a clause they report.
    new RegExp(
        `\\b${DOCS}(?:\\s+(?:provided|above|below|here|retrieved|available|given|supplied|shared|themselves|itself|also|simply|unfortunately|currently|explicitly|specifically|directly|I (?:have|was given|can see|received)))*\\s+(?:do(?:es)? not|did not|don['’]t|doesn['’]t|didn['’]t)\\b[^.]{0,40}?\\b(?:cover|answer|mention|include|contain|say|address|describe|explain|specify|provide|discuss|list|state|detail|have)`,
        "i",
    ),
    /\bI (?:do not|don['’]t|cannot|can['’]t|could not|couldn['’]t) (?:find|know|answer|see|confirm)\b/i,
    // "no information about…", "no details on…": not "no specific documentation limit".
    /\bno (?:relevant |specific |direct |explicit )?(?:information|details?|documentation|guidance|mention)\b(?:\s+(?:is|was|are|were))?\s+(?:on|about|regarding|for|of|in|available|provided|found|covering)\b/i,
    // "not covered in the excerpts": not "not included in the Hobby plan".
    new RegExp(
        `(?:\\bnot|n['’]t) (?:covered|mentioned|documented|addressed|described|included|specified|explained|stated|found|available) (?:in|by) (?:the |these |those |this |any of the )?(?:provided |retrieved |available |given |above )?(?:Vercel(?:['’]s)? )?${DOCS}\\b`,
        "i",
    ),
    new RegExp(`\\bnone of the (?:provided |retrieved |available |given |above )?${DOCS}\\b`, "i"),
]

/**
 * True when an answer looks like "the docs don't cover this": nothing was
 * retrieved, the answer is empty, or its opening says the docs do not answer.
 * Only the opening is checked, because the prompt asks models to lead with the
 * answer and a caveat later in a useful answer is not a non-answer.
 */
export function looksUnanswered(answer: string, retrievedDocuments: number): boolean {
    const text = answer.trim()
    if (retrievedDocuments === 0 || !text) return true
    const opening = text.slice(0, 400)
    return UNANSWERED_PATTERNS.some((pattern) => pattern.test(opening))
}

export interface TurnSignal {
    /** The answer failed, was empty, or said the docs do not answer the question. */
    unanswered: boolean
    feedback?: AnswerFeedback
}

export interface SessionSignals {
    /** Finished answers, oldest first. */
    turns: TurnSignal[]
    rating: SessionRating | null
    /** Number of finished answers when the session was rated. */
    ratedAtTurn: number | null
}

/** Questions asked since the last resolution signal (a helpful answer, or a great or fine rating). */
export function unresolvedStreak({ turns, rating, ratedAtTurn }: SessionSignals): number {
    const resolvedByRatingBefore = rating && rating !== "bad" && ratedAtTurn !== null ? ratedAtTurn : 0
    let streak = 0
    for (let index = turns.length - 1; index >= resolvedByRatingBefore; index -= 1) {
        if (turns[index].feedback === "helpful") break
        streak += 1
    }
    return streak
}

/** Why the latest answer should be followed by an offer to talk to a person or send an email. */
export function escalationReasons(signals: SessionSignals): EscalationReason[] {
    const latest = signals.turns.at(-1)
    if (!latest) return []
    const reasons: EscalationReason[] = []
    if (latest.unanswered) reasons.push("unknown_answer")
    if (latest.feedback === "not_helpful") reasons.push("not_helpful")
    if (signals.rating === "bad" && signals.ratedAtTurn === signals.turns.length) reasons.push("bad_rating")
    const streak = unresolvedStreak(signals)
    if (streak >= UNRESOLVED_QUESTION_LIMIT && streak % UNRESOLVED_QUESTION_LIMIT === 0) reasons.push("repeated_questions")
    return reasons
}

/** The session's outcome so far. Escalation wins; a rating outranks per-answer feedback. */
export function sessionOutcome({ turns, rating, escalated }: { turns: TurnSignal[]; rating: SessionRating | null; escalated: boolean }): SessionOutcome {
    if (escalated) return "escalated"
    if (rating === "bad") return "unresolved"
    if (rating === "great" || rating === "fine") return "resolved"
    const latest = turns.at(-1)
    if (!latest) return "open"
    if (latest.feedback === "not_helpful" || (latest.unanswered && latest.feedback !== "helpful")) return "unresolved"
    return turns.some((turn) => turn.feedback === "helpful") ? "resolved" : "open"
}

// ---- Human handoff -------------------------------------------------------

export interface SupportLinks {
    personUrl: string
    email: string | null
    phone: string | null
}

/** Where a person can be reached. Override with NEXT_PUBLIC_SUPPORT_URL, _EMAIL and _PHONE (rebuild required). */
export function supportLinks(): SupportLinks {
    const url = process.env.NEXT_PUBLIC_SUPPORT_URL?.trim()
    const email = process.env.NEXT_PUBLIC_SUPPORT_EMAIL?.trim()
    const phone = process.env.NEXT_PUBLIC_SUPPORT_PHONE?.trim()
    return {
        personUrl: url && /^https:\/\//.test(url) ? url : "https://vercel.com/help",
        email: email && /^[^\s@]+@[^\s@]+$/.test(email) ? email : null,
        phone: phone && /^\+?[0-9 ().-]{5,}$/.test(phone) ? phone : null,
    }
}

export interface HandoffTurn {
    question: string
    answer: string
    sources: string[]
}

const MAX_EMAIL_BODY = 1500

/** The conversation as a plain-text message, so the user does not have to retype it. */
export function supportEmailBody(turns: HandoffTurn[]): string {
    const lines = ["Hi, I asked the Zeit Docs assistant about Vercel and still need help.", ""]
    for (const turn of turns.slice(-3)) {
        lines.push(`Question: ${turn.question}`)
        // Plain text: no citation markers or Markdown syntax in an email.
        const answer = turn.answer.replace(/\[\d{1,2}\]/g, "").replace(/[*_`#>]/g, "").replace(/\s+/g, " ").trim()
        if (answer) lines.push(`Assistant: ${answer.slice(0, 280)}${answer.length > 280 ? "…" : ""}`)
        if (turn.sources.length) lines.push(`Sources: ${turn.sources.slice(0, 3).join(", ")}`)
        lines.push("")
    }
    lines.push("What I still need:", "")
    return lines.join("\n").slice(0, MAX_EMAIL_BODY)
}

export const SUPPORT_EMAIL_SUBJECT = "Help with a Vercel docs question"

/** A mailto: link carrying the conversation. */
export function supportEmailHref(email: string | null, turns: HandoffTurn[]): string {
    const query = `subject=${encodeURIComponent(SUPPORT_EMAIL_SUBJECT)}&body=${encodeURIComponent(supportEmailBody(turns))}`
    return `mailto:${email ? encodeURIComponent(email).replace(/%40/g, "@") : ""}?${query}`
}
