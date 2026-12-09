// Session outcomes for the docs assistant. An outcome is the proxy for value:
// a session that resolved the user's question (they said an answer helped, or
// rated the session great or fine) is the unit you would pay for under
// outcome-based pricing. Escalations and unresolved sessions are not.
// Browser-safe: no credentials, no server imports.

import { z } from "zod"

export type SessionRating = "great" | "fine" | "bad"
export type AnswerFeedback = "helpful" | "not_helpful"
export type EscalationChannel = "person" | "email"
export type SessionOutcome = "resolved" | "escalated" | "unresolved" | "open"
export const ESCALATION_REASONS = [
    "asked_for_person",
    "unknown_answer",
    "not_helpful",
    "frustration",
    "bad_rating",
    "repeated_questions",
    "feedback_frustration",
    // Weak-answer signals: these lead with an offer to try another model (see offersModelSwitch).
    "wrong_answer",
    "rephrased",
    "mild_frustration",
] as const
export type EscalationReason = (typeof ESCALATION_REASONS)[number]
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
export const isEscalationReason = (value: unknown): value is EscalationReason => (ESCALATION_REASONS as readonly unknown[]).includes(value)

/** Offer a person after this many questions in a row without a resolution signal, and again at each multiple. */
export const UNRESOLVED_QUESTION_LIMIT = 3

// ---- Docs-gap reports ------------------------------------------------------
// The answering model says why it cannot answer from the docs by calling
// report_docs_gap: agent/tools/report_docs_gap.ts in Chat and the same tool in
// the voice agent (agentConfigs/zeitDocs.ts). The call contacts no one. It is the
// main source of a turn's unanswered and asked-for-a-person signals, and
// escalationReasons() still decides what to offer. out_of_scope marks a question
// about another product, which is not a docs gap even when the reply's wording
// looks like one. The phrase patterns below stay as the fallback when a model does not call it.

export const DOCS_GAP_TOOL = "report_docs_gap"
export const DOCS_GAP_REASONS = ["not_in_docs", "asked_for_person", "out_of_scope"] as const
export type DocsGapReason = (typeof DOCS_GAP_REASONS)[number]
export const isDocsGapReason = (value: unknown): value is DocsGapReason => (DOCS_GAP_REASONS as readonly unknown[]).includes(value)

export const DOCS_GAP_TOOL_DESCRIPTION =
    "Record why you cannot answer from the Vercel documentation, before you reply. It only records the reason for the app, which decides whether to offer the person a human; it does not contact anyone."
/** Sent with every docs search result, where the model decides whether it can answer. */
export const DOCS_GAP_REMINDER = `If these excerpts do not answer the question, call ${DOCS_GAP_TOOL} before you reply: reason not_in_docs for a question about Vercel itself, out_of_scope for a question about another company's product or not about Vercel.`
/** report_docs_gap's input: one schema for the Chat tool and the voice tool. */
export const docsGapInput = z.object({
    reason: z.enum(DOCS_GAP_REASONS).describe(
        "not_in_docs: a Vercel question the documentation search does not answer. asked_for_person: the person asked to talk to a human. out_of_scope: a question that is not about Vercel, including how to configure another company's product (AWS, Netlify, Cloudflare and the like), even when Vercel has a similar feature.",
    ),
})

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

// A spoken miss follows the realtime prompt (agentConfigs/zeitDocs.ts): it asks
// the caller to rephrase or offers a person, which an answer never does, and it
// says "there's no office address listed" where a written answer names the docs.
const VOICE_MISS_PATTERNS = [
    /\bre-?(?:phras|word)(?:e|ed|ing)\b/i,
    /\b(?:talk|speak) (?:to|with) (?:a |an )?(?:real |live )?(?:person|human|someone)\b/i,
    /\b(?:there(?:['’]s| is) no|there (?:isn['’]t|is not) (?:a|an|any))\b[^.]{0,80}?\b(?:listed|documented|mentioned|covered)\b/i,
]

/**
 * The same check for a spoken answer, plus the voice cues above anywhere in the
 * reply. `documents` is null when the voice model answered without a new docs
 * search (a greeting, a follow-up on earlier results): then only its words
 * count, not the missing search.
 */
export function looksUnansweredVoice(answer: string, documents: number | null): boolean {
    return documents === 0 || looksUnanswered(answer, 1) || VOICE_MISS_PATTERNS.some((pattern) => pattern.test(answer))
}

export interface TurnSignal {
    /** The answer failed, was empty, or said the docs do not answer the question. */
    unanswered: boolean
    feedback?: AnswerFeedback
    /** The question asked for a person, or its tone called for one (see scanTone and toneAction). */
    tone?: ToneEscalation | null
    /** The grader marked the answer incorrect or partly correct although the docs cover the question. */
    gradedWrong?: boolean
    /** The question repeats one of the previous two (see scanTone). */
    rephrased?: boolean
    /** The tone model read mild frustration: worth another try, not yet a person. */
    mildFrustration?: boolean
    /** This answer was already a retry with another model. */
    switched?: boolean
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
    if (latest.tone) reasons.push(latest.tone)
    if (latest.unanswered) reasons.push("unknown_answer")
    if (latest.feedback === "not_helpful") reasons.push("not_helpful")
    if (latest.gradedWrong) reasons.push("wrong_answer")
    if (latest.rephrased) reasons.push("rephrased")
    if (latest.mildFrustration && !latest.tone) reasons.push("mild_frustration")
    if (signals.rating === "bad" && signals.ratedAtTurn === signals.turns.length) reasons.push("bad_rating")
    const streak = unresolvedStreak(signals)
    if (streak >= UNRESOLVED_QUESTION_LIMIT && streak % UNRESOLVED_QUESTION_LIMIT === 0) reasons.push("repeated_questions")
    return reasons
}

// ---- Model switch --------------------------------------------------------
// Every model answers from the same retrieved docs, so another model helps when
// the answer was weak, not when the docs lack the answer or the user is upset.
// A weak answer leads with "Try another model"; a person is always offered too.

/** Reasons another model might answer better. */
export const SWITCH_REASONS: readonly EscalationReason[] = ["not_helpful", "wrong_answer", "rephrased", "mild_frustration"]
/** Reasons that go straight to a person: a switch would not help or would annoy. */
const PERSON_FIRST_REASONS: readonly EscalationReason[] = ["asked_for_person", "frustration", "bad_rating", "unknown_answer", "repeated_questions", "feedback_frustration"]
/** Reasons a dismissed offer snoozes for a couple of questions: tone and repetition, not explicit feedback. */
export const SNOOZABLE_REASONS: readonly EscalationReason[] = ["frustration", "rephrased", "mild_frustration"]

/**
 * Lead with another model: a weak-answer reason, no reason that calls for a
 * person, and the answer was not itself a switch retry (one switch per question;
 * a switch that did not help goes to a person).
 */
export function offersModelSwitch(reasons: EscalationReason[], latest: Pick<TurnSignal, "switched"> | undefined): boolean {
    if (!latest || latest.switched) return false
    return reasons.some((reason) => SWITCH_REASONS.includes(reason)) && !reasons.some((reason) => PERSON_FIRST_REASONS.includes(reason))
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

// ---- Tone ----------------------------------------------------------------
// Two layers. scanTone() is a free, instant check in the browser for words and
// patterns worth a closer look. A small model (server/tone.ts) then judges the
// tone itself, because profanity alone is not frustration: "holy shit, that
// worked" is happy. toneAction() turns the model's description into what the
// app does, so behavior stays testable when the model changes.

export type ToneSentiment = "positive" | "neutral" | "negative"
export type ToneFrustration = "none" | "mild" | "high"
/** What any profanity is attached to. */
export type ToneProfanity = "none" | "emphasis" | "venting" | "aimed_at_assistant" | "abusive"

export interface ToneResult {
    sentiment: ToneSentiment
    frustration: ToneFrustration
    wantsPerson: boolean
    profanity: ToneProfanity
    sarcasm: boolean
    /** 0-1. */
    confidence: number
}

export const TONE_ACTIONS = ["escalate", "apologize", "thank_warmly", "thank"] as const
export type ToneAction = (typeof TONE_ACTIONS)[number]
export const isToneAction = (value: unknown): value is ToneAction => (TONE_ACTIONS as readonly unknown[]).includes(value)

/** Why a tone check offers a person. */
export type ToneEscalation = "asked_for_person" | "frustration"

export interface ToneCues {
    /** An explicit ask for a human. The only cue that offers a person without the model. */
    personRequest: boolean
    profanity: boolean
    /** Wording aimed at the assistant or the situation ("that's wrong", "I give up"). */
    negativePhrases: boolean
    /** Runs of ?/! or mostly capital letters. Text only: speech-to-text capitals and punctuation are not the speaker's. */
    emphasis: boolean
    /** A near-duplicate of one of the previous 2 questions. */
    rephrase: boolean
}

/** Quoted text (code, error messages) says nothing about the writer's mood: "Something went wrong" is not frustration. */
function withoutQuotes(text: string): string {
    return text
        .replace(/```[\s\S]*?(?:```|$)/g, " ")
        .replace(/`[^`\n]*`/g, " ")
        .replace(/"[^"\n]{0,300}"/g, " ")
        .replace(/“[^”\n]{0,300}”/g, " ")
}

// A verb phrase is required: "agent" and "human" are ordinary Vercel topics
// ("chat with an AI agent", "human-readable logs").
const PERSON_TARGET = "(?:(?:a|an|some|the|your)\\s+)?(?:(?:real|live|actual|human)\\s+)?(?:person|human(?!-)|humans|someone|somebody|representative|rep|operator|support(?:\\s+(?:team|staff|engineer|person))?|(?:real|live|human|support|customer\\s+service)\\s+agent)\\b"
const PERSON_PATTERNS = [
    new RegExp(`\\b(?:talk|speak|chat|connect|transfer)\\b[^.?!\\n]{0,20}?\\b(?:to|with)\\s+${PERSON_TARGET}`, "i"),
    // "need support for monorepos" is a product question, so need/want take only a person.
    /\b(?:get|need|want)\s+(?:me\s+)?(?:(?:a|an|the)\s+)?(?:(?:real|live|actual)\s+)?(?:human(?!-)|person|representative|operator)\b/i,
    /\b(?:contact|reach|email|call)\s+(?:(?:the|your|vercel(?:['’]s)?)\s+)?(?:support|customer\s+service|a\s+(?:human|person)|someone|somebody)\b/i,
    /\b(?:customer\s+(?:service|support)|live\s+(?:agent|support)|(?:a\s+)?(?:real|actual)\s+(?:person|human)|human\s+(?:being|support|agent))\b/i,
    /\bis\s+there\s+(?:a|an|any)\s+(?:human|person|real\s+person|someone)\b/i,
]

// Word edges are letters, not \b, so disguises like f*ck and f**king still match
// while "class", "assign", "shell", "hello" and "Scunthorpe" do not.
const PROFANITY_PATTERNS = [
    /(?<![a-z])(?:f+u+c+k+\w*|f[*#@!]{1,3}c?k\w*|f[*#@!]{2,4}(?:ing|in|ed|er)?|fck\w*|fuk(?:ing|in|ed)?|fkn|fking|effing|motherf\w*|sh[i*]t(?:s|ty|ting|tier)?|s[*#]{2}t|bullsh[i*]t|(?:god)?damn(?:it|ed)?|dammit|crap(?:py)?|ass(?:es|hole|holes)?|a[*]{2}hole|bitch\w*|bastard\w*|piss(?:ed|ing)?|wtf|ffs|stfu|omfg|jfc)(?![a-z])/i,
    /\b(?:the\s+hell|hell\s+(?:no|is|are)|screw\s+(?:this|you|it))\b/i,
]

const NEGATIVE_PATTERNS = [
    // One word may sit in between: "this is fucking useless", "that's totally wrong".
    /\b(?:that|this|it|your\s+(?:answer|response|reply)|you)(?:['’]s|['’]re|\s+is|\s+are|\s+was|\s+were)?\s+(?:[\w*'’]+\s+)?(?:wrong|useless|unhelpful|not\s+helpful|no\s+help|worthless|garbage|trash|terrible|awful|stupid|dumb|pointless|incorrect)\b/i,
    /\bnot\s+what\s+i\s+(?:asked|meant|wanted|need(?:ed)?)\b/i,
    /\byou\s+(?:already|just)\s+(?:said|told\s+me)\b/i,
    /\b(?:you['’]?re|you\s+are)\s+not\s+(?:helping|listening|understanding|getting\s+it)\b/i,
    /\b(?:you|it)\s+keeps?\s+(?:saying|giving|telling|repeating|ignoring)\b/i,
    /\b(?:still|again)\s+(?:doesn['’]?t|does\s+not|isn['’]?t|is\s+not|not|won['’]?t|can['’]?t)\s+(?:work|working|help|helping|answer)\b/i,
    /\b(?:i\s+give\s+up|forget\s+it|never\s?mind|waste\s+of\s+(?:my\s+)?time|fed\s+up|getting\s+nowhere|thanks\s+for\s+nothing|are\s+you\s+(?:kidding|serious))\b/i,
    // Possible sarcasm: only a cue, so the model decides ("thanks a lot!" is usually sincere).
    /\b(?:great|perfect|wonderful|awesome|fantastic|brilliant|lovely),?\s+(?:another|more|yet\s+another|just\s+what\s+i\s+needed)\b|\bthanks\s+a\s+lot\b/i,
    /\bthis\s+is\s+(?:ridiculous|absurd|insane|a\s+joke|frustrating|annoying|hopeless)\b/i,
    /\b(?:so\s+)?frustrat(?:ed|ing)\b|\bi['’]?m\s+(?:annoyed|angry|upset|done)\b/i,
    /(?:^|\s)(?:ugh+|argh+|come\s+on)(?=$|[\s.,!?])/i,
]

const STOPWORDS = new Set(
    "a an and are as at be but by can could do does for from had has have how i if in into is it its me my of on or our please should so that the their them then there these this to was we what when where which who why will with would you your vercel".split(" "),
)

function contentWords(text: string): Set<string> {
    return new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((word) => word.length > 1 && !STOPWORDS.has(word)))
}

/** Token Jaccard similarity of content words; 0 when either side has fewer than 3. */
export function questionSimilarity(a: string, b: string): number {
    const left = contentWords(a)
    const right = contentWords(b)
    if (left.size < 3 || right.size < 3) return 0
    let shared = 0
    for (const word of left) if (right.has(word)) shared += 1
    return shared / (left.size + right.size - shared)
}

function emphatic(text: string): boolean {
    if (/[?!]{3,}/.test(text)) return true
    // Env var names (VERCEL_ENV, NEXT_PUBLIC_URL) are capitals by convention, not shouting.
    const letters = text.replace(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g, " ").match(/[A-Za-z]/g) ?? []
    if (letters.length < 12) return false
    return letters.filter((letter) => letter >= "A" && letter <= "Z").length / letters.length >= 0.6
}

/** The free, local half of tone detection. It never decides tone, except that an explicit ask for a person always offers one. */
export function scanTone(text: string, { previous = [], voice = false }: { previous?: string[]; voice?: boolean } = {}): ToneCues {
    const plain = withoutQuotes(text)
    return {
        personRequest: PERSON_PATTERNS.some((pattern) => pattern.test(plain)),
        profanity: PROFANITY_PATTERNS.some((pattern) => pattern.test(plain)),
        negativePhrases: NEGATIVE_PATTERNS.some((pattern) => pattern.test(plain)),
        emphasis: !voice && emphatic(plain),
        rephrase: previous.slice(-2).some((earlier) => questionSimilarity(text, earlier) >= 0.6),
    }
}

/** Cues worth sending to the tone model. A person request needs no model. */
export const hasToneCues = (cues: ToneCues) => cues.profanity || cues.negativePhrases || cues.emphasis || cues.rephrase

/** What to do about a tone the model described. */
export function toneAction(tone: ToneResult): ToneAction {
    if (tone.wantsPerson) return "escalate"
    // Negative sarcasm ("Great, another 404. Thanks a lot.") is annoyance aimed at the answers, even when it reads as mild.
    const severe =
        tone.frustration === "high" ||
        tone.profanity === "aimed_at_assistant" ||
        tone.profanity === "abusive" ||
        (tone.sarcasm && tone.sentiment === "negative")
    // A low-confidence read is not enough to interrupt someone with a handoff.
    if (severe) return tone.confidence >= 0.4 ? "escalate" : "apologize"
    if (tone.frustration === "mild" || tone.sentiment === "negative" || tone.sarcasm) return "apologize"
    return tone.sentiment === "positive" ? "thank_warmly" : "thank"
}

/**
 * The action when the tone model is off, slow, or failing. Conservative: words
 * alone cannot tell happy profanity from angry, so profanity escalates only
 * alongside negative wording or emphasis.
 */
export function fallbackToneAction(cues: ToneCues): ToneAction {
    if (cues.personRequest) return "escalate"
    if (cues.negativePhrases && (cues.profanity || cues.emphasis)) return "escalate"
    if (cues.negativePhrases || cues.rephrase) return "apologize"
    return "thank"
}

/** Why an escalating tone check offers a person. */
export const toneEscalation = (tone: ToneResult | null, cues: ToneCues): ToneEscalation =>
    tone?.wantsPerson || cues.personRequest ? "asked_for_person" : "frustration"

/** Fixed replies, so a feedback message cannot steer what the app says back. */
export function toneReply(action: ToneAction, askedForPerson: boolean): { title: string; text: string } {
    switch (action) {
        case "escalate":
            return askedForPerson
                ? { title: "Here’s how to reach a person.", text: "Thanks for the feedback. Choose how you’d like to reach support." }
                : { title: "Sorry this has been frustrating.", text: "Thanks for telling us. A person can pick up from here." }
        case "apologize":
            return { title: "Thanks for telling us, and sorry it fell short.", text: "This helps us fix it." }
        case "thank_warmly":
            return { title: "Thanks, that’s great to hear!", text: "We’ll pass it on to the team." }
        default:
            return { title: "Thanks for the feedback.", text: "It helps us improve the answers." }
    }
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
