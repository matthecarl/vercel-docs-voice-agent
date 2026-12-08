"use client"

import React, { useCallback, useEffect, useRef, useState } from "react"
import { Main } from "../Main"
import BottomToolbar from "../BottomToolbar"
import MicrophoneRequiredDialog from "../MicrophoneRequiredDialog"
import { useAgentSelection } from "@/app/hooks/useAgentSelection"
import { useRealtimeConnection } from "@/app/hooks/useRealtimeConnection"
import { useEventsPaneState } from "@/app/hooks/useEventsPaneState"
import { useTranscript } from "@/app/contexts/TranscriptContext"
import { useTaskResult } from "@/app/hooks/useTaskResult"
import { REALTIME_MODELS } from "@/app/lib/models"
import { hasToneCues, scanTone, sessionOutcome, type EscalationChannel, type EscalationReason, type HandoffTurn, type SessionRating } from "@/app/lib/outcomes"
import { checkTone, sendOutcomeEvent } from "@/app/lib/client/zeit"
import { newRecordId, sessionHistory, type FeedbackEntry } from "@/app/lib/client/history"
import { recordAnswer, storedJudge } from "@/app/lib/client/answers"
import { onRealtimeTurn, type RealtimeTurnMetric } from "@/app/lib/client/realtimeTurns"
import type { RetrievedDocument } from "@/app/lib/client/zeit"
import type { TranscriptItem } from "@/app/types"
import { EscalationCard, FeedbackDialog, RatingBar } from "./SessionFeedback"
import { TaskFeedback } from "./TaskFeedback"

/** After a frustration offer is dismissed, skip frustration offers for this many questions. */
const FRUSTRATION_SNOOZE = 2

const isCallerQuestion = (item: TranscriptItem) =>
    item.type === "MESSAGE" && item.role === "user" && !item.isHidden && item.status === "DONE" && !!item.title?.trim() && !/^\[(Transcribing\.\.\.|inaudible)\]$/.test(item.title)

/**
 * Rate the voice session and reach a person. The voice agent points callers
 * here when it cannot help, and the card opens on its own when a caller asks
 * for a person or sounds frustrated.
 */
function RealtimeFeedback({ model, onEscalate }: { model: string; onEscalate: () => void }) {
    const { transcriptItems } = useTranscript()
    const [sessionId] = useState(newRecordId)
    const [startedAt] = useState(() => new Date().toISOString())
    const [rating, setRating] = useState<SessionRating | null>(null)
    const [ratedAt, setRatedAt] = useState<number | null>(null)
    const [escalation, setEscalation] = useState<EscalationChannel | null>(null)
    const [escalatedAt, setEscalatedAt] = useState<number | null>(null)
    const [offerOpen, setOfferOpen] = useState(false)
    const [offerReasons, setOfferReasons] = useState<EscalationReason[]>([])
    const [offers, setOffers] = useState<EscalationReason[]>([])
    const [feedback, setFeedback] = useState<FeedbackEntry[]>([])
    const [feedbackOpen, setFeedbackOpen] = useState(false)

    const messages = transcriptItems.filter((item) => item.type === "MESSAGE" && !item.isHidden && item.title?.trim())
    const questions = messages.filter((item) => item.role === "user").length
    const handoff: HandoffTurn[] = []
    for (const item of messages) {
        if (item.role === "user") handoff.push({ question: item.title!, answer: "", sources: [] })
        else if (item.role === "assistant" && handoff.length) handoff[handoff.length - 1].answer += `${item.title} `
    }
    const outcome = sessionOutcome({ turns: [], rating, escalated: !!escalation })
    const modelId = model || null
    const label = REALTIME_MODELS.find((option) => option.id === model)?.label ?? modelId

    const outcomeReported = useRef("")
    useEffect(() => {
        if (!questions && !rating && !escalation) return
        sessionHistory.upsert({
            id: sessionId,
            surface: "realtime",
            startedAt,
            updatedAt: new Date().toISOString(),
            model: modelId,
            modelLabel: label,
            questions,
            helpful: 0,
            notHelpful: 0,
            unanswered: 0,
            rating,
            escalation,
            outcome,
            offers,
            feedback,
        })
        const key = `${sessionId}:${outcome}`
        if (outcomeReported.current !== key) {
            outcomeReported.current = key
            sendOutcomeEvent({ sessionId, surface: "realtime", event: "outcome", value: outcome, model: modelId, questions })
        }
    }, [sessionId, startedAt, modelId, label, questions, rating, escalation, outcome, offers, feedback])

    const report = (event: "rating" | "escalation" | "escalation_offer" | "feedback", value: string) =>
        sendOutcomeEvent({ sessionId, surface: "realtime", event, value, model: modelId, questions })

    function recordOffer(reason: EscalationReason) {
        setOffers((current) => (current.includes(reason) ? current : [...current, reason]))
        report("escalation_offer", reason)
    }

    function offerPerson(reasons: EscalationReason[]) {
        setOfferReasons(reasons)
        setOfferOpen(true)
        reasons.forEach(recordOffer)
    }

    // A new question after a handoff clears the "support opened" note (the session record keeps it).
    useEffect(() => {
        if (escalatedAt !== null && questions > escalatedAt) {
            setOfferOpen(false)
            setEscalatedAt(null)
        }
    }, [questions, escalatedAt])

    // Read the tone of each finished caller question. Declared after the effect above, so a
    // frustrated question right after a handoff reopens the card instead of being cleared.
    const checkedRef = useRef<Set<string> | null>(null)
    const snoozeRef = useRef<number | null>(null)
    const questionsRef = useRef(questions)
    const offerRef = useRef(offerPerson)
    useEffect(() => {
        questionsRef.current = questions
        offerRef.current = offerPerson
    })
    useEffect(() => {
        const asked = transcriptItems.filter(isCallerQuestion)
        // Questions already on screen when this mounted were handled before.
        if (!checkedRef.current) {
            checkedRef.current = new Set(asked.map((item) => item.itemId))
            return
        }
        const checked = checkedRef.current
        asked.forEach((item, index) => {
            if (checked.has(item.itemId)) return
            checked.add(item.itemId)
            const text = item.title!.trim()
            const previous = asked.slice(Math.max(0, index - 2), index).map((earlier) => earlier.title!.trim())
            // Only speech-to-text output loses emphasis cues; typed messages keep their capitals and ?!.
            const voice = !item.typed
            const cues = scanTone(text, { previous, voice })
            if (cues.personRequest) {
                offerRef.current(["asked_for_person"])
                return
            }
            if (!hasToneCues(cues)) return
            void checkTone({ text, previous, voice }).then((check) => {
                if (check?.action !== "escalate" || !check.reason) return
                const snoozed = check.reason === "frustration" && snoozeRef.current !== null && questionsRef.current <= snoozeRef.current
                if (!snoozed) offerRef.current([check.reason])
            })
        })
    }, [transcriptItems])

    if (!questions && !rating) return null
    return (
        <div className="app-container">
            {offerOpen && (
                <div className="pb-2">
                    <EscalationCard
                        reasons={offerReasons}
                        turns={handoff}
                        escalated={escalatedAt !== null ? escalation : null}
                        onEscalate={(channel) => {
                            onEscalate()
                            setEscalation(channel)
                            setEscalatedAt(questions)
                            report("escalation", channel)
                        }}
                        onDismiss={() => {
                            setOfferOpen(false)
                            if (offerReasons.includes("frustration")) snoozeRef.current = questions + FRUSTRATION_SNOOZE
                        }}
                    />
                </div>
            )}
            <div className="realtime-feedback">
                <RatingBar
                    // Asks again once the caller asks another question after rating.
                    value={ratedAt === questions ? rating : null}
                    hideWhenRated
                    onRate={(value) => {
                        setRating(value)
                        setRatedAt(questions)
                        report("rating", value)
                        if (value === "bad") offerPerson(["bad_rating"])
                    }}
                    onContact={() => {
                        setOfferReasons([])
                        setOfferOpen(true)
                    }}
                    onTellMore={() => setFeedbackOpen(true)}
                />
            </div>
            {feedbackOpen && rating && (
                <FeedbackDialog
                    sessionId={sessionId}
                    surface="realtime"
                    rating={rating}
                    recentQuestions={handoff.map((turn) => turn.question).slice(-3)}
                    turns={handoff}
                    onResult={(result, text) => {
                        report("feedback", result.action)
                        if (result.action === "escalate") recordOffer(result.reason === "asked_for_person" ? "asked_for_person" : "feedback_frustration")
                        setFeedback((current) => [...current, { at: new Date().toISOString(), rating, text, action: result.action, tone: result.tone }])
                    }}
                    onEscalate={(channel) => {
                        onEscalate()
                        setEscalation(channel)
                        setEscalatedAt(questions)
                        report("escalation", channel)
                    }}
                    onClose={() => setFeedbackOpen(false)}
                />
            )}
        </div>
    )
}

/** Documents from a `searchVercelDocs` result breadcrumb, shaped for the grader. */
function searchDocuments(item: TranscriptItem): RetrievedDocument[] {
    const results: unknown = item.data?.result?.results
    if (!Array.isArray(results)) return []
    return results.slice(0, 10).flatMap((doc) =>
        doc && typeof doc === "object" && Number.isInteger(doc.rank) && typeof doc.title === "string"
            ? [{
                  rank: doc.rank,
                  title: doc.title.slice(0, 300),
                  url: typeof doc.url === "string" ? doc.url.slice(0, 500) : null,
                  passages: typeof doc.content === "string" ? doc.content.split("\n\n").filter(Boolean).slice(0, 4).map((passage: string) => passage.slice(0, 3000)) : [],
              } as RetrievedDocument]
            : [],
    )
}

/** The latest question, everything the model said after it, and the docs it searched, once the answer is complete. */
function latestExchange(items: TranscriptItem[]) {
    const userIndex = items.findLastIndex((item) => item.type === "MESSAGE" && item.role === "user" && !item.isHidden && item.title?.trim())
    if (userIndex < 0) return null
    const after = items.slice(userIndex + 1)
    const replies = after.filter((item) => item.type === "MESSAGE" && item.role === "assistant" && !item.isHidden && item.title?.trim())
    if (!replies.length || replies.some((item) => item.status !== "DONE")) return null
    const search = after.findLast((item) => item.type === "BREADCRUMB" && item.title === "Function result: searchVercelDocs")
    return {
        key: replies.at(-1)!.itemId,
        question: items[userIndex].title!.trim(),
        answer: replies.map((item) => item.title!.trim()).join(" "),
        documents: search ? searchDocuments(search) : [],
    }
}

/**
 * Keep each live voice answer in Results with the model that gave it, its
 * latency, and a grade (when grading is on in Compare), so models can be
 * compared on the same questions while switching between them.
 */
function RealtimeAnswerRecorder() {
    const { transcriptItems } = useTranscript()
    const itemsRef = useRef(transcriptItems)
    const pendingRef = useRef<{ metric: RealtimeTurnMetric; at: number } | null>(null)
    const recordedRef = useRef(new Set<string>())

    function flush() {
        const pending = pendingRef.current
        if (!pending) return
        // Give the transcript a few seconds to finish; drop the turn after that rather than pair it with the next one.
        if (Date.now() - pending.at > 10_000) {
            pendingRef.current = null
            return
        }
        const exchange = latestExchange(itemsRef.current)
        if (!exchange) return
        pendingRef.current = null
        if (recordedRef.current.has(exchange.key)) return
        recordedRef.current.add(exchange.key)
        const { metric } = pending
        recordAnswer(
            { surface: "realtime", question: exchange.question, documents: exchange.documents, judge: storedJudge() },
            {
                kind: "voice",
                model: metric.model,
                label: REALTIME_MODELS.find((option) => option.id === metric.model)?.label ?? metric.model,
                answer: exchange.answer,
                firstResponseMs: metric.firstResponseMs ?? null,
                totalMs: metric.completionMs ?? null,
                costUsd: null,
                outputTokens: null,
            },
        )
    }

    useEffect(() => {
        itemsRef.current = transcriptItems
        flush()
    })

    useEffect(
        () =>
            onRealtimeTurn((metric) => {
                // Only turns that produced an answer; cancelled or failed turns have nothing to grade.
                if (metric.outcome !== "success" && metric.outcome !== "partial_output") return
                pendingRef.current = { metric, at: Date.now() }
                flush()
            }),
        [],
    )

    return null
}

// Native realtime voice (speech-to-speech). Mounted only while the tab is
// open, so leaving the tab releases the microphone and closes the session.
export function RealtimeView({ onUseTextChat }: { onUseTextChat: () => void }) {
    // Use custom hooks for different aspects of the application
    const { selectedAgentName, setSelectedAgentName, selectedAgentConfigSet } =
        useAgentSelection()

    const { isEventsPaneExpanded, setIsEventsPaneExpanded } = useEventsPaneState()
    const taskResult = useTaskResult()
    const { begin, finish } = taskResult
    const activeTurn = useRef<ReturnType<typeof begin> | null>(null)
    const startTaskTurn = useCallback((model: string, startedAt: number) => {
        activeTurn.current = begin("voice", model, startedAt)
    }, [begin])
    const endTaskTurn = useCallback((model: string, producedAnswer: boolean, at?: number) => {
        const turn = activeTurn.current
        activeTurn.current = null
        if (turn) finish(turn, { model, producedAnswer, at })
    }, [finish])

    const {
        sessionStatus,
        connectionError,
        isVoiceSwitchPending,
        microphoneRequired,
        audioPlaybackBlocked,
        retryAudioPlayback,
        localStream,
        remoteStream,
        supportsPushToTalk,
        isPTTActive,
        setIsPTTActive,
        isPTTUserSpeaking,
        isAudioPlaybackEnabled,
        setIsAudioPlaybackEnabled,
        userText,
        setUserText,
        onToggleConnection,
        selectVoiceAgent,
        handleSendTextMessage,
        handleTalkButtonDown,
        handleTalkButtonUp,
        canSend,
    } = useRealtimeConnection({
        selectedAgentName,
        setSelectedAgentName,
        selectedAgentConfigSet,
        onTaskTurnStart: startTaskTurn,
        onTaskTurnEnd: endTaskTurn,
    })

    return (
        <>

            {isVoiceSwitchPending && (
                <div className="app-container app-alert" role="status">
                    <div className="audio-notice">Waiting for this reply to finish before switching models.</div>
                </div>
            )}

            {microphoneRequired && (
                <MicrophoneRequiredDialog onRetry={onToggleConnection} onDismiss={onUseTextChat} />
            )}

            {audioPlaybackBlocked && (
                <div className="app-container app-alert" role="status">
                    <div className="audio-notice">
                        <span>You’re connected. Tap to hear the model.</span>
                        <button className="btn btn-primary" onClick={retryAudioPlayback}>Enable audio</button>
                    </div>
                </div>
            )}

            {connectionError && !microphoneRequired && (
                <div className="app-container app-alert" role="alert">
                    <div className="rounded-md border border-[var(--ds-red-400)] bg-[var(--ds-red-100)] p-4 text-sm text-[var(--ds-red-900)]">
                        <p className="font-semibold">Connection needs attention</p>
                        <p className="mt-1">{connectionError}</p>
                        {sessionStatus === "DISCONNECTED" && (
                            <button className="btn btn-soft mt-3" onClick={onToggleConnection}>Try again</button>
                        )}
                    </div>
                </div>
            )}

            <Main
                userText={userText}
                setUserText={setUserText}
                onSendMessage={handleSendTextMessage}
                canSend={canSend}
                localStream={localStream}
                remoteStream={remoteStream}
                isEventsPaneExpanded={isEventsPaneExpanded}
                sessionStatus={sessionStatus}
                selectedAgentName={selectedAgentName}
                selectedAgentConfigSet={selectedAgentConfigSet}
                onAgentChange={selectVoiceAgent}
                agentSelectionDisabled={sessionStatus === "CONNECTING"}
                onToggleConnection={() => {
                    // A new call starts a new task.
                    if (sessionStatus === "DISCONNECTED") taskResult.reset()
                    onToggleConnection()
                }}
            />

            {taskResult.prompt && <div className="app-container"><TaskFeedback tracker={taskResult} /></div>}
            <RealtimeFeedback model={selectedAgentName} onEscalate={taskResult.escalate} />
            <RealtimeAnswerRecorder />

            <BottomToolbar
                sessionStatus={sessionStatus}
                supportsPushToTalk={supportsPushToTalk}
                isPTTActive={isPTTActive}
                setIsPTTActive={setIsPTTActive}
                isPTTUserSpeaking={isPTTUserSpeaking}
                handleTalkButtonDown={handleTalkButtonDown}
                handleTalkButtonUp={handleTalkButtonUp}
                isEventsPaneExpanded={isEventsPaneExpanded}
                setIsEventsPaneExpanded={setIsEventsPaneExpanded}
                isAudioPlaybackEnabled={isAudioPlaybackEnabled}
                setIsAudioPlaybackEnabled={setIsAudioPlaybackEnabled}
            />
        </>
    )
}
