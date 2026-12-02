"use client"

import React, { useEffect, useRef, useState } from "react"
import {
    DEFAULT_REASONING_MODEL,
    DEFAULT_SPEECH_MODEL,
    DEFAULT_TRANSCRIPTION_MODEL,
    getReasoningModel,
    getSpeechModel,
    getTranscriptionModel,
    type ProviderId,
} from "@/app/lib/models"
import {
    formatMs,
    streamChat,
    transcribeRecording,
    type AnswerMetrics,
    type ChatTurnPayload,
    type RetrievalPayload,
} from "@/app/lib/client/zeit"
import {
    AnswerMarkdown,
    AnswerMetricsList,
    ProviderBadge,
    ReasoningModelSelect,
    RecordButton,
    SourcesPanel,
    SpeakButton,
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

export interface VoiceInput {
    model: string
    latencyMs: number
}

interface ChatTurn {
    id: string
    question: string
    voice?: VoiceInput
    model: string
    provider: ProviderId
    label: string
    retrieval: RetrievalPayload | null
    text: string
    status: "pending" | "streaming" | "done" | "error"
    metrics?: AnswerMetrics
    error?: { code?: string; message: string }
}

const newId = () => Math.random().toString(36).slice(2, 10)

export function ChatView() {
    const [model, setModel] = usePersistentState("zeit.chat.model", DEFAULT_REASONING_MODEL, isReasoningId)
    const [sttModel, setSttModel] = usePersistentState("zeit.stt.model", DEFAULT_TRANSCRIPTION_MODEL, isTranscriptionId)
    const [ttsModel, setTtsModel] = usePersistentState("zeit.tts.model", DEFAULT_SPEECH_MODEL, isSpeechId)
    const [ttsVoice, setTtsVoice] = usePersistentState("zeit.tts.voice", getSpeechModel(DEFAULT_SPEECH_MODEL)?.voices[0]?.id ?? "", isString)
    const [speakReplies, setSpeakReplies] = usePersistentState("zeit.chat.speak", false, isBoolean)
    const [sidebarCollapsed, setSidebarCollapsed] = useState(true)

    const [turns, setTurns] = useState<ChatTurn[]>([])
    const [input, setInput] = useState("")
    const [busy, setBusy] = useState(false)
    const [transcribing, setTranscribing] = useState(false)
    const [voiceError, setVoiceError] = useState<string | null>(null)
    const abortRef = useRef<AbortController | null>(null)
    const scrollRef = useRef<HTMLDivElement>(null)

    // A stored voice that the selected speech model no longer offers falls back to its first voice.
    const speech = getSpeechModel(ttsModel)
    const voice = speech?.voices.some((candidate) => candidate.id === ttsVoice) ? ttsVoice : (speech?.voices[0]?.id ?? "")

    useEffect(() => {
        const scroller = scrollRef.current
        if (scroller) scroller.scrollTop = scroller.scrollHeight
    }, [turns])

    useEffect(() => () => abortRef.current?.abort(), [])

    function updateTurn(id: string, patch: (turn: ChatTurn) => Partial<ChatTurn>) {
        setTurns((current) => current.map((turn) => (turn.id === id ? { ...turn, ...patch(turn) } : turn)))
    }

    async function send(question: string, voiceInput?: VoiceInput) {
        const text = question.trim()
        const selected = getReasoningModel(model)
        if (!text || busy || !selected) return
        const history: ChatTurnPayload[] = turns
            .filter((turn) => turn.status === "done" && turn.text)
            .flatMap((turn) => [
                { role: "user" as const, content: turn.question },
                { role: "assistant" as const, content: turn.text },
            ])
        const id = newId()
        setTurns((current) => [
            ...current,
            { id, question: text, voice: voiceInput, model: selected.id, provider: selected.provider, label: selected.label, retrieval: null, text: "", status: "pending" },
        ])
        setInput("")
        setBusy(true)
        const controller = new AbortController()
        abortRef.current = controller
        try {
            await streamChat(
                [selected.id],
                [...history, { role: "user", content: text }],
                (event) => {
                    if (event.type === "retrieval") updateTurn(id, () => ({ retrieval: event }))
                    else if (event.type === "delta") updateTurn(id, (turn) => ({ status: "streaming", text: turn.text + event.text }))
                    else if (event.type === "done") updateTurn(id, () => ({ status: "done", metrics: event.metrics }))
                    else if (event.type === "error") updateTurn(id, () => ({ status: "error", error: { code: event.code, message: event.message } }))
                },
                controller.signal,
            )
            updateTurn(id, (turn) => (turn.status === "pending" || turn.status === "streaming" ? { status: "error", error: { message: "The answer ended unexpectedly." } } : {}))
        } catch (failure) {
            const aborted = controller.signal.aborted
            updateTurn(id, (turn) => ({
                status: aborted && turn.text ? "done" : "error",
                error: aborted ? (turn.text ? undefined : { code: "stopped", message: "Stopped." }) : { message: failure instanceof Error ? failure.message : "The request failed." },
            }))
        } finally {
            if (abortRef.current === controller) abortRef.current = null
            setBusy(false)
        }
    }

    async function onRecorded(wav: Blob) {
        setVoiceError(null)
        setTranscribing(true)
        try {
            const result = await transcribeRecording(wav, sttModel)
            if (!result.text.trim()) throw new Error("No speech was recognized. Try again.")
            await send(result.text, { model: result.model, latencyMs: result.latencyMs })
        } catch (failure) {
            setVoiceError(failure instanceof Error ? failure.message : "Transcription failed.")
        } finally {
            setTranscribing(false)
        }
    }

    const latestId = turns[turns.length - 1]?.id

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
                            <p className="field-hint">Every model answers from the same retrieved Vercel docs passages.</p>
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
                                    Choose any model in the model settings. Each question searches the shared vercel-docs index once, and the model answers
                                    from those passages with numbered citations, latency, token and cost metrics.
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
                                        {turn.status === "pending" && <span className="tag">{turn.retrieval ? "Thinking…" : "Searching docs…"}</span>}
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
                                                <SpeakButton text={turn.text} model={ttsModel} voice={voice} autoPlay={speakReplies && turn.id === latestId} />
                                            )}
                                            {turn.retrieval && <SourcesPanel retrieval={turn.retrieval} answerText={turn.text} />}
                                        </div>
                                    )}
                                </article>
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
                        <RecordButton onRecorded={(wav) => void onRecorded(wav)} disabled={busy || transcribing} label={transcribing ? "Transcribing…" : "Speak"} />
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
                            <button type="button" className="btn btn-soft" onClick={() => abortRef.current?.abort()}>
                                Stop
                            </button>
                        ) : (
                            <button type="submit" className="btn btn-primary" disabled={!input.trim()}>
                                Send
                            </button>
                        )}
                    </div>
                    {turns.length > 0 && !busy && (
                        <div className="composer-inner mt-1 justify-end">
                            <button type="button" className="btn btn-ghost !min-h-0 !py-1 text-xs" onClick={() => setTurns([])}>
                                New conversation
                            </button>
                        </div>
                    )}
                </form>
            </section>
        </div>
    )
}
