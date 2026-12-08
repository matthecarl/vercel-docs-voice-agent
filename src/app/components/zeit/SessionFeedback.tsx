"use client"

import React, { useEffect, useRef, useState } from "react"
import { sendFeedback, type FeedbackResult } from "@/app/lib/client/zeit"
import {
    SESSION_RATINGS,
    supportEmailBody,
    supportEmailHref,
    supportLinks,
    type AnswerFeedback,
    type EscalationChannel,
    type EscalationReason,
    type HandoffTurn,
    type SessionRating,
} from "@/app/lib/outcomes"

/** "How are we doing?" for the whole session (or one Compare answer): Great, Fine, or Bad. */
export function RatingBar({
    value,
    onRate,
    onContact,
    onTellMore,
    prompt = "How are we doing?",
    thanks = "Thanks for rating this session.",
    label = "Rate this session",
    hideWhenRated = false,
}: {
    value: SessionRating | null
    onRate: (rating: SessionRating) => void
    onContact?: () => void
    /** Once rated, offer "Tell us more", which opens the feedback dialog. */
    onTellMore?: () => void
    prompt?: string
    thanks?: string
    label?: string
    /** Once rated, drop the prompt and options (the caller passes null again to ask again). */
    hideWhenRated?: boolean
}) {
    const tellMore = value && onTellMore && (
        <button type="button" className="feedback-link" onClick={onTellMore} aria-haspopup="dialog">
            Tell us more
        </button>
    )
    const contact = onContact && (
        <button type="button" className="feedback-link" onClick={onContact}>
            Talk to a person
        </button>
    )
    if (value && hideWhenRated) {
        return tellMore || contact ? (
            <div className="feedback-bar" role="group" aria-label={label}>
                {tellMore && <span className="feedback-prompt">{thanks}</span>}
                {tellMore}
                {contact}
            </div>
        ) : null
    }
    return (
        <div className="feedback-bar" role="group" aria-label={label}>
            <span className="feedback-prompt">{value ? thanks : prompt}</span>
            <span className="feedback-options">
                {SESSION_RATINGS.map((rating) => (
                    <button
                        key={rating.id}
                        type="button"
                        className="feedback-chip"
                        data-rating={rating.id}
                        aria-pressed={value === rating.id}
                        onClick={() => onRate(rating.id)}
                    >
                        {rating.label}
                    </button>
                ))}
            </span>
            {tellMore}
            {contact}
        </div>
    )
}

/** "Did this answer your question?" under one answer. */
export function AnswerFeedbackButtons({ value, onChange }: { value: AnswerFeedback | undefined; onChange: (feedback: AnswerFeedback) => void }) {
    return (
        <div className="feedback-bar" role="group" aria-label="Did this answer your question?">
            <span className="feedback-prompt">{value === "helpful" ? "Glad that helped." : value === "not_helpful" ? "Thanks — sorry it missed." : "Did this answer your question?"}</span>
            <span className="feedback-options">
                <button type="button" className="feedback-chip" data-rating="great" aria-pressed={value === "helpful"} onClick={() => onChange("helpful")}>
                    Yes
                </button>
                <button type="button" className="feedback-chip" data-rating="bad" aria-pressed={value === "not_helpful"} onClick={() => onChange("not_helpful")}>
                    No
                </button>
            </span>
        </div>
    )
}

const REASON_COPY: Record<EscalationReason, string> = {
    asked_for_person: "Here’s how to reach a person.",
    unknown_answer: "I couldn’t find an answer to this in the Vercel docs.",
    not_helpful: "Sorry that answer didn’t help.",
    frustration: "Sorry this has been frustrating.",
    bad_rating: "Sorry this session hasn’t gone well.",
    repeated_questions: "It looks like your question still isn’t resolved.",
    feedback_frustration: "Sorry this has been frustrating.",
    wrong_answer: "That answer may not be right.",
    rephrased: "It looks like that answer missed what you asked.",
    mild_frustration: "Sorry that wasn’t what you needed.",
}

const REASON_ORDER: EscalationReason[] = [
    "asked_for_person",
    "unknown_answer",
    "frustration",
    "not_helpful",
    "bad_rating",
    "repeated_questions",
    "feedback_frustration",
    "wrong_answer",
    "mild_frustration",
    "rephrased",
]

/** Copies the conversation for support. mailto: alone fails silently when no mail app is set up, so the message is always copied too. */
function useSupportCopy(turns: HandoffTurn[]) {
    const [copied, setCopied] = useState<boolean | null>(null)
    async function copy() {
        try {
            await navigator.clipboard.writeText(supportEmailBody(turns))
            setCopied(true)
        } catch {
            setCopied(false)
        }
    }
    return { copied, copy }
}

/** What happens next, once the user chose a person or an email. */
function EscalationConfirmation({ channel, copied }: { channel: EscalationChannel; copied: boolean | null }) {
    const support = supportLinks()
    const emailTitle = support.email
        ? `An email to ${support.email} should open in your mail app.`
        : copied
          ? "Conversation copied."
          : "Couldn’t copy the conversation."
    const emailText = support.email
        ? copied
            ? "If nothing opened, the message is also on your clipboard: paste it into an email to that address."
            : "If nothing opened, write to that address and describe your question."
        : copied
          ? `Paste it into a request on the support page that just opened, so a person can pick up from here.`
          : "Open the support page and describe your question, so a person can pick up from here."
    return (
        <>
            <p className="escalation-title">{channel === "email" ? emailTitle : "Support opened in a new tab."}</p>
            <p className="escalation-text">
                {channel === "email" ? emailText : "A person can pick up from here."} You can keep asking questions in the meantime.
            </p>
        </>
    )
}

/** Talk to a person (support page or phone) or email support with the conversation. Shared by the inline card and the feedback dialog. */
function EscalationActions({
    turns,
    onEscalate,
    copy,
    lead,
    children,
}: {
    turns: HandoffTurn[]
    onEscalate: (channel: EscalationChannel) => void
    copy: () => Promise<void>
    /** A primary action before the person and email actions, which then step down to secondary. */
    lead?: React.ReactNode
    children?: React.ReactNode
}) {
    const support = supportLinks()
    return (
        <div className="escalation-actions">
            {lead}
            <a className={`btn ${lead ? "btn-soft" : "btn-primary"}`} href={support.phone ? `tel:${support.phone.replace(/[^+0-9]/g, "")}` : support.personUrl} target={support.phone ? undefined : "_blank"} rel="noopener noreferrer" onClick={() => onEscalate("person")}>
                {support.phone ? `Call ${support.phone}` : "Talk to a person"}
            </a>
            {support.email ? (
                <a
                    className="btn btn-soft"
                    href={supportEmailHref(support.email, turns)}
                    onClick={() => {
                        void copy()
                        onEscalate("email")
                    }}
                >
                    Send an email
                </a>
            ) : (
                // No support address configured: a blank-recipient mailto goes nowhere, so copy the
                // conversation and open the support page to paste it into.
                <a
                    className="btn btn-soft"
                    href={support.personUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={() => {
                        void copy()
                        onEscalate("email")
                    }}
                >
                    Copy conversation for support
                </a>
            )}
            {children}
        </div>
    )
}

/**
 * Offer a human handoff: a person (support page or phone) or an email that
 * carries the conversation. With switchTo, another model leads and the person
 * stays one click away.
 */
export function EscalationCard({
    reasons,
    turns,
    escalated,
    onEscalate,
    onDismiss,
    switchTo,
}: {
    reasons: EscalationReason[]
    turns: HandoffTurn[]
    escalated: EscalationChannel | null
    onEscalate: (channel: EscalationChannel) => void
    onDismiss: () => void
    switchTo?: { label: string; onSwitch: () => void; disabled?: boolean } | null
}) {
    const support = supportLinks()
    const reason = REASON_ORDER.find((candidate) => reasons.includes(candidate))
    const { copied, copy } = useSupportCopy(turns)

    if (escalated) {
        return (
            <aside className="escalation-card" role="status" aria-live="polite">
                <EscalationConfirmation channel={escalated} copied={copied} />
            </aside>
        )
    }
    return (
        <aside className="escalation-card" role="region" aria-label={switchTo ? "Try another model or get help from a person" : "Get help from a person"}>
            <p className="escalation-title">{reason ? REASON_COPY[reason] : "Need more help?"}</p>
            <p className="escalation-text">
                {switchTo
                    ? `${switchTo.label} reads the same Vercel docs and might answer this better. You can also talk to a person.`
                    : support.email
                      ? "Would you like to talk to a person, or send an email with this conversation?"
                      : "Would you like to talk to a person, or copy this conversation to send to support?"}
            </p>
            <EscalationActions
                turns={turns}
                onEscalate={onEscalate}
                copy={copy}
                lead={
                    switchTo && (
                        <button type="button" className="btn btn-primary" onClick={switchTo.onSwitch} disabled={switchTo.disabled}>
                            Try {switchTo.label}
                        </button>
                    )
                }
            >
                <button type="button" className="btn btn-ghost" onClick={onDismiss}>
                    Keep chatting
                </button>
            </EscalationActions>
        </aside>
    )
}

const FEEDBACK_MAX = 2000

const FEEDBACK_PLACEHOLDER: Record<SessionRating, string> = {
    bad: "“It kept answering about the wrong plan.”",
    fine: "“The answer was right but took a while to find.”",
    great: "“The env var answer was exactly what I needed.”",
}

/**
 * "Tell us more" after a session rating. The feedback's tone is read on the
 * server; the reply thanks the user, apologizes, or, when they are frustrated
 * or ask for one, offers a person through the same actions as the handoff card.
 */
export function FeedbackDialog({
    sessionId,
    surface,
    rating,
    recentQuestions,
    turns,
    onResult,
    onEscalate,
    onClose,
}: {
    sessionId: string
    surface: "chat" | "realtime"
    rating: SessionRating
    recentQuestions: string[]
    turns: HandoffTurn[]
    /** The server's reading and reply, once per sent message. */
    onResult: (result: FeedbackResult, text: string) => void
    onEscalate: (channel: EscalationChannel) => void
    onClose: () => void
}) {
    const dialogRef = useRef<HTMLDialogElement>(null)
    const abortRef = useRef<AbortController | null>(null)
    const [text, setText] = useState("")
    const [phase, setPhase] = useState<"editing" | "sending" | "done" | "error">("editing")
    const [result, setResult] = useState<FeedbackResult | null>(null)
    const [escalated, setEscalated] = useState<EscalationChannel | null>(null)
    const { copied, copy } = useSupportCopy(turns)
    const textRef = useRef<HTMLTextAreaElement>(null)
    const onCloseRef = useRef(onClose)
    useEffect(() => {
        onCloseRef.current = onClose
    }, [onClose])

    useEffect(() => {
        const dialog = dialogRef.current
        // Escape fires "cancel": close through React state so the parent stays in charge.
        const onCancel = (event: Event) => {
            event.preventDefault()
            onCloseRef.current()
        }
        dialog?.addEventListener("cancel", onCancel)
        if (dialog && !dialog.open) dialog.showModal()
        // showModal() focuses the first control (Close); start in the text box instead.
        textRef.current?.focus()
        return () => {
            dialog?.removeEventListener("cancel", onCancel)
            abortRef.current?.abort()
            if (dialog?.open) dialog.close()
        }
    }, [])

    async function submit() {
        const message = text.trim()
        if (!message || phase === "sending") return
        const controller = new AbortController()
        abortRef.current = controller
        setPhase("sending")
        try {
            const reply = await sendFeedback({ sessionId, surface, rating, text: message, recentQuestions }, controller.signal)
            setResult(reply)
            setPhase("done")
            onResult(reply, message)
        } catch {
            if (!controller.signal.aborted) setPhase("error")
        } finally {
            if (abortRef.current === controller) abortRef.current = null
        }
    }

    function escalate(channel: EscalationChannel) {
        setEscalated(channel)
        onEscalate(channel)
    }

    const offerPerson = phase === "done" ? result?.action === "escalate" : phase === "error" && rating === "bad"
    const sending = phase === "sending"

    return (
        <dialog
            ref={dialogRef}
            aria-labelledby="feedback-dialog-title"
            aria-describedby="feedback-dialog-description"
            className="m-auto w-[calc(100%-2rem)] max-w-lg rounded-xl border border-[var(--ds-gray-alpha-400)] bg-[var(--ds-background-100)] p-6 text-[var(--ds-gray-1000)] shadow-[var(--ds-shadow-modal)] backdrop:bg-black/40"
        >
            <div className="flex items-start justify-between gap-4">
                <h2 id="feedback-dialog-title" className="text-lg font-semibold">
                    Send feedback
                </h2>
                <button type="button" className="btn btn-ghost !min-h-0 !px-2 !py-1" aria-label="Close" onClick={onClose}>
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                        <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
                    </svg>
                </button>
            </div>
            {phase === "done" && result ? (
                <div className="mt-3" role="status" aria-live="polite">
                    {escalated ? (
                        <EscalationConfirmation channel={escalated} copied={copied} />
                    ) : (
                        <>
                            <p id="feedback-dialog-description" className="escalation-title">{result.reply.title}</p>
                            <p className="escalation-text">{result.reply.text}</p>
                        </>
                    )}
                </div>
            ) : (
                <form
                    onSubmit={(event) => {
                        event.preventDefault()
                        void submit()
                    }}
                >
                    <p id="feedback-dialog-description" className="mt-1 text-sm text-[var(--text-secondary)]">
                        Tell us what worked, what didn’t, or what you expected.
                    </p>
                    <label htmlFor="feedback-dialog-text" className="sr-only">
                        Your feedback
                    </label>
                    <textarea
                        id="feedback-dialog-text"
                        ref={textRef}
                        className="control mt-4 min-h-[8rem] resize-y"
                        rows={5}
                        maxLength={FEEDBACK_MAX}
                        value={text}
                        placeholder={FEEDBACK_PLACEHOLDER[rating]}
                        disabled={sending}
                        aria-describedby="feedback-dialog-privacy"
                        onChange={(event) => setText(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                                event.preventDefault()
                                void submit()
                            }
                        }}
                    />
                    <div className="mt-1 flex justify-between gap-3">
                        <p id="feedback-dialog-privacy" className="field-hint !mt-0">
                            We’ll send your feedback, your rating, and the last few questions from this session so we can understand the context.
                        </p>
                        <span className="field-hint !mt-0 shrink-0 tabular-nums" aria-hidden="true">
                            {text.length} / {FEEDBACK_MAX}
                        </span>
                    </div>
                    {phase === "error" && (
                        <p className="notice notice-error mt-3" role="alert">
                            Couldn’t send your feedback. Try again{rating === "bad" ? ", or reach a person below." : "."}
                        </p>
                    )}
                    <div className="mt-5 flex justify-end gap-2">
                        <button type="button" className="btn btn-soft" onClick={onClose}>
                            Cancel
                        </button>
                        <button type="submit" className="btn btn-primary" disabled={!text.trim() || sending}>
                            {sending ? "Sending…" : phase === "error" ? "Try again" : "Send"}
                        </button>
                    </div>
                </form>
            )}
            {offerPerson && !escalated && (
                <div className="mt-3">
                    <EscalationActions turns={turns} onEscalate={escalate} copy={copy} />
                </div>
            )}
            {phase === "done" && (
                <div className="mt-5 flex justify-end">
                    <button type="button" className="btn btn-soft" onClick={onClose}>
                        Close
                    </button>
                </div>
            )}
        </dialog>
    )
}
