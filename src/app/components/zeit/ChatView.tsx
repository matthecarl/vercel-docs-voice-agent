"use client"

import { startTurnMetrics } from "@/app/lib/client/turn-metrics"
import React, { useEffect, useRef, useState } from "react"
import { useEveAgent } from "eve/react"
import {
    DEFAULT_REASONING_MODEL,
    DEFAULT_SPEECH_MODEL,
    DEFAULT_TRANSCRIPTION_MODEL,
    getReasoningModel,
    getSpeechModel,
    getTranscriptionModel,
    REASONING_MODELS,
    type ProviderId,
} from "@/app/lib/models"
import { summarizeByModel, type Verdict } from "@/app/lib/evaluation"
import { resolvedRates, suggestSwitch } from "@/app/lib/model-switch"
import {
    checkTone,
    citedRanks,
    formatMs,
    sendOutcomeEvent,
    transcribeRecording,
    type AnswerMetrics,
    type RetrievalPayload,
} from "@/app/lib/client/zeit"
import { emptyEveChatLog, reduceEveEvent, turnAnswer, turnMetrics, type ChatError, type EveTurnInfo, type TurnAnswer } from "@/app/lib/client/eve-chat"
import {
    escalationReasons,
    hasToneCues,
    looksUnanswered,
    offersModelSwitch,
    scanTone,
    sessionOutcome,
    SNOOZABLE_REASONS,
    SWITCH_REASONS,
    type AnswerFeedback,
    type EscalationChannel,
    type EscalationReason,
    type HandoffTurn,
    type SessionRating,
    type ToneEscalation,
    type TurnSignal,
} from "@/app/lib/outcomes"
import { evalHistory, sessionHistory, type FeedbackEntry, type ModelSwitch, type SessionRecord } from "@/app/lib/client/history"
import { recordAnswer, storedJudge } from "@/app/lib/client/answers"
import { useTaskResult } from "@/app/hooks/useTaskResult"
import { stopSpeech } from "@/app/lib/client/speechPlayback"
import { AnswerFeedbackButtons, EscalationCard, FeedbackDialog, RatingBar } from "./SessionFeedback"
import { TaskFeedback } from "./TaskFeedback"
import {
    AnswerMarkdown,
    AnswerMetricsList,
    ProviderBadge,
    ReasoningModelSelect,
    RecordButton,
    SourcesPanel,
    SpeakButton,
    SpeechControls,
    SpeechModelSelect,
    TranscriptionModelSelect,
    isBoolean,
    isReasoningId,
    isSpeechId,
    isString,
    isTranscriptionId,
    usePersistentState,
} from "./ModelUi"

export const EXAMPLE_QUESTIONS = [
    "How do I configure provider fallbacks in AI Gateway?",
    "How do preview deployments differ from production?",
    "How do I add environment variables to a project?",
    "What does Fluid compute change for functions?",
]

interface VoiceInput {
    model: string
    latencyMs: number
    costUsd: number | null
}

/** One question in Chat. The answer itself lives in the eve session; see ChatTurnView. */
interface ChatRecord {
    id: string
    question: string
    voice?: VoiceInput
    recordedAt?: number
    model: string
    provider: ProviderId
    label: string
    /** The eve delivery that carried the question, once the agent accepted it. */
    deliveryId?: string
    /** Sending failed or was stopped before the agent accepted the question. */
    sendError?: ChatError
    /** The answer as it stood when its eve session ended, kept once a new session takes over. */
    archived?: { info?: EveTurnInfo; answer: TurnAnswer }
    /** Milliseconds from sending to the first visible answer text, and to the end of the turn. */
    firstTokenMs?: number
    totalMs?: number
    /** Set when the question asked for a person or its tone called for one. */
    tone?: ToneEscalation | null
    feedback?: AnswerFeedback
    /** The question repeats one of the previous two. */
    rephrased?: boolean
    /** The tone model read mild frustration. */
    mildFrustration?: boolean
    /** The live grade, when grading is on. */
    verdict?: Verdict
    docsCoverQuestion?: boolean
    /** Set on a retry of the previous question with another model. */
    switchedFrom?: { model: string; reason: EscalationReason; at: string }
}

/** A question joined with its answer from the eve session. */
interface ChatTurn extends ChatRecord {
    retrieval: RetrievalPayload | null
    searching: boolean
    text: string
    status: "pending" | "streaming" | "done" | "error"
    metrics?: AnswerMetrics
    error?: ChatError
}

interface SwitchRetry {
    model: string
    from: string
    reason: EscalationReason
}

const newId = () => Math.random().toString(36).slice(2, 10)

/** A finished answer: done, or failed for a reason other than the user pressing Stop. */
const isFinished = (turn: ChatTurn) => turn.status === "done" || (turn.status === "error" && turn.error?.code !== "stopped")

const isUnanswered = (turn: ChatTurn) => turn.status === "error" || looksUnanswered(turn.text, turn.retrieval?.documents.length ?? 0)

/** Graded incorrect or partly correct although the docs cover the question: a model miss, not a retrieval gap. */
const gradedWrong = (turn: ChatTurn) => turn.docsCoverQuestion === true && (turn.verdict === "incorrect" || turn.verdict === "partially_correct")

const toSignal = (turn: ChatTurn): TurnSignal => ({
    unanswered: isUnanswered(turn),
    feedback: turn.feedback,
    tone: turn.tone,
    gradedWrong: gradedWrong(turn),
    rephrased: turn.rephrased,
    mildFrustration: turn.mildFrustration,
    switched: !!turn.switchedFrom,
})

/** Whether a switch retry helped: the user's feedback first, then the grade. Null until known. */
function switchHelped(turn: ChatTurn): boolean | null {
    if (turn.feedback) return turn.feedback === "helpful"
    if (turn.status !== "done" && turn.status !== "error") return null
    if (isUnanswered(turn) || gradedWrong(turn)) return false
    return turn.verdict === "correct" ? true : null
}

/** After a tone or repetition offer is dismissed, skip those offers for this many questions. */
const OFFER_SNOOZE = 2

function handoffTurns(turns: ChatTurn[]): HandoffTurn[] {
    return turns.map((turn) => {
        const documents = turn.retrieval?.documents ?? []
        const cited = citedRanks(turn.text)
        const sources = documents.filter((doc) => doc.url && (!cited.size || cited.has(doc.rank))).map((doc) => doc.url!)
        return { question: turn.question, answer: turn.text, sources }
    })
}

export function ChatView() {
    const [model, setModel] = usePersistentState("zeit.chat.model", DEFAULT_REASONING_MODEL, isReasoningId)
    const [sttModel, setSttModel] = usePersistentState("zeit.stt.model", DEFAULT_TRANSCRIPTION_MODEL, isTranscriptionId)
    const [ttsModel, setTtsModel] = usePersistentState("zeit.tts.model", DEFAULT_SPEECH_MODEL, isSpeechId)
    const [ttsVoice, setTtsVoice] = usePersistentState("zeit.tts.voice", getSpeechModel(DEFAULT_SPEECH_MODEL)?.voices[0]?.id ?? "", isString)
    const [speakReplies, setSpeakReplies] = usePersistentState("zeit.chat.speak", false, isBoolean)
    const [sidebarCollapsed, setSidebarCollapsed] = useState(true)

    const [records, setRecords] = useState<ChatRecord[]>([])
    const [log, setLog] = useState(emptyEveChatLog)
    const [input, setInput] = useState("")
    const [sending, setSending] = useState(false)
    const [transcribing, setTranscribing] = useState(false)
    const [voiceError, setVoiceError] = useState<string | null>(null)
    const scrollRef = useRef<HTMLDivElement>(null)
    const taskResult = useTaskResult()
    // Per-question measurements that do not render: turn metrics, the task, and send time.
    const pendingRef = useRef(new Map<string, { metric: ReturnType<typeof startTurnMetrics>; task: ReturnType<typeof taskResult.begin>; sentAt: number }>())
    const labelRef = useRef("The model")
    // The eve Chat agent (agent/): it keeps the conversation, searches the docs with
    // search_docs, and answers with the model each question names in clientContext.
    // eve ends a session when a model call fails, and an ended session takes no more messages.
    const sessionEndedRef = useRef(false)
    const agent = useEveAgent({
        onEvent: (event) => {
            if (event.type === "session.ended") sessionEndedRef.current = true
            setLog((current) => reduceEveEvent(current, event, labelRef.current))
        },
    })

    // Session outcome signals: a session rating, per-answer feedback, and any human handoff.
    const [sessionId, setSessionId] = useState(newId)
    const [startedAt, setStartedAt] = useState<string | null>(null)
    const [rating, setRating] = useState<{ value: SessionRating; atTurn: number } | null>(null)
    const [escalation, setEscalation] = useState<{ channel: EscalationChannel; turnId: string } | null>(null)
    const [dismissedTurnId, setDismissedTurnId] = useState<string | null>(null)
    const [contactTurnId, setContactTurnId] = useState<string | null>(null)
    // Finished-answer count when a tone or repetition offer was last dismissed.
    const [offerSnoozedAt, setOfferSnoozedAt] = useState<number | null>(null)
    const [offers, setOffers] = useState<EscalationReason[]>([])
    const [feedback, setFeedback] = useState<FeedbackEntry[]>([])
    const [feedbackOpen, setFeedbackOpen] = useState(false)
    const offeredRef = useRef(new Set<string>())
    const outcomeRef = useRef<{ sessionId: string; record: Omit<SessionRecord, "updatedAt"> | null }>({ sessionId, record: null })

    // A stored voice that the selected speech model no longer offers falls back to its first voice.
    const speech = getSpeechModel(ttsModel)
    const voice = speech?.voices.some((candidate) => candidate.id === ttsVoice) ? ttsVoice : (speech?.voices[0]?.id ?? "")

    // Join each question with its answer in the eve session.
    const turns: ChatTurn[] = records.map((record) => {
        const { info, answer } = record.archived ?? liveAnswer(record)
        let status: ChatTurn["status"] = answer.text ? "streaming" : "pending"
        let error: ChatError | undefined
        if (record.sendError) {
            status = "error"
            error = record.sendError
        } else if (info?.outcome === "completed") status = "done"
        else if (info?.outcome === "failed") {
            status = "error"
            error = info.error ?? undefined
        } else if (info?.outcome === "cancelled") {
            status = answer.text ? "done" : "error"
            if (!answer.text) error = { code: "stopped", message: "Stopped." }
        }
        const metrics = status === "done" && record.totalMs !== undefined
            ? turnMetrics(info, answer, { firstTokenMs: record.firstTokenMs ?? null, totalMs: record.totalMs })
            : undefined
        return { ...record, ...answer, status, error, metrics }
    })
    function liveAnswer(record: ChatRecord) {
        const turnId = record.deliveryId ? log.turnByDelivery[record.deliveryId] : undefined
        return { info: turnId ? log.turns[turnId] : undefined, answer: turnAnswer(agent.messages, turnId) }
    }

    // Keep the answers on screen and start a new eve session. The channel seeds it with the
    // old session's answered questions (agent/lib/prior-history.ts), so a failed or retried
    // question drops out of the model's history while the conversation carries on.
    function continueInNewSession() {
        const previous = agent.session?.sessionId
        setRecords((current) => current.map((record) => (record.archived || !record.deliveryId ? record : { ...record, archived: liveAnswer(record) })))
        agent.newSession()
        setLog(emptyEveChatLog())
        sessionEndedRef.current = false
        return previous
    }
    const busy = sending || turns.some((turn) => turn.status === "pending" || turn.status === "streaming")

    useEffect(() => {
        const scroller = scrollRef.current
        if (scroller) scroller.scrollTop = scroller.scrollHeight
    }, [records, agent.messages])

    function updateTurn(id: string, patch: (turn: ChatRecord) => Partial<ChatRecord>) {
        setRecords((current) => current.map((turn) => (turn.id === id ? { ...turn, ...patch(turn) } : turn)))
    }

    // Time the first visible answer text and the end of each turn, then record the
    // finished answer once: task result, browser turn metrics, Results history, and grading.
    const settledKey = turns.map((turn) => `${turn.id}:${turn.status}:${turn.text ? 1 : 0}:${turn.totalMs ?? ""}`).join("|")
    useEffect(() => {
        for (const turn of turns) {
            const pending = pendingRef.current.get(turn.id)
            if (!pending) continue
            const elapsed = Math.round(performance.now() - pending.sentAt)
            if (turn.text && turn.firstTokenMs === undefined) {
                pending.metric.firstResponse()
                updateTurn(turn.id, () => ({ firstTokenMs: elapsed }))
            }
            if (turn.status !== "done" && turn.status !== "error") continue
            if (turn.totalMs === undefined) {
                // Record the end time first; metrics derive from it on the next render.
                updateTurn(turn.id, () => ({ totalMs: elapsed }))
                continue
            }
            pendingRef.current.delete(turn.id)
            finishTurn(turn, pending)
        }
    }, [settledKey])

    function finishTurn(turn: ChatTurn, pending: { metric: ReturnType<typeof startTurnMetrics>; task: ReturnType<typeof taskResult.begin> }) {
        const finishReason = turn.metrics?.finishReason
        pending.metric.finish(
            turn.status === "done"
                ? !turn.text.trim() ? "empty_output" : finishReason === "length" || finishReason === "content-filter" ? "partial_output" : "success"
                : turn.error?.code === "stopped" ? "cancelled" : turn.error?.code === "timeout" ? "timeout" : turn.text ? "partial_output" : "error",
        )
        const costUsd = turn.metrics?.costUsd ?? null
        const completed = turn.status === "done"
        taskResult.finish(pending.task, {
            model: turn.metrics?.responseModel || turn.model,
            costUsd: costUsd == null && turn.voice?.costUsd == null ? null : (costUsd ?? 0) + (turn.voice?.costUsd ?? 0),
            partialCost: costUsd == null || (!!turn.voice && turn.voice.costUsd == null) || (completed && speakReplies),
            additionalModels: [...(turn.voice ? [turn.voice.model] : []), ...(completed && speakReplies ? [ttsModel] : [])],
            producedAnswer: !!turn.text.trim(),
        })
        if (!completed || !turn.metrics) return
        recordAnswer(
            {
                surface: "chat",
                question: turn.question,
                documents: turn.retrieval?.documents ?? [],
                judge: storedJudge(),
                onGrade: (state) => {
                    if (state.status === "done") updateTurn(turn.id, () => ({ verdict: state.grade.verdict, docsCoverQuestion: state.grade.docsCoverQuestion }))
                },
            },
            {
                kind: "text",
                model: turn.model,
                label: turn.label,
                answer: turn.text,
                firstResponseMs: turn.metrics.timeToFirstTokenMs,
                totalMs: turn.metrics.totalMs,
                costUsd: turn.metrics.costUsd,
                outputTokens: turn.metrics.outputTokens,
            },
        )
    }

    async function send(question: string, voiceInput?: VoiceInput, recordedAt?: number, recordedTask?: ReturnType<typeof taskResult.begin>, retry?: SwitchRetry) {
        const text = question.trim()
        const selected = getReasoningModel(retry?.model ?? model)
        if (!text || busy || agent.status === "resuming" || (transcribing && !recordedTask) || !selected) return
        // A new question replaces the reply that is still being spoken.
        stopSpeech()
        const id = newId()
        const task = recordedTask ?? taskResult.begin("chat", selected.id)
        // Read the question's tone alongside the answer. Most questions have no cue and cost nothing.
        // A switch retry repeats the question on purpose, so it is not read for tone.
        const previous = records.map((turn) => turn.question).slice(-2)
        const voiceText = !!voiceInput
        const cues = retry ? null : scanTone(text, { previous, voice: voiceText })
        const askedForPerson = !!cues?.personRequest
        if (cues && !askedForPerson && hasToneCues(cues)) {
            void checkTone({ text, previous, voice: voiceText }).then((check) => {
                if (check?.action === "escalate" && check.reason) updateTurn(id, () => ({ tone: check.reason }))
                else if (check?.action === "apologize") updateTurn(id, () => ({ mildFrustration: true }))
            })
        }
        if (!startedAt) setStartedAt(new Date().toISOString())
        setRecords((current) => [
            ...current,
            { id, question: text, voice: voiceInput, recordedAt, model: selected.id, provider: selected.provider, label: selected.label, tone: askedForPerson ? "asked_for_person" : null,
              rephrased: !!cues?.rephrase, ...(retry && { switchedFrom: { model: retry.from, reason: retry.reason, at: new Date().toISOString() } }) },
        ])
        setInput("")
        setSending(true)
        labelRef.current = selected.label
        pendingRef.current.set(id, {
            metric: startTurnMetrics(selected.id, "chat", recordedAt === undefined ? "text" : "recorded_text", recordedAt),
            task,
            sentAt: recordedAt ?? performance.now(),
        })
        try {
            // An ended session takes no more messages, and a retry with another model must not
            // see the failed attempt, so both continue in a new session.
            const continueFrom = sessionEndedRef.current || retry ? continueInNewSession() : undefined
            // The agent keeps the conversation; each question names its model.
            const delivery = await agent.send(text, { clientContext: { model: selected.id, ...(continueFrom && { continueFrom }) } })
            updateTurn(id, () => ({ deliveryId: delivery.deliveryId }))
        } catch (failure) {
            updateTurn(id, () => ({ sendError: { message: failure instanceof Error && failure.message ? failure.message : "The request failed." } }))
        } finally {
            setSending(false)
        }
    }

    function stop() {
        void agent.cancel().catch(() => undefined)
    }

    async function onRecorded(wav: Blob, recordedAt: number) {
        const task = taskResult.begin("voice", model, Date.now() - Math.max(0, Math.round(performance.now() - recordedAt)))
        setVoiceError(null)
        setTranscribing(true)
        let transcriptionCost: number | null = null
        try {
            const result = await transcribeRecording(wav, sttModel)
            transcriptionCost = result.costUsd
            if (!result.text.trim()) throw new Error("No speech was recognized. Try again.")
            await send(result.text, { model: result.model, latencyMs: result.latencyMs, costUsd: transcriptionCost }, recordedAt, task)
        } catch (failure) {
            taskResult.finish(task, { model, additionalModels: [sttModel], costUsd: transcriptionCost, producedAnswer: false })
            startTurnMetrics(model, "chat", "recorded_text", recordedAt).finish("transcription_error")
            setVoiceError(failure instanceof Error ? failure.message : "Transcription failed.")
        } finally {
            setTranscribing(false)
        }
    }

    const latestId = turns[turns.length - 1]?.id

    // ---- Outcome tracking and human handoff ----
    const finished = turns.filter(isFinished)
    const signals = finished.map(toSignal)
    const latestTurn = turns.at(-1)
    const latestAnswer = finished.at(-1)
    const snoozed = offerSnoozedAt !== null && finished.length <= offerSnoozedAt + OFFER_SNOOZE
    const reasons =
        !busy && latestTurn && latestAnswer?.id === latestTurn.id
            ? escalationReasons({ turns: signals, rating: rating?.value ?? null, ratedAtTurn: rating?.atTurn ?? null }).filter(
                  (reason) => !(snoozed && SNOOZABLE_REASONS.includes(reason)),
              )
            : []
    // Lead with another model for a weak answer; a switch that did not help goes to a person.
    const switchReason = offersModelSwitch(reasons, signals.at(-1)) ? reasons.find((reason) => SWITCH_REASONS.includes(reason)) : undefined
    const switchTarget =
        switchReason && latestTurn
            ? suggestSwitch(latestTurn.model, REASONING_MODELS, {
                  // Models already switched away from, and any that this Gateway plan refused or could not serve.
                  exclude: turns.flatMap((turn) => [
                      ...(turn.switchedFrom ? [turn.switchedFrom.model] : []),
                      ...(turn.error?.code === "plan_restricted" || turn.error?.code === "model_unavailable" ? [turn.model] : []),
                  ]),
                  rates: resolvedRates(summarizeByModel(evalHistory.read()), "chat", "text"),
              })
            : null
    const switches: ModelSwitch[] = turns.flatMap((turn) =>
        turn.switchedFrom
            ? [{ at: turn.switchedFrom.at, from: turn.switchedFrom.model, to: turn.model, reason: turn.switchedFrom.reason, helped: switchHelped(turn) }]
            : [],
    )
    const showEscalation =
        !!latestTurn &&
        !busy &&
        (escalation?.turnId === latestTurn.id || contactTurnId === latestTurn.id || (reasons.length > 0 && dismissedTurnId !== latestTurn.id))
    const record: Omit<SessionRecord, "updatedAt"> | null = turns.length
        ? {
              id: sessionId,
              surface: "chat",
              startedAt: startedAt ?? new Date(0).toISOString(),
              model: (latestAnswer ?? latestTurn)?.model ?? null,
              modelLabel: (latestAnswer ?? latestTurn)?.label ?? null,
              questions: turns.length,
              helpful: signals.filter((signal) => signal.feedback === "helpful").length,
              notHelpful: signals.filter((signal) => signal.feedback === "not_helpful").length,
              unanswered: signals.filter((signal) => signal.unanswered).length,
              rating: rating?.value ?? null,
              escalation: escalation?.channel ?? null,
              outcome: sessionOutcome({ turns: signals, rating: rating?.value ?? null, escalated: !!escalation }),
              offers,
              feedback,
              switches,
          }
        : null
    const recordJson = record ? JSON.stringify(record) : ""

    // Keep this browser's session history current; Results charts read it.
    useEffect(() => {
        if (!recordJson) return
        const next = JSON.parse(recordJson) as Omit<SessionRecord, "updatedAt">
        const previous = outcomeRef.current.record
        outcomeRef.current = { sessionId: next.id, record: next }
        sessionHistory.upsert({ ...next, updatedAt: new Date().toISOString() })
        if (previous?.id !== next.id || previous.outcome !== next.outcome) reportOutcome(next)
    }, [recordJson])

    // Report the final outcome when the page goes away mid-session.
    useEffect(() => {
        const onPageHide = () => reportOutcome(outcomeRef.current.record)
        window.addEventListener("pagehide", onPageHide)
        return () => window.removeEventListener("pagehide", onPageHide)
    }, [])

    // Report each automatic handoff offer once per answer and reason; with escalation events this gives an acceptance rate per reason.
    const offerKey = showEscalation && latestTurn && reasons.length && dismissedTurnId !== latestTurn.id ? `${latestTurn.id}:${reasons.join(",")}` : ""
    useEffect(() => {
        if (!offerKey) return
        const [turnId, list] = offerKey.split(":")
        for (const reason of list.split(",") as EscalationReason[]) {
            const key = `${turnId}:${reason}`
            if (offeredRef.current.has(key)) continue
            offeredRef.current.add(key)
            recordOffer(reason)
        }
    }, [offerKey])

    // Report each "Try another model" offer once per answer.
    const switchOfferKey = showEscalation && latestTurn && switchTarget && switchReason && dismissedTurnId !== latestTurn.id && contactTurnId !== latestTurn.id ? `${latestTurn.id}:${switchReason}` : ""
    useEffect(() => {
        if (!switchOfferKey || offeredRef.current.has(`switch:${switchOfferKey}`)) return
        offeredRef.current.add(`switch:${switchOfferKey}`)
        report("switch_offer", switchOfferKey.split(":")[1])
    }, [switchOfferKey])

    /** Ask the latest question again with the suggested model, and keep that model for what follows. */
    function trySwitch() {
        // send() ignores a question while another answer or a transcription is running.
        if (!latestTurn || !switchTarget || !switchReason || busy || transcribing) return
        sendOutcomeEvent({ sessionId, surface: "chat", event: "model_switch", value: switchTarget.id, model: latestTurn.model, questions: turns.length })
        setModel(switchTarget.id)
        void send(latestTurn.question, undefined, undefined, undefined, { model: switchTarget.id, from: latestTurn.model, reason: switchReason })
    }

    function recordOffer(reason: EscalationReason) {
        setOffers((current) => (current.includes(reason) ? current : [...current, reason]))
        report("escalation_offer", reason)
    }

    function reportOutcome(current: Omit<SessionRecord, "updatedAt"> | null) {
        if (!current) return
        sendOutcomeEvent({ sessionId: current.id, surface: "chat", event: "outcome", value: current.outcome, model: current.model, questions: current.questions })
    }

    function report(event: "rating" | "answer_feedback" | "escalation" | "escalation_offer" | "feedback" | "switch_offer", value: string) {
        sendOutcomeEvent({ sessionId, surface: "chat", event, value, model: record?.model ?? null, questions: turns.length })
    }

    function rate(value: SessionRating) {
        setRating({ value, atTurn: finished.length })
        report("rating", value)
    }

    function giveFeedback(turnId: string, feedback: AnswerFeedback) {
        updateTurn(turnId, () => ({ feedback }))
        report("answer_feedback", feedback)
        if (feedback === "helpful" && contactTurnId === turnId) setContactTurnId(null)
    }

    function escalate(channel: EscalationChannel) {
        if (!latestTurn) return
        taskResult.escalate()
        setEscalation({ channel, turnId: latestTurn.id })
        report("escalation", channel)
    }

    function newConversation() {
        stopSpeech()
        reportOutcome(record)
        taskResult.reset()
        // Start a new eve session; the old one keeps its history on the server.
        agent.newSession()
        sessionEndedRef.current = false
        setLog(emptyEveChatLog())
        pendingRef.current.clear()
        setRecords([])
        setSessionId(newId())
        setStartedAt(null)
        setRating(null)
        setEscalation(null)
        setDismissedTurnId(null)
        setContactTurnId(null)
        setOfferSnoozedAt(null)
        setOffers([])
        setFeedback([])
        setFeedbackOpen(false)
        offeredRef.current = new Set()
    }

    return (
        <div className="chat-layout">
            <aside className="sidebar" data-collapsed={sidebarCollapsed} aria-label="Model settings">
                <button
                    type="button"
                    className="sidebar-toggle btn btn-ghost w-full justify-between !px-1"
                    aria-expanded={!sidebarCollapsed}
                    onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
                >
                    <span className="truncate text-left text-sm">
                        <span className="font-medium">{getReasoningModel(model)?.label}</span>
                        <span className="text-[var(--text-tertiary)]"> · model settings</span>
                    </span>
                    <span aria-hidden="true">{sidebarCollapsed ? "▾" : "▴"}</span>
                </button>
                <div className="sidebar-body">
                    <section className="sidebar-section">
                        <h2 className="sidebar-title">Reasoning</h2>
                        <div className="field">
                            <label className="control-label" htmlFor="chat-model">Model</label>
                            <ReasoningModelSelect id="chat-model" value={model} onChange={setModel} disabled={busy} />
                            {getReasoningModel(model)?.requiresCredits && (
                                <p className="field-hint">This model needs AI Gateway credits on the team. Without them it returns a plan error.</p>
                            )}
                            <p className="field-hint">Every model searches the same vercel-docs index and answers from its passages.</p>
                        </div>
                    </section>
                    <section className="sidebar-section">
                        <h2 className="sidebar-title">Voice pipeline</h2>
                        <div className="field">
                            <label className="control-label" htmlFor="chat-stt">Speech-to-text</label>
                            <TranscriptionModelSelect id="chat-stt" value={sttModel} onChange={setSttModel} disabled={transcribing} />
                        </div>
                        <div className="field">
                            <label className="control-label" htmlFor="chat-tts">Text-to-speech</label>
                            <SpeechModelSelect
                                id="chat-tts"
                                model={ttsModel}
                                voice={voice}
                                onChange={(nextModel, nextVoice) => {
                                    setTtsModel(nextModel)
                                    setTtsVoice(nextVoice)
                                }}
                            />
                        </div>
                        <label className="field mt-3 flex cursor-pointer items-center justify-between gap-3 text-sm">
                            <span>Speak replies automatically</span>
                            <input type="checkbox" className="peer sr-only" checked={speakReplies} onChange={(event) => setSpeakReplies(event.target.checked)} />
                            <span className="switch-track" aria-hidden="true" />
                        </label>
                        <p className="field-hint">Speech in → {getTranscriptionModel(sttModel)?.label} → {getReasoningModel(model)?.label} → {speech?.label} → speech out.</p>
                    </section>
                </div>
            </aside>

            <section className="chat-main" aria-label="Conversation">
                <div ref={scrollRef} className="chat-scroll">
                    <div className="chat-column">
                        {!turns.length && (
                            <div className="empty-state">
                                <h1>Ask the Vercel docs.</h1>
                                <p>
                                    Choose any model in the model settings, and switch between questions. The agent searches the shared vercel-docs index for
                                    each question and answers from those passages with numbered citations, latency, token and cost metrics.
                                </p>
                                <div className="prompt-chips">
                                    {EXAMPLE_QUESTIONS.map((example) => (
                                        <button key={example} type="button" className="prompt-chip" onClick={() => void send(example)}>
                                            {example}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}
                        {turns.map((turn) => (
                            <React.Fragment key={turn.id}>
                                <div className="user-turn">
                                    <div className="user-bubble">{turn.question}</div>
                                    {turn.switchedFrom && (
                                        <span className="voice-line">
                                            Asked again with {turn.label} after {getReasoningModel(turn.switchedFrom.model)?.label ?? turn.switchedFrom.model}
                                        </span>
                                    )}
                                    {turn.voice && (
                                        <span className="voice-line">
                                            Transcribed by {getTranscriptionModel(turn.voice.model)?.label ?? turn.voice.model} in {formatMs(turn.voice.latencyMs)}
                                        </span>
                                    )}
                                </div>
                                <article className="answer-card" aria-busy={turn.status === "pending" || turn.status === "streaming"}>
                                    <div className="answer-head">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <ProviderBadge provider={turn.provider} />
                                            <span className="text-sm font-medium">{turn.label}</span>
                                            <span className="model-id">{turn.metrics?.responseModel ?? turn.model}</span>
                                        </div>
                                        {turn.status === "pending" && <span className="tag">{turn.searching ? "Searching docs…" : "Thinking…"}</span>}
                                        {turn.status === "streaming" && <span className="tag tag-blue">Streaming</span>}
                                        {turn.status === "error" && <span className="tag tag-amber">{turn.error?.code === "stopped" ? "Stopped" : "Error"}</span>}
                                    </div>
                                    <div className="answer-body">
                                        {turn.text ? (
                                            <AnswerMarkdown text={turn.text} documents={turn.retrieval?.documents ?? []} streaming={turn.status === "streaming"} />
                                        ) : turn.status === "pending" ? (
                                            <p className="text-sm text-[var(--text-tertiary)]">Waiting for the first token…</p>
                                        ) : null}
                                        {turn.error && turn.error.code !== "stopped" && (
                                            <p className={`notice ${turn.error.code === "plan_restricted" ? "notice-warn" : "notice-error"} ${turn.text ? "mt-3" : ""}`} role="alert">
                                                {turn.error.message}
                                            </p>
                                        )}
                                    </div>
                                    {(turn.metrics || turn.retrieval) && (
                                        <div className="answer-foot">
                                            {turn.metrics && <AnswerMetricsList metrics={turn.metrics} />}
                                            {turn.status === "done" && turn.text && (
                                                <SpeakButton text={turn.text} model={ttsModel} voice={voice} surface="chat" recordedAt={turn.recordedAt} autoPlay={speakReplies && turn.id === latestId} />
                                            )}
                                            {turn.retrieval && <SourcesPanel retrieval={turn.retrieval} answerText={turn.text} />}
                                            {turn.status === "done" && turn.text && (
                                                <AnswerFeedbackButtons value={turn.feedback} onChange={(feedback) => giveFeedback(turn.id, feedback)} />
                                            )}
                                        </div>
                                    )}
                                </article>
                                {showEscalation && turn.id === latestTurn?.id && (
                                    <EscalationCard
                                        reasons={reasons}
                                        turns={handoffTurns(finished)}
                                        escalated={escalation?.turnId === turn.id ? escalation.channel : null}
                                        onEscalate={escalate}
                                        onDismiss={() => {
                                            setDismissedTurnId(turn.id)
                                            setContactTurnId(null)
                                            if (reasons.some((reason) => SNOOZABLE_REASONS.includes(reason))) setOfferSnoozedAt(finished.length)
                                        }}
                                        // An explicit "Talk to a person" opens a person-first card.
                                        switchTo={switchTarget && escalation?.turnId !== turn.id && contactTurnId !== turn.id ? { label: switchTarget.label, onSwitch: trySwitch, disabled: transcribing } : null}
                                    />
                                )}
                            </React.Fragment>
                        ))}
                    </div>
                </div>

                <form
                    className="composer"
                    onSubmit={(event) => {
                        event.preventDefault()
                        void send(input)
                    }}
                >
                    {voiceError && <p className="notice notice-error composer-inner mb-2" role="alert">{voiceError}</p>}
                    <div className="composer-inner">
                        <RecordButton onRecorded={(wav, recordedAt) => void onRecorded(wav, recordedAt)} disabled={busy || transcribing} label={transcribing ? "Transcribing…" : "Speak"} />
                        <textarea
                            className="control flex-1"
                            rows={1}
                            value={input}
                            placeholder="Ask the Vercel docs…"
                            aria-label="Question"
                            maxLength={2000}
                            onChange={(event) => setInput(event.target.value)}
                            onKeyDown={(event) => {
                                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                                    event.preventDefault()
                                    void send(input)
                                }
                            }}
                        />
                        {busy ? (
                            <button type="button" className="btn btn-soft" onClick={stop}>
                                Stop
                            </button>
                        ) : (
                            <button type="submit" className="btn btn-primary" disabled={transcribing || !input.trim()}>
                                Send
                            </button>
                        )}
                    </div>
                    <div className="composer-inner"><SpeechControls /></div>
                    {taskResult.prompt && !busy && !transcribing && <div className="composer-inner"><TaskFeedback tracker={taskResult} /></div>}
                    {turns.length > 0 && (
                        <div className="composer-inner composer-meta">
                            {finished.length > 0 ? (
                                <RatingBar
                                    // Asks again once another answer comes in after the last rating.
                                    value={rating && rating.atTurn === finished.length ? rating.value : null}
                                    hideWhenRated
                                    onRate={rate}
                                    onContact={latestTurn && !busy ? () => setContactTurnId(latestTurn.id) : undefined}
                                    onTellMore={() => setFeedbackOpen(true)}
                                />
                            ) : (
                                <span />
                            )}
                            {!busy && !transcribing && (
                                <button type="button" className="btn btn-ghost !min-h-0 !py-1 text-xs" onClick={newConversation}>
                                    New conversation
                                </button>
                            )}
                        </div>
                    )}
                </form>
            </section>
            {feedbackOpen && rating && (
                <FeedbackDialog
                    sessionId={sessionId}
                    surface="chat"
                    rating={rating.value}
                    recentQuestions={turns.map((turn) => turn.question).slice(-3)}
                    turns={handoffTurns(finished)}
                    onResult={(result, text) => {
                        report("feedback", result.action)
                        if (result.action === "escalate") recordOffer(result.reason === "asked_for_person" ? "asked_for_person" : "feedback_frustration")
                        setFeedback((current) => [...current, { at: new Date().toISOString(), rating: rating.value, text, action: result.action, tone: result.tone }])
                    }}
                    onEscalate={escalate}
                    onClose={() => setFeedbackOpen(false)}
                />
            )}
        </div>
    )
}
