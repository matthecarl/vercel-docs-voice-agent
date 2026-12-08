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
import { useSessionOutcome, type SessionDraft } from "@/app/hooks/useSessionOutcome"
import { REALTIME_MODELS } from "@/app/lib/models"
import {
    hasToneCues,
    offersModelSwitch,
    scanTone,
    sessionOutcome,
    SNOOZABLE_REASONS,
    SWITCH_REASONS,
    type EscalationChannel,
    type EscalationReason,
    type HandoffTurn,
    type SessionRating,
} from "@/app/lib/outcomes"
import { checkTone } from "@/app/lib/client/zeit"
import { evalHistory, newRecordId, type FeedbackEntry, type ModelSwitch } from "@/app/lib/client/history"
import { summarizeByModel, type AnswerGrade } from "@/app/lib/evaluation"
import { resolvedRates, suggestSwitch } from "@/app/lib/model-switch"
import { voiceAnswerChecks, voiceDocsGaps } from "@/app/lib/voice-docs-gap"
import { recordAnswer, storedJudge } from "@/app/lib/client/answers"
import { onRealtimeTurn, type RealtimeTurnMetric } from "@/app/lib/client/realtimeTurns"
import type { RetrievedDocument } from "@/app/lib/client/zeit"
import type { TranscriptItem, VoiceHandoffContext } from "@/app/types"
import { EscalationCard, FeedbackDialog, RatingBar } from "./SessionFeedback"
import { TaskFeedback } from "./TaskFeedback"

/** After a tone or repetition offer is dismissed, skip those offers for this many questions. */
const OFFER_SNOOZE = 2
/** Caller messages after a model switch (the new model confirms the question first) that still count as the switched answer. */
const SWITCH_WINDOW = 3

/** A new object per graded miss, so the same question graded wrong twice still counts. */
interface MissedAnswer {
    questionId: string
}

const isCallerQuestion = (item: TranscriptItem) =>
    item.type === "MESSAGE" && item.role === "user" && !item.isHidden && item.status === "DONE" && !!item.title?.trim() && !/^\[(Transcribing\.\.\.|inaudible)\]$/.test(item.title)

/**
 * Rate the voice session and reach a person. The voice agent points callers
 * here when it cannot help, and the card opens on its own when a caller asks
 * for a person, sounds frustrated, or gets an answer the docs do not cover.
 */
function RealtimeFeedback({
    model,
    agents,
    connected,
    missedAnswer,
    onEscalate,
    onSwitch,
}: {
    model: string
    /** Voice profiles the caller can switch to. */
    agents: string[]
    connected: boolean
    /** The latest answer graded wrong although the docs cover the question, by the caller question it answered. */
    missedAnswer: MissedAnswer | null
    onEscalate: () => void
    onSwitch: (agent: string, context: VoiceHandoffContext) => void
}) {
    const { transcriptItems } = useTranscript()
    const [sessionId] = useState(newRecordId)
    const [startedAt] = useState(() => new Date().toISOString())
    const [rating, setRating] = useState<SessionRating | null>(null)
    const [ratedAt, setRatedAt] = useState<number | null>(null)
    const [escalation, setEscalation] = useState<EscalationChannel | null>(null)
    const [escalatedAt, setEscalatedAt] = useState<number | null>(null)
    const [offerOpen, setOfferOpen] = useState(false)
    const [offerReasons, setOfferReasons] = useState<EscalationReason[]>([])
    // The caller question (transcript item id) the open offer is about.
    const [offerFor, setOfferFor] = useState<string | null>(null)
    const [offers, setOffers] = useState<EscalationReason[]>([])
    const offeredRef = useRef(new Set<string>())
    const [feedback, setFeedback] = useState<FeedbackEntry[]>([])
    const [feedbackOpen, setFeedbackOpen] = useState(false)
    const [switches, setSwitches] = useState<ModelSwitch[]>([])
    // Caller-message count at the latest switch: a miss soon after it goes to a person.
    const [switchedAt, setSwitchedAt] = useState<number | null>(null)
    const [unanswered, setUnanswered] = useState(0)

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

    const record: SessionDraft | null =
        questions || rating || escalation
            ? {
                  id: sessionId,
                  surface: "realtime",
                  startedAt,
                  model: modelId,
                  modelLabel: label,
                  questions,
                  helpful: 0,
                  notHelpful: 0,
                  unanswered,
                  rating,
                  escalation,
                  outcome,
                  offers,
                  feedback,
                  switches,
              }
            : null
    const { report } = useSessionOutcome("realtime", sessionId, record)

    function recordOffer(reason: EscalationReason) {
        setOffers((current) => (current.includes(reason) ? current : [...current, reason]))
        report("escalation_offer", reason)
    }

    const latestQuestionId = transcriptItems.findLast(isCallerQuestion)?.itemId ?? null

    // Lead with another model for a weak answer, unless the caller already switched for this question.
    const recentlySwitched = switchedAt !== null && questions <= switchedAt + SWITCH_WINDOW
    const switchReason = offersModelSwitch(offerReasons, { switched: recentlySwitched }) ? offerReasons.find((reason) => SWITCH_REASONS.includes(reason)) : undefined
    const switchTarget =
        switchReason && connected && model
            ? suggestSwitch(
                  model,
                  REALTIME_MODELS.filter((option) => agents.includes(option.id)),
                  { exclude: switches.map((entry) => entry.from), rates: resolvedRates(summarizeByModel(evalHistory.read()), "realtime", "voice") },
              )
            : null
    const switchOffered = offerOpen && escalatedAt === null && offerFor === latestQuestionId && !!switchTarget && !!switchReason
    const switchOfferKey = switchOffered ? `${questions}:${switchReason}` : ""
    const switchOfferedRef = useRef("")
    useEffect(() => {
        if (!switchOfferKey || switchOfferedRef.current === switchOfferKey) return
        switchOfferedRef.current = switchOfferKey
        report("switch_offer", switchOfferKey.split(":")[1])
    })

    /**
     * Open the handoff card for a caller question. Tone checks and grades arrive
     * late: one for an earlier question is dropped, and one for the question the
     * card already covers adds its reason, so a later weak-answer reason cannot
     * turn an ask for a person back into a model-switch offer.
     */
    function offerPerson(reasons: EscalationReason[], questionId: string | null = latestQuestionId) {
        if (questionId !== latestQuestionId) return
        const merge = offerOpen && offerFor === questionId
        setOfferReasons((current) => (merge ? [...current, ...reasons.filter((reason) => !current.includes(reason))] : reasons))
        setOfferFor(questionId)
        setOfferOpen(true)
        // A reason already on this question's card (the caller's words and the model's report can both ask for a person) is reported once.
        for (const reason of reasons) {
            const key = `${questionId}:${reason}`
            if (offeredRef.current.has(key)) continue
            offeredRef.current.add(key)
            recordOffer(reason)
        }
    }

    /** Hand the caller's latest question to the suggested voice model, the same way a spoken "switch to Gemini" does. */
    function trySwitch() {
        // Never hand over an earlier question once the caller has moved on.
        if (!switchTarget || !switchReason || offerFor !== latestQuestionId) return
        const question = (transcriptItems.find((item) => item.itemId === offerFor)?.title ?? handoff.at(-1)?.question ?? "").trim().slice(0, 500)
        onSwitch(switchTarget.id, {
            user_question: question,
            conversation_context: `The caller chose to try you because ${label ?? "the previous model"}'s answer to this question did not resolve it.`,
        })
        report("model_switch", switchTarget.id)
        setSwitches((current) => [...current, { at: new Date().toISOString(), from: model, to: switchTarget.id, reason: switchReason, helped: null }])
        setSwitchedAt(questions)
        setOfferOpen(false)
    }


    // A new question after a handoff clears the "support opened" note (the session record keeps it).
    useEffect(() => {
        if (escalatedAt !== null && questions > escalatedAt) {
            setOfferOpen(false)
            setEscalatedAt(null)
        }
    }, [questions, escalatedAt])

    // A card about an earlier question closes once the caller asks another one. Declared
    // before the tone effect below, so a card that effect opens for the new question stays open.
    useEffect(() => {
        if (offerOpen && escalatedAt === null && offerFor !== latestQuestionId) setOfferOpen(false)
    }, [offerOpen, escalatedAt, offerFor, latestQuestionId])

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
    // An answer graded wrong (when grading is on) offers another model, only while its question is still the latest.
    const missedRef = useRef(missedAnswer)
    useEffect(() => {
        if (!missedAnswer || missedAnswer === missedRef.current) return
        missedRef.current = missedAnswer
        offerRef.current(["wrong_answer"], missedAnswer.questionId)
    }, [missedAnswer])
    // An answer the docs do not cover offers a person, once per question, as soon as its text is final.
    const repliesCheckedRef = useRef<Set<string> | null>(null)
    const gapsRef = useRef(new Set<string>())
    useEffect(() => {
        const checks = voiceAnswerChecks(transcriptItems, isCallerQuestion)
        // Answers already on screen when this mounted were handled before.
        if (!repliesCheckedRef.current) {
            repliesCheckedRef.current = new Set(checks.map((check) => check.replyId))
            return
        }
        for (const check of checks) {
            if (repliesCheckedRef.current.has(check.replyId)) continue
            repliesCheckedRef.current.add(check.replyId)
            if (!check.unanswered || gapsRef.current.has(check.questionId)) continue
            gapsRef.current.add(check.questionId)
            setUnanswered((count) => count + 1)
            offerRef.current(["unknown_answer"], check.questionId)
        }
    }, [transcriptItems])
    // The voice model's own report_docs_gap call: the main docs-gap signal, ahead of
    // the reply-wording check above. Each question counts as unanswered once, whichever
    // comes first; an out-of-scope report settles its question so the wording check skips it.
    const reportsSeenRef = useRef<Set<string> | null>(null)
    useEffect(() => {
        const gaps = voiceDocsGaps(transcriptItems, isCallerQuestion)
        if (!reportsSeenRef.current) {
            reportsSeenRef.current = new Set(gaps.map((gap) => gap.reportId))
            return
        }
        for (const gap of gaps) {
            if (reportsSeenRef.current.has(gap.reportId)) continue
            reportsSeenRef.current.add(gap.reportId)
            if (gap.reason === "asked_for_person") {
                offerRef.current(["asked_for_person"], gap.questionId)
                continue
            }
            if (gapsRef.current.has(gap.questionId)) continue
            gapsRef.current.add(gap.questionId)
            if (gap.reason === "out_of_scope") continue
            setUnanswered((count) => count + 1)
            offerRef.current(["unknown_answer"], gap.questionId)
        }
    }, [transcriptItems])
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
                offerRef.current(["asked_for_person"], item.itemId)
                return
            }
            if (!hasToneCues(cues)) return
            void checkTone({ text, previous, voice }).then((check) => {
                // An ask for a person or real frustration goes to a person; mild frustration or a repeated question to another model first.
                const reason: EscalationReason | null =
                    check?.action === "escalate" && check.reason ? check.reason : check?.action === "apologize" ? "mild_frustration" : cues.rephrase ? "rephrased" : null
                if (!reason) return
                const snoozed = SNOOZABLE_REASONS.includes(reason) && snoozeRef.current !== null && questionsRef.current <= snoozeRef.current
                if (!snoozed) offerRef.current([reason], item.itemId)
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
                            if (offerReasons.some((reason) => SNOOZABLE_REASONS.includes(reason))) snoozeRef.current = questions + OFFER_SNOOZE
                        }}
                        switchTo={switchOffered ? { label: switchTarget!.label, onSwitch: trySwitch } : null}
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
                        setOfferFor(latestQuestionId)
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
        questionId: items[userIndex].itemId,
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
function RealtimeAnswerRecorder({ onGraded }: { onGraded: (grade: AnswerGrade, questionId: string) => void }) {
    const { transcriptItems } = useTranscript()
    const itemsRef = useRef(transcriptItems)
    const pendingRef = useRef<{ metric: RealtimeTurnMetric; at: number } | null>(null)
    const recordedRef = useRef(new Set<string>())
    const onGradedRef = useRef(onGraded)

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
            {
                surface: "realtime",
                question: exchange.question,
                documents: exchange.documents,
                judge: storedJudge(),
                onGrade: (state) => {
                    if (state.status === "done") onGradedRef.current(state.grade, exchange.questionId)
                },
            },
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
        onGradedRef.current = onGraded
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
    const [missedAnswer, setMissedAnswer] = useState<MissedAnswer | null>(null)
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
        handoffVoiceAgent,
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
            <RealtimeFeedback
                model={selectedAgentName}
                agents={selectedAgentConfigSet?.map((agent) => agent.name) ?? []}
                connected={sessionStatus === "CONNECTED" && !isVoiceSwitchPending}
                missedAnswer={missedAnswer}
                onEscalate={taskResult.escalate}
                onSwitch={handoffVoiceAgent}
            />
            <RealtimeAnswerRecorder
                onGraded={(grade, questionId) => {
                    if (grade.docsCoverQuestion && (grade.verdict === "incorrect" || grade.verdict === "partially_correct")) setMissedAnswer({ questionId })
                }}
            />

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
