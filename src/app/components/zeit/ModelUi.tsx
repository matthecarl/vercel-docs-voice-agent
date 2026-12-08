"use client"

import { startTurnMetrics } from "@/app/lib/client/turn-metrics"
import {
    PLAYBACK_RATES,
    claimSpeech,
    releaseSpeech,
    setSpeechRate,
    speechRate,
    stopSpeech,
    toggleSpeechPause,
    useSpeechPlayback,
} from "@/app/lib/client/speechPlayback"

import React, { useEffect, useRef, useState } from "react"
import ReactMarkdown from "react-markdown"
import { remarkTranscriptLinks } from "@/app/lib/transcript-links"
import {
    JUDGE_MODELS,
    PROVIDERS,
    REASONING_MODELS,
    SPEECH_MODELS,
    TRANSCRIPTION_MODELS,
    getSpeechModel,
    type ProviderId,
} from "@/app/lib/models"
import {
    MAX_RECORDING_MS,
    UtteranceRecorder,
    citedRanks,
    formatCost,
    formatMs,
    formatTokens,
    synthesizeSpeech,
    type AnswerMetrics,
    type RetrievalPayload,
    type RetrievedDocument,
    type SpeechResult,
} from "@/app/lib/client/zeit"

const PROVIDER_COLORS: Record<ProviderId, string> = {
    openai: "#10a37f",
    google: "#4285f4",
    xai: "#0a0a0a",
    elevenlabs: "#7c3aed",
    anthropic: "#d97757",
}

export function VercelMark({ size = 22 }: { size?: number }) {
    return (
        <svg width={size} height={size} viewBox="0 0 76 65" aria-hidden="true">
            <path d="M37.5274 0L75.0548 65H0L37.5274 0Z" fill="currentColor" />
        </svg>
    )
}

export function ProviderBadge({ provider }: { provider: ProviderId }) {
    return (
        <span className="provider-badge">
            <span className="provider-dot" style={{ background: PROVIDER_COLORS[provider] }} />
            {PROVIDERS[provider].label}
        </span>
    )
}

/** Persist a small UI preference in localStorage after hydration. */
export function usePersistentState<T extends string | boolean | string[]>(
    key: string,
    initial: T,
    isValid: (value: unknown) => value is T,
): [T, (value: T) => void] {
    const [value, setValue] = useState<T>(initial)
    useEffect(() => {
        try {
            const raw = localStorage.getItem(key)
            if (raw === null) return
            const parsed: unknown = JSON.parse(raw)
            if (isValid(parsed)) setValue(parsed)
        } catch {
            // Ignore unreadable preferences.
        }
    }, [key])
    const update = (next: T) => {
        setValue(next)
        try {
            localStorage.setItem(key, JSON.stringify(next))
        } catch {
            // Storage can be unavailable (private mode); keep the in-memory value.
        }
    }
    return [value, update]
}

export const isReasoningId = (value: unknown): value is string => REASONING_MODELS.some((model) => model.id === value)
export const isJudgeId = (value: unknown): value is string => JUDGE_MODELS.some((model) => model.id === value)
export const isTranscriptionId = (value: unknown): value is string => TRANSCRIPTION_MODELS.some((model) => model.id === value)
export const isSpeechId = (value: unknown): value is string => SPEECH_MODELS.some((model) => model.id === value)
export const isString = (value: unknown): value is string => typeof value === "string"
export const isBoolean = (value: unknown): value is boolean => typeof value === "boolean"

function groupByProvider<T extends { provider: ProviderId }>(items: T[]) {
    const groups = new Map<ProviderId, T[]>()
    for (const item of items) groups.set(item.provider, [...(groups.get(item.provider) ?? []), item])
    return [...groups.entries()]
}

export function ReasoningModelSelect({ id, value, onChange, disabled, judges }: { id: string; value: string; onChange: (value: string) => void; disabled?: boolean; judges?: boolean }) {
    return (
        <select id={id} className="select" value={value} onChange={(event) => onChange(event.target.value)} disabled={disabled}>
            {groupByProvider(judges ? JUDGE_MODELS : REASONING_MODELS).map(([provider, models]) => (
                <optgroup key={provider} label={PROVIDERS[provider].label}>
                    {models.map((model) => (
                        <option key={model.id} value={model.id}>
                            {model.label}
                            {model.requiresCredits ? " (Gateway credits)" : ""}
                        </option>
                    ))}
                </optgroup>
            ))}
        </select>
    )
}

export function TranscriptionModelSelect({ id, value, onChange, disabled }: { id: string; value: string; onChange: (value: string) => void; disabled?: boolean }) {
    return (
        <select id={id} className="select" value={value} onChange={(event) => onChange(event.target.value)} disabled={disabled}>
            {TRANSCRIPTION_MODELS.map((model) => (
                <option key={model.id} value={model.id}>
                    {PROVIDERS[model.provider].label} · {model.label}
                </option>
            ))}
        </select>
    )
}

export function SpeechModelSelect({
    id,
    model,
    voice,
    onChange,
    disabled,
}: {
    id: string
    model: string
    voice: string
    onChange: (model: string, voice: string) => void
    disabled?: boolean
}) {
    const selected = getSpeechModel(model)
    return (
        <div className="space-y-2">
            <select
                id={id}
                className="select"
                value={model}
                disabled={disabled}
                onChange={(event) => onChange(event.target.value, getSpeechModel(event.target.value)?.voices[0]?.id ?? "")}
            >
                {SPEECH_MODELS.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                        {PROVIDERS[candidate.provider].label} · {candidate.label}
                        {candidate.requiresCredits ? " (Gateway credits)" : ""}
                    </option>
                ))}
            </select>
            <select
                aria-label="Voice"
                className="select"
                value={voice}
                disabled={disabled || !selected?.voices.length}
                onChange={(event) => onChange(model, event.target.value)}
            >
                {selected?.voices.length ? (
                    selected.voices.map((candidate) => (
                        <option key={candidate.id} value={candidate.id}>
                            Voice: {candidate.label}
                        </option>
                    ))
                ) : (
                    <option value="">Voice: provider default</option>
                )}
            </select>
        </div>
    )
}

/** Markdown answer with [n] citations linked to the retrieved document. */
export function AnswerMarkdown({ text, documents, streaming }: { text: string; documents: RetrievedDocument[]; streaming?: boolean }) {
    const linked = text.replace(/\[(\d{1,2})\](?!\()/g, (match, rank: string) =>
        documents[Number(rank) - 1] ? `[\\[${rank}\\]](#cite-${rank})` : match,
    )
    return (
        <div className={`answer${streaming ? " caret" : ""}`}>
            <ReactMarkdown
                remarkPlugins={streaming ? undefined : [remarkTranscriptLinks]}
                components={{
                    img: () => null,
                    a: ({ href, children }) => {
                        const cite = href?.match(/^#cite-(\d+)$/)
                        if (cite) {
                            const doc = documents[Number(cite[1]) - 1]
                            return doc?.url ? (
                                <a className="cite" href={doc.url} target="_blank" rel="noopener noreferrer" title={doc.title}>
                                    {cite[1]}
                                </a>
                            ) : (
                                <span className="cite" title={doc?.title}>{cite[1]}</span>
                            )
                        }
                        return (
                            <a href={href} target="_blank" rel="noopener noreferrer">
                                {children}
                            </a>
                        )
                    },
                }}
            >
                {linked}
            </ReactMarkdown>
        </div>
    )
}

export function SourcesPanel({
    retrieval,
    answerText,
    label,
}: {
    retrieval: RetrievalPayload
    answerText?: string
    label?: string
}) {
    const cited = answerText ? citedRanks(answerText) : new Set<number>()
    return (
        <details className="sources">
            <summary>
                {label ?? "Sources"} · {retrieval.documents.length} documents
                {answerText ? ` · ${cited.size} cited` : ""}
            </summary>
            <div className="pb-2">
                {retrieval.documents.map((doc) => (
                    <div key={doc.id} className="source">
                        <div className="source-title">
                            <span className="source-rank">[{doc.rank}]</span>
                            {doc.url ? (
                                <a href={doc.url} target="_blank" rel="noopener noreferrer">
                                    {doc.title}
                                </a>
                            ) : (
                                <span>{doc.title}</span>
                            )}
                            {cited.has(doc.rank) && <span className="tag tag-blue">cited</span>}
                        </div>
                        {doc.url && <div className="source-url">{doc.url}</div>}
                        {doc.passages.map((passage, index) => (
                            <p key={index} className="passage">
                                {passage}
                            </p>
                        ))}
                    </div>
                ))}
                {!retrieval.documents.length && <p className="notice">No matching documentation was found.</p>}
            </div>
        </details>
    )
}

export function Metric({ label, value }: { label: string; value: string }) {
    return (
        <div className="metric">
            <dt>{label}</dt>
            <dd>{value}</dd>
        </div>
    )
}

export function AnswerMetricsList({ metrics }: { metrics: AnswerMetrics }) {
    return (
        <dl className="metrics" aria-label="Response metrics">
            <Metric label="TTFT" value={formatMs(metrics.timeToFirstTokenMs)} />
            <Metric label="Total" value={formatMs(metrics.totalMs)} />
            <Metric label="Tokens" value={`${formatTokens(metrics.inputTokens)} in / ${formatTokens(metrics.outputTokens)} out`} />
            {!!metrics.reasoningTokens && <Metric label="Reasoning" value={formatTokens(metrics.reasoningTokens)} />}
            <Metric label="Cost" value={formatCost(metrics.costUsd)} />
            <Metric label="Retrieval" value={formatMs(metrics.retrievalMs)} />
            {metrics.resolvedProvider && <Metric label="Served by" value={metrics.resolvedProvider} />}
        </dl>
    )
}

/** Synthesize speech for an answer with the selected speech model and play it. */
export function SpeakButton({
    text,
    model,
    voice,
    autoPlay,
    surface,
    recordedAt,
}: {
    text: string
    model: string
    voice: string
    autoPlay?: boolean
    surface: "chat" | "compare"
    recordedAt?: number
}) {
    const [loading, setLoading] = useState(false)
    const [result, setResult] = useState<(SpeechResult & { key: string }) | null>(null)
    const [error, setError] = useState<string | null>(null)
    const audioRef = useRef<HTMLAudioElement | null>(null)
    const autoPlayedRef = useRef(false)
    const playback = useRef<{ timer: ReturnType<typeof setTimeout>; metric: ReturnType<typeof startTurnMetrics> } | null>(null)
    const [owner] = useState(() => Symbol("speech"))
    // Set when new audio arrives; run once React has mounted its <audio> element.
    const pendingPlay = useRef<(() => void) | null>(null)
    const speaking = useSpeechPlayback().owner === owner

    function finishPlayback(outcome: Parameters<ReturnType<typeof startTurnMetrics>["finish"]>[0]) {
        if (!playback.current) return
        clearTimeout(playback.current.timer)
        playback.current.metric.finish(outcome)
        playback.current = null
    }

    /** Stop this answer now, including audio still being generated, and rewind for the next play. */
    function stop() {
        const audio = audioRef.current
        if (audio) {
            audio.pause()
            audio.currentTime = 0
        }
        finishPlayback("cancelled")
        releaseSpeech(owner)
    }

    useEffect(() => () => {
        finishPlayback("cancelled")
        releaseSpeech(owner)
        // React's development remount runs this cleanup; let the remounted button autoplay again.
        autoPlayedRef.current = false
    }, [])
    // Audio is cached per model, voice and text; changing any of them generates new audio.
    const key = `${model}|${voice}|${text}`
    const current = result?.key === key ? result : null

    async function play(automatic = false) {
        finishPlayback("cancelled")
        // Only one answer speaks at a time: this stops any other answer that is playing.
        claimSpeech(owner, { stop, audio: () => audioRef.current })
        const mode = automatic ? (recordedAt === undefined ? "auto_tts" : "recorded_auto_tts") : "manual_tts"
        const metric = startTurnMetrics(model, surface, mode, automatic ? recordedAt : undefined)
        const request = { metric, timer: setTimeout(() => finishPlayback("timeout"), 120_000) }
        playback.current = request
        const fail = () => {
            if (playback.current !== request) return
            finishPlayback("playback_error")
            releaseSpeech(owner)
        }
        const playAudio = () => {
            if (playback.current !== request) return
            const audio = audioRef.current
            if (!audio) return fail()
            audio.currentTime = 0
            audio.playbackRate = speechRate()
            void audio.play().catch(fail)
        }
        if (current) {
            if (!audioRef.current?.paused) metric.firstResponse()
            playAudio()
            return
        }
        setLoading(true)
        setError(null)
        try {
            const speech = await synthesizeSpeech(text, model, voice || undefined)
            // A newer play() owns playback: drop this audio so it cannot replace what is playing.
            if (playback.current && playback.current !== request) {
                URL.revokeObjectURL(speech.url)
                return
            }
            if (playback.current === request) pendingPlay.current = playAudio
            setResult({ ...speech, key })
        } catch (failure) {
            if (playback.current !== request) return
            finishPlayback("error")
            releaseSpeech(owner)
            setError(failure instanceof Error ? failure.message : "Speech generation failed.")
        } finally {
            // Leave the spinner to a newer request that is still generating.
            if (!playback.current || playback.current === request) setLoading(false)
        }
    }

    useEffect(() => {
        if (autoPlay && !autoPlayedRef.current && text.trim()) {
            autoPlayedRef.current = true
            void play(true)
        }
    }, [autoPlay, text])

    useEffect(() => {
        const start = pendingPlay.current
        pendingPlay.current = null
        start?.()
    }, [result])

    useEffect(() => () => {
        if (result) URL.revokeObjectURL(result.url)
    }, [result])

    const speech = getSpeechModel(model)
    return (
        <div className="voice-line">
            <button
                type="button"
                className="btn btn-soft !min-h-[30px] !px-2.5 !py-1 text-xs"
                onClick={() => (speaking ? stop() : void play())}
                disabled={(loading && !speaking) || !text.trim()}
            >
                {speaking ? (loading ? "Generating audio… · Stop" : "Stop") : loading ? "Generating audio…" : current ? "Play again" : "Listen"}
            </button>
            <span>
                {speech ? `${PROVIDERS[speech.provider].label} · ${speech.label}` : model}
                {voice ? ` · ${speech?.voices.find((candidate) => candidate.id === voice)?.label ?? voice}` : ""}
            </span>
            {current && <span className="tag">TTS {formatMs(current.latencyMs)}</span>}
            {error && <span className="text-[var(--red)]">{error}</span>}
            {current && <audio
                ref={audioRef}
                src={current.url}
                className="hidden"
                onPlaying={() => playback.current?.metric.firstResponse()}
                onEnded={() => {
                    finishPlayback("success")
                    releaseSpeech(owner)
                }}
                onError={() => {
                    finishPlayback("playback_error")
                    releaseSpeech(owner)
                }}
            />}
        </div>
    )
}

/** Pause, stop, and speed for whichever answer is speaking. Renders nothing while silent. */
export function SpeechControls() {
    const { owner, paused, rate } = useSpeechPlayback()
    if (!owner) return null
    return (
        <div className="speech-controls" role="group" aria-label="Spoken reply">
            <span className="speech-controls-label" role="status">{paused ? "Reply paused" : "Speaking reply"}</span>
            <button type="button" className="btn btn-soft !min-h-[30px] !px-2.5 !py-1 text-xs" onClick={toggleSpeechPause}>
                {paused ? "Resume" : "Pause"}
            </button>
            <button type="button" className="btn btn-soft !min-h-[30px] !px-2.5 !py-1 text-xs" onClick={stopSpeech}>
                Stop
            </button>
            <label className="speech-controls-rate">
                <span>Speed</span>
                <select className="select !min-h-[30px] !py-0 text-xs" value={rate} onChange={(event) => setSpeechRate(Number(event.target.value))}>
                    {PLAYBACK_RATES.map((value) => (
                        <option key={value} value={value}>{value}×</option>
                    ))}
                </select>
            </label>
        </div>
    )
}

/** Click to start recording, click again to stop. Returns a 16 kHz WAV blob. */
export function RecordButton({ onRecorded, disabled, label = "Speak" }: { onRecorded: (wav: Blob, recordedAt: number) => void; disabled?: boolean; label?: string }) {
    const recorderRef = useRef<UtteranceRecorder | null>(null)
    const [state, setState] = useState<"idle" | "recording" | "processing">("idle")
    const [elapsed, setElapsed] = useState(0)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        if (state !== "recording") return
        const timer = setInterval(() => setElapsed(Date.now() - (recorderRef.current?.startedAt ?? Date.now())), 250)
        return () => clearInterval(timer)
    }, [state])

    useEffect(() => () => recorderRef.current?.cancel(), [])

    async function stop() {
        const recorder = recorderRef.current
        if (!recorder) return
        const recordedAt = performance.now()
        setState("processing")
        try {
            onRecorded(await recorder.stop(), recordedAt)
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : "Recording failed.")
        } finally {
            recorderRef.current = null
            setState("idle")
        }
    }

    async function toggle() {
        setError(null)
        if (state === "recording") return stop()
        if (state !== "idle") return
        // A new spoken question replaces the reply being spoken, and the microphone must not hear it.
        stopSpeech()
        try {
            const recorder = new UtteranceRecorder()
            recorderRef.current = recorder
            await recorder.start(() => void stop())
            setElapsed(0)
            setState("recording")
        } catch {
            recorderRef.current = null
            setError("Allow microphone access to ask by voice.")
        }
    }

    return (
        <div className="flex flex-col items-start gap-1">
            <button
                type="button"
                className="btn btn-soft record-btn"
                data-recording={state === "recording"}
                onClick={() => void toggle()}
                disabled={disabled || state === "processing"}
                aria-label={state === "recording" ? "Stop recording" : "Record a spoken question"}
            >
                <MicIcon />
                {state === "recording"
                    ? `Stop · ${Math.floor(elapsed / 1000)}s / ${MAX_RECORDING_MS / 1000}s`
                    : state === "processing"
                      ? "Processing…"
                      : label}
            </button>
            {error && <span className="text-xs text-[var(--red)]">{error}</span>}
        </div>
    )
}

function MicIcon() {
    return (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <rect x="9" y="2" width="6" height="12" rx="3" />
            <path d="M5 10a7 7 0 0 0 14 0M12 17v5" />
        </svg>
    )
}
