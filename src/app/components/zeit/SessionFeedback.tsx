"use client"

import React, { useState } from "react"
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
    prompt = "How are we doing?",
    thanks = "Thanks for rating this session.",
    label = "Rate this session",
    hideWhenRated = false,
}: {
    value: SessionRating | null
    onRate: (rating: SessionRating) => void
    onContact?: () => void
    prompt?: string
    thanks?: string
    label?: string
    /** Once rated, drop the prompt and options (the caller passes null again to ask again). */
    hideWhenRated?: boolean
}) {
    const contact = onContact && (
        <button type="button" className="feedback-link" onClick={onContact}>
            Talk to a person
        </button>
    )
    if (value && hideWhenRated) return contact ? <div className="feedback-bar">{contact}</div> : null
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
    unknown_answer: "I couldn’t find an answer to this in the Vercel docs.",
    not_helpful: "Sorry that answer didn’t help.",
    bad_rating: "Sorry this session hasn’t gone well.",
    repeated_questions: "It looks like your question still isn’t resolved.",
}

const REASON_ORDER: EscalationReason[] = ["unknown_answer", "not_helpful", "bad_rating", "repeated_questions"]

/** Offer a human handoff: a person (support page or phone) or an email that carries the conversation. */
export function EscalationCard({
    reasons,
    turns,
    escalated,
    onEscalate,
    onDismiss,
}: {
    reasons: EscalationReason[]
    turns: HandoffTurn[]
    escalated: EscalationChannel | null
    onEscalate: (channel: EscalationChannel) => void
    onDismiss: () => void
}) {
    const support = supportLinks()
    const reason = REASON_ORDER.find((candidate) => reasons.includes(candidate))
    const [copied, setCopied] = useState<boolean | null>(null)

    // mailto: alone fails silently when no mail app is set up, so the message is always copied too.
    async function copyConversation() {
        try {
            await navigator.clipboard.writeText(supportEmailBody(turns))
            setCopied(true)
        } catch {
            setCopied(false)
        }
    }

    if (escalated) {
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
            <aside className="escalation-card" role="status" aria-live="polite">
                <p className="escalation-title">{escalated === "email" ? emailTitle : "Support opened in a new tab."}</p>
                <p className="escalation-text">
                    {escalated === "email" ? emailText : "A person can pick up from here."} You can keep asking questions in the meantime.
                </p>
            </aside>
        )
    }
    return (
        <aside className="escalation-card" role="region" aria-label="Get help from a person">
            <p className="escalation-title">{reason ? REASON_COPY[reason] : "Need more help?"}</p>
            <p className="escalation-text">
                {support.email
                    ? "Would you like to talk to a person, or send an email with this conversation?"
                    : "Would you like to talk to a person, or copy this conversation to send to support?"}
            </p>
            <div className="escalation-actions">
                <a className="btn btn-primary" href={support.phone ? `tel:${support.phone.replace(/[^+0-9]/g, "")}` : support.personUrl} target={support.phone ? undefined : "_blank"} rel="noopener noreferrer" onClick={() => onEscalate("person")}>
                    {support.phone ? `Call ${support.phone}` : "Talk to a person"}
                </a>
                {support.email ? (
                    <a
                        className="btn btn-soft"
                        href={supportEmailHref(support.email, turns)}
                        onClick={() => {
                            void copyConversation()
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
                            void copyConversation()
                            onEscalate("email")
                        }}
                    >
                        Copy conversation for support
                    </a>
                )}
                <button type="button" className="btn btn-ghost" onClick={onDismiss}>
                    Keep chatting
                </button>
            </div>
        </aside>
    )
}
