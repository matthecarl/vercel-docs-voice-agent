"use client"

import { recordRealtimeTrace } from "@/app/lib/client-telemetry"
import { startTurnMetrics } from "@/app/lib/client/turn-metrics"
import React, { useEffect, useRef, useState } from "react"
import {
    DEFAULT_SPEECH_MODEL,
    DEFAULT_TRANSCRIPTION_MODEL,
    MAX_COMPARE_MODELS,
    PROVIDERS,
    REALTIME_MODELS,
    REASONING_MODELS,
    TRANSCRIPTION_MODELS,
    getJudgeModel,
    getReasoningModel,
    getSpeechModel,
    getTranscriptionModel,
} from "@/app/lib/models"
import {
    citedRanks,
    formatCost,
    formatMs,
    formatTokens,
    sendOutcomeEvent,
    streamChat,
    transcribeRecording,
    type AnswerMetrics,
    type RetrievalPayload,
    type TranscriptionResult,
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
    isJudgeId,
    isSpeechId,
    isString,
    isTranscriptionId,
    usePersistentState,
} from "./ModelUi"
import { DEFAULT_JUDGE_MODEL, VERDICT_LABELS, type AnswerGrade, type AnswerKind, type Verdict } from "@/app/lib/evaluation"
import { newRecordId, sessionHistory } from "@/app/lib/client/history"
import { recordAnswer, type FinishedAnswer } from "@/app/lib/client/answers"
import { looksUnanswered, sessionOutcome, type SessionRating } from "@/app/lib/outcomes"
import { RatingBar } from "./SessionFeedback"
import { QualityBars, QualityScatter, type QualityBar, type ScatterPoint } from "./EvalCharts"
import { EXAMPLE_QUESTIONS } from "./ChatView"
import { buildVoicePrompt, initialVoiceState, runVoiceModel, toVoicePcm, type VoiceRunState } from "@/app/lib/client/voiceCompare"
import { getVoiceRoute } from "@/app/lib/voice-routes"

const DEFAULT_COMPARE = ["openai/gpt-4.1-mini", "openai/gpt-5-mini", "google/gemini-2.5-flash"]
// Speech-to-speech models reached through AI Gateway. The direct OpenAI
// WebRTC route stays in the Realtime voice tab.
const VOICE_MODELS = REALTIME_MODELS.filter((model) => model.transport === "gateway")
const DEFAULT_VOICE = ["openai", "gemini"]

const isCompareSelection = (value: unknown): value is string[] =>
    Array.isArray(value) && value.length <= MAX_COMPARE_MODELS && value.every((id) => REASONING_MODELS.some((model) => model.id === id))
const isVoiceSelection = (value: unknown): value is string[] =>
    Array.isArray(value) && value.length <= MAX_COMPARE_MODELS && value.every((id) => VOICE_MODELS.some((model) => model.id === id))

interface ModelResult {
    model: string
    text: string
    status: "pending" | "streaming" | "done" | "error"
    metrics?: AnswerMetrics
    error?: { code?: string; message: string }
}

interface GradeState {
    status: "pending" | "done" | "error"
    grade?: AnswerGrade
    error?: string
}

/** Grades are keyed by kind and model so text and voice answers never collide. */
const gradeKey = (kind: AnswerKind, model: string) => `${kind}:${model}`

interface Run {
    id: string
    question: string
    /** True when voice models received the recorded audio rather than text. */
    spoken: boolean
    models: string[]
    voiceModels: string[]
    retrieval: RetrievalPayload | null
    retrievalError: string | null
    results: Record<string, ModelResult>
    voice: Record<string, VoiceRunState>
    /** Great / Fine / Bad given to each answer in this run, keyed by gradeKey(kind, model). */
    ratings: Record<string, SessionRating>
    grades: Record<string, GradeState>
    /** Judge used for this run's grades, or null when grading was off. */
    judge: string | null
}

/** What one finished answer needs in order to be graded and kept in Results. */

const VERDICT_TAG: Record<Verdict, string> = { correct: "tag-green", partially_correct: "tag-amber", incorrect: "tag-red", declined: "" }

function GradePanel({ state }: { state: GradeState | undefined }) {
    if (!state) return null
    if (state.status === "pending") return <div className="grade">Checking against the live Vercel docs…</div>
    if (state.status === "error" || !state.grade) return <div className="grade text-[var(--red)]">Grading failed: {state.error ?? "no result"}</div>
    const grade = state.grade
    const live = grade.sources.filter((source) => source.checked === "live")
    const newest = live.map((source) => source.lastUpdated).filter(Boolean).sort().at(-1)
    return (
        <div className="grade" aria-label="Grade against the Vercel docs">
            <div className="grade-head">
                <span className={`tag ${VERDICT_TAG[grade.verdict]}`}>{VERDICT_LABELS[grade.verdict]}</span>
                <span className="grade-score">{grade.score}/100</span>
                <span>
                    correct {grade.correctness}/5 · grounded {grade.groundedness}/5 · complete {grade.completeness}/5 · citations {grade.citations}/5
                </span>
            </div>
            <p className="text-[var(--foreground)]">{grade.summary}</p>
            {!grade.docsCoverQuestion && (
                <p className="notice notice-warn">The retrieved pages don&apos;t contain the answer: this is a retrieval gap, not only a model problem.</p>
            )}
            {grade.unsupportedClaims.length > 0 && (
                <details>
                    <summary className="cursor-pointer">Not supported by the docs ({grade.unsupportedClaims.length})</summary>
                    <ul>{grade.unsupportedClaims.map((claim, index) => <li key={index}>{claim}</li>)}</ul>
                </details>
            )}
            {grade.missing.length > 0 && (
                <details>
                    <summary className="cursor-pointer">Missed from the docs ({grade.missing.length})</summary>
                    <ul>{grade.missing.map((point, index) => <li key={index}>{point}</li>)}</ul>
                </details>
            )}
            <span className="text-[var(--text-tertiary)]">
                Checked against {live.length} of {grade.sources.length} live vercel.com/docs pages{newest ? ` (newest updated ${newest})` : ""} · judge {grade.judge.label} · {formatMs(grade.judge.latencyMs)} · {formatCost(grade.judge.costUsd)}
            </span>
        </div>
    )
}

function QualityCells({ state }: { state: GradeState | undefined }) {
    if (!state) return <><td className="num">—</td><td>—</td></>
    if (state.status === "pending") return <><td className="num">…</td><td className="text-[var(--text-tertiary)]">Grading…</td></>
    if (!state.grade) return <><td className="num">—</td><td className="text-[var(--red)]">Failed</td></>
    return (
        <>
            <td className="num">{state.grade.score}</td>
            <td><span className={`tag ${VERDICT_TAG[state.grade.verdict]}`}>{VERDICT_LABELS[state.grade.verdict]}</span></td>
        </>
    )
}

function CompareVoicePlayback({ profile, label, url }: { profile: string; label: string; url: string }) {
    const attempt = useRef<ReturnType<typeof startTurnMetrics> | null>(null)
    const finish = (outcome: Parameters<ReturnType<typeof startTurnMetrics>["finish"]>[0]) => {
        attempt.current?.finish(outcome)
        attempt.current = null
    }
    useEffect(() => () => finish("cancelled"), [url])

    return <audio
        className="mt-3 w-full"
        controls
        src={url}
        aria-label={label}
        onPlay={() => { attempt.current ??= startTurnMetrics(profile, "compare", "compare_voice_playback") }}
        onPlaying={() => attempt.current?.firstResponse()}
        onEnded={() => finish("success")}
        onError={() => finish("playback_error")}
        onPause={(event) => { if (!event.currentTarget.ended) finish("cancelled") }}
    />
}

type TranscriptionRow = { model: string; status: "pending" | "done" | "error"; result?: TranscriptionResult; error?: string }

export function CompareView() {
    const [selected, setSelected] = usePersistentState<string[]>("zeit.compare.models", DEFAULT_COMPARE, isCompareSelection)
    const [selectedVoice, setSelectedVoice] = usePersistentState<string[]>("zeit.compare.voice", DEFAULT_VOICE, isVoiceSelection)
    const [sttModel, setSttModel] = usePersistentState("zeit.stt.model", DEFAULT_TRANSCRIPTION_MODEL, isTranscriptionId)
    const [ttsModel, setTtsModel] = usePersistentState("zeit.tts.model", DEFAULT_SPEECH_MODEL, isSpeechId)
    const [ttsVoice, setTtsVoice] = usePersistentState("zeit.tts.voice", getSpeechModel(DEFAULT_SPEECH_MODEL)?.voices[0]?.id ?? "", isString)
    const [question, setQuestion] = useState("")
    const [run, setRun] = useState<Run | null>(null)
    const [busy, setBusy] = useState(false)
    const [transcriptions, setTranscriptions] = useState<TranscriptionRow[] | null>(null)
    const [transcribing, setTranscribing] = useState(false)
    const [gradeAnswers, setGradeAnswers] = usePersistentState("zeit.compare.grade", false, isBoolean)
    const [judge, setJudge] = usePersistentState("zeit.compare.judge", DEFAULT_JUDGE_MODEL, isJudgeId)
    const abortRef = useRef<AbortController | null>(null)
    // Grading outlives the answer stream (Stop ends answers, not grades); a new run cancels it.
    const gradeAbortRef = useRef<AbortController | null>(null)
    // One run at a time. A ref, because a recorded question starts its run after the
    // transcription await, from a closure that still holds the earlier `busy`.
    const runLockRef = useRef(false)

    const speech = getSpeechModel(ttsModel)
    const voice = speech?.voices.some((candidate) => candidate.id === ttsVoice) ? ttsVoice : (speech?.voices[0]?.id ?? "")

    useEffect(
        () => () => {
            abortRef.current?.abort()
            gradeAbortRef.current?.abort()
        },
        [],
    )

    const totalSelected = selected.length + selectedVoice.length
    // Controls stay locked from the end of a recording until its comparison finishes.
    const locked = busy || transcribing

    function toggleModel(id: string, checked: boolean) {
        if (checked && selected.length < MAX_COMPARE_MODELS) setSelected([...selected, id])
        if (!checked && totalSelected > 1) setSelected(selected.filter((candidate) => candidate !== id))
    }

    function toggleVoice(id: string, checked: boolean) {
        if (checked && selectedVoice.length < MAX_COMPARE_MODELS) setSelectedVoice([...selectedVoice, id])
        if (!checked && totalSelected > 1) setSelectedVoice(selectedVoice.filter((candidate) => candidate !== id))
    }

    /**
     * Rate one model's answer, text or voice. Each (run, model) pair is its own
     * one-question session in Results and in the `zeit.outcome` log, under the
     * "compare" surface so it never mixes with live Chat or Realtime sessions.
     */
    function rateAnswer(kind: AnswerKind, profile: string, value: SessionRating) {
        if (!run) return
        const label = kind === "voice" ? VOICE_MODELS.find((model) => model.id === profile)?.label : getReasoningModel(profile)?.label
        const answer = kind === "voice" ? run.voice[profile]?.transcript : run.results[profile]?.text
        // The outcomes API accepts letters, digits, "_" and "-" only; text model ids carry "/" and ".".
        const sessionId = `${run.id}-${kind === "text" ? "t-" : ""}${profile}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 64)
        const unanswered = looksUnanswered(answer ?? "", run.retrieval?.documents.length ?? 0)
        const now = new Date().toISOString()
        const key = gradeKey(kind, profile)
        setRun((current) => (current && current.id === run.id ? { ...current, ratings: { ...current.ratings, [key]: value } } : current))
        sessionHistory.upsert({
            id: sessionId,
            surface: "compare",
            startedAt: sessionHistory.read().find((record) => record.id === sessionId)?.startedAt ?? now,
            updatedAt: now,
            model: profile,
            modelLabel: label ?? profile,
            questions: 1,
            helpful: 0,
            notHelpful: 0,
            unanswered: unanswered ? 1 : 0,
            rating: value,
            escalation: null,
            outcome: sessionOutcome({ turns: [{ unanswered }], rating: value, escalated: false }),
        })
        sendOutcomeEvent({ sessionId, surface: "compare", event: "rating", value, model: profile, questions: 1 })
    }

    /** Update a run only while it is still the one on screen, so a finished or replaced run cannot write into the next. */
    function updateRun(runId: string, update: (current: Run) => Run) {
        setRun((current) => (current && current.id === runId ? update(current) : current))
    }

    function patchVoice(runId: string, profile: string, state: VoiceRunState) {
        updateRun(runId, (current) => ({ ...current, voice: { ...current.voice, [profile]: state } }))
    }

    /** Run every selected voice model on the shared context, concurrently. */
    async function runVoiceModels(
        runId: string,
        voiceModels: string[],
        retrieval: RetrievalPayload,
        prompt: string,
        pcm: Int16Array | null,
        signal: AbortSignal,
        turnStartedAt: number,
        onFinished: (answer: FinishedAnswer) => void,
    ) {
        await Promise.all(
            voiceModels.map((profile) => {
                const route = getVoiceRoute(profile)
                const option = VOICE_MODELS.find((model) => model.id === profile)
                if (!route || !option) return Promise.resolve()
                let finished = false
                return runVoiceModel({
                    profile,
                    model: route.model,
                    label: option.label,
                    voice: route.voice,
                    instructions: buildVoicePrompt(retrieval, `${option.label} by ${route.provider}`),
                    question: pcm ? { audio: pcm } : { text: prompt },
                    signal,
                    turnStartedAt,
                    onMetric: (event) => recordRealtimeTrace("app_metrics", event),
                    onUpdate: (state) => {
                        patchVoice(runId, profile, state)
                        if (state.status !== "done" || finished) return
                        finished = true
                        onFinished({
                            kind: "voice",
                            model: profile,
                            label: option.label,
                            answer: state.transcript,
                            firstResponseMs: state.metrics.firstAudioMs,
                            totalMs: state.metrics.totalMs,
                            costUsd: null,
                            outputTokens: state.metrics.outputTokens,
                        })
                    },
                })
            }),
        )
    }

    function patchGrade(runId: string, key: string, state: GradeState) {
        updateRun(runId, (current) => ({ ...current, grades: { ...current.grades, [key]: state } }))
    }

    /**
     * Keep a finished answer in this browser's Results history, grading it first
     * against the live Vercel docs when grading is on.
     */
    function settleAnswer(
        context: { runId: string; question: string; retrieval: RetrievalPayload; judge: string | null; signal: AbortSignal },
        finished: FinishedAnswer,
    ) {
        const key = gradeKey(finished.kind, finished.model)
        recordAnswer(
            {
                surface: "compare",
                question: context.question,
                documents: context.retrieval.documents,
                judge: context.judge,
                signal: context.signal,
                onGrade: (state) => patchGrade(context.runId, key, state),
            },
            finished,
        )
    }

    function patchResult(runId: string, model: string, patch: (result: ModelResult) => Partial<ModelResult>) {
        updateRun(runId, (current) =>
            current.results[model] ? { ...current, results: { ...current.results, [model]: { ...current.results[model], ...patch(current.results[model]) } } } : current,
        )
    }

    async function compare(text: string, recording?: Blob, recordedAt?: number) {
        const prompt = text.trim()
        if (!prompt || runLockRef.current) return
        const models = REASONING_MODELS.map((model) => model.id).filter((id) => selected.includes(id))
        const voiceModels = VOICE_MODELS.map((model) => model.id).filter((id) => selectedVoice.includes(id))
        if (!models.length && !voiceModels.length) return
        const turnStartedAt = recordedAt ?? performance.now()
        runLockRef.current = true
        for (const state of Object.values(run?.voice ?? {})) if (state.audioUrl) URL.revokeObjectURL(state.audioUrl)
        const runId = newRecordId()
        const runJudge = gradeAnswers ? judge : null
        gradeAbortRef.current?.abort()
        const gradeController = new AbortController()
        gradeAbortRef.current = gradeController
        const settle = (retrieval: RetrievalPayload) => (finished: FinishedAnswer) =>
            settleAnswer({ runId, question: prompt, retrieval, judge: runJudge, signal: gradeController.signal }, finished)
        setRun({
            id: runId,
            grades: {},
            judge: runJudge,
            question: prompt,
            spoken: !!recording && voiceModels.length > 0,
            models,
            voiceModels,
            retrieval: null,
            retrievalError: null,
            results: Object.fromEntries(models.map((model) => [model, { model, text: "", status: "pending" }])),
            voice: Object.fromEntries(voiceModels.map((profile) => [profile, initialVoiceState()])),
            ratings: {},
        })
        setBusy(true)
        const controller = new AbortController()
        abortRef.current = controller
        // Voice models hear the same recording when there is one.
        const pcm = recording && voiceModels.length ? await toVoicePcm(recording).catch(() => null) : null
        let voiceRun: Promise<void> = Promise.resolve()
        const failVoice = (message: string) => {
            for (const profile of voiceModels) {
                recordRealtimeTrace("app_metrics", {
                    kind: "turn", surface: "compare", mode: "compare_voice", model: profile,
                    outcome: controller.signal.aborted ? "cancelled" : "retrieval_error",
                })
            }
            updateRun(runId, (current) => ({
                ...current,
                voice: Object.fromEntries(Object.entries(current.voice).map(([profile, state]) => [profile, state.status === "done" ? state : { ...state, status: "error" as const, error: message }])),
            }))
        }

        if (!models.length) {
            // Voice only: retrieve once here, then hand the same passages to every voice model.
            try {
                const response = await fetch(`/api/docs/search?q=${encodeURIComponent(prompt)}`, { cache: "no-store", signal: controller.signal })
                const data = await response.json().catch(() => null)
                if (!response.ok || !Array.isArray(data?.documents)) throw new Error(typeof data?.error === "string" ? data.error : "Search is temporarily unavailable. Please try again.")
                const retrieval = data as RetrievalPayload
                updateRun(runId, (current) => ({ ...current, retrieval }))
                await runVoiceModels(runId, voiceModels, retrieval, prompt, pcm, controller.signal, turnStartedAt, settle(retrieval))
            } catch (failure) {
                const message = controller.signal.aborted ? "Stopped." : failure instanceof Error ? failure.message : "Search failed."
                updateRun(runId, (current) => ({ ...current, retrievalError: current.retrieval ? null : message }))
                failVoice(message)
            } finally {
                if (abortRef.current === controller) abortRef.current = null
                runLockRef.current = false
                setBusy(false)
            }
            return
        }

        // Answer text as streamed, so a finished answer can be graded without reading React state.
        const texts: Record<string, string> = {}
        let sharedRetrieval: RetrievalPayload | null = null
        let voiceRetrievalFailed = false
        try {
            await streamChat(
                models,
                [{ role: "user", content: prompt }],
                (event) => {
                    if (event.type === "retrieval") {
                        sharedRetrieval = event
                        updateRun(runId, (current) => ({ ...current, retrieval: event }))
                        if (voiceModels.length) voiceRun = runVoiceModels(runId, voiceModels, event, prompt, pcm, controller.signal, turnStartedAt, settle(event))
                    }
                    else if (event.type === "delta") {
                        texts[event.model] = (texts[event.model] ?? "") + event.text
                        patchResult(runId, event.model, (result) => ({ status: "streaming", text: result.text + event.text }))
                    }
                    else if (event.type === "done") {
                        patchResult(runId, event.model, () => ({ status: "done", metrics: event.metrics }))
                        if (sharedRetrieval) {
                            settle(sharedRetrieval)({
                                kind: "text",
                                model: event.model,
                                label: getReasoningModel(event.model)?.label ?? event.model,
                                answer: texts[event.model] ?? "",
                                firstResponseMs: event.metrics.timeToFirstTokenMs,
                                totalMs: event.metrics.totalMs,
                                costUsd: event.metrics.costUsd,
                                outputTokens: event.metrics.outputTokens,
                            })
                        }
                    }
                    else if (event.type === "error" && event.model) patchResult(runId, event.model, () => ({ status: "error", error: { code: event.code, message: event.message } }))
                    else if (event.type === "error") {
                        updateRun(runId, (current) => ({ ...current, retrievalError: event.message }))
                        voiceRetrievalFailed = true
                        failVoice(event.message)
                    }
                },
                controller.signal,
                { surface: "compare", recordedAt },
            )
            await voiceRun
        } catch (failure) {
            const message = controller.signal.aborted ? "Stopped." : failure instanceof Error ? failure.message : "The request failed."
            updateRun(runId, (current) => ({
                ...current,
                results: Object.fromEntries(
                    Object.entries(current.results).map(([model, result]) => [
                        model,
                        result.status === "done" || result.status === "error" ? result : { ...result, status: "error", error: { code: controller.signal.aborted ? "stopped" : undefined, message } },
                    ]),
                ),
            }))
        } finally {
            if (!sharedRetrieval && !voiceRetrievalFailed && voiceModels.length) failVoice(controller.signal.aborted ? "Stopped." : "Search failed.")
            updateRun(runId, (current) =>
                current.retrievalError
                    ? current
                    : {
                          ...current,
                          results: Object.fromEntries(
                              Object.entries(current.results).map(([model, result]) => [
                                  model,
                                  result.status === "pending" || result.status === "streaming" ? { ...result, status: "error", error: { message: "The answer ended unexpectedly." } } : result,
                              ]),
                          ),
                      },
            )
            await voiceRun
            if (abortRef.current === controller) abortRef.current = null
            runLockRef.current = false
            setBusy(false)
        }
    }

    /** Transcribe the same recording with every STT model, then compare using the selected model's transcript. */
    async function onRecorded(wav: Blob, recordedAt: number) {
        // Transcription is part of the run: nothing else may start until its comparison has.
        if (runLockRef.current) return
        runLockRef.current = true
        setTranscribing(true)
        const order = [sttModel, ...TRANSCRIPTION_MODELS.map((model) => model.id).filter((id) => id !== sttModel)]
        setTranscriptions(order.map((model) => ({ model, status: "pending" })))
        const settled = await Promise.all(
            order.map(async (model) => {
                try {
                    const result = await transcribeRecording(wav, model)
                    const row: TranscriptionRow = { model, status: "done", result }
                    setTranscriptions((rows) => rows?.map((existing) => (existing.model === model ? row : existing)) ?? null)
                    return row
                } catch (failure) {
                    const row: TranscriptionRow = { model, status: "error", error: failure instanceof Error ? failure.message : "Transcription failed." }
                    setTranscriptions((rows) => rows?.map((existing) => (existing.model === model ? row : existing)) ?? null)
                    return row
                }
            }),
        )
        const primary = settled.find((row) => row.model === sttModel && row.result?.text.trim()) ?? settled.find((row) => row.result?.text.trim())
        // Hand the lock straight to compare(): no await in between, so nothing can slip in.
        runLockRef.current = false
        setTranscribing(false)
        if (primary?.result) {
            setQuestion(primary.result.text)
            await compare(primary.result.text, wav, recordedAt)
        } else {
            for (const model of selected) startTurnMetrics(model, "compare", "recorded_text", recordedAt).finish("transcription_error")
            for (const profile of selectedVoice) {
                recordRealtimeTrace("app_metrics", {
                    kind: "turn", surface: "compare", mode: "compare_voice", model: profile, outcome: "transcription_error",
                })
            }
        }
    }

    const results = run ? run.models.map((model) => run.results[model]) : []
    const finished = results.filter((result) => result.status === "done" && result.metrics)
    const best = (pick: (metrics: AnswerMetrics) => number | null) => {
        const values = finished.map((result) => pick(result.metrics!)).filter((value): value is number => value !== null)
        return values.length > 1 ? Math.min(...values) : null
    }
    const bestTtft = best((metrics) => metrics.timeToFirstTokenMs)
    const bestTotal = best((metrics) => metrics.totalMs)
    const bestCost = best((metrics) => metrics.costUsd)
    const voiceResults = run ? run.voiceModels.map((profile) => ({ profile, state: run.voice[profile] })) : []
    const voiceFinished = voiceResults.filter(({ state }) => state.status === "done")
    const bestVoice = (pick: (state: VoiceRunState) => number | null) => {
        const values = voiceFinished.map(({ state }) => pick(state)).filter((value): value is number => value !== null)
        return values.length > 1 ? Math.min(...values) : null
    }
    const bestFirstAudio = bestVoice((state) => state.metrics.firstAudioMs)
    const bestVoiceTotal = bestVoice((state) => state.metrics.totalMs)

    // Scorecard: one bar per answer, and quality against time to first response for graded ones.
    const scored = [
        ...results.map((result) => ({
            key: gradeKey("text", result.model),
            label: getReasoningModel(result.model)?.label ?? result.model,
            kind: "text" as const,
            firstMs: result.metrics?.timeToFirstTokenMs ?? null,
        })),
        ...voiceResults.map(({ profile, state }) => ({
            key: gradeKey("voice", profile),
            label: VOICE_MODELS.find((model) => model.id === profile)?.label ?? profile,
            kind: "voice" as const,
            firstMs: state.metrics.firstAudioMs,
        })),
    ].map((row) => ({ ...row, grade: run?.grades[row.key] }))
    const qualityRows: QualityBar[] = scored.map((row) => ({
        key: row.key,
        label: row.label,
        kind: row.kind,
        score: row.grade?.grade?.score ?? null,
        pending: row.grade?.status === "pending" ? "…" : row.grade?.status === "error" ? "failed" : "—",
        note: row.grade?.grade?.summary,
    }))
    const scatterPoints: ScatterPoint[] = scored
        .filter((row) => row.grade?.grade && row.firstMs !== null)
        .map((row) => ({
            key: row.key,
            label: row.label,
            kind: row.kind,
            x: row.firstMs!,
            y: row.grade!.grade!.score,
            detail: VERDICT_LABELS[row.grade!.grade!.verdict],
        }))
    const anyGrade = scored.some((row) => row.grade)

    return (
        <div className="compare-scroll">
            <div className="app-container compare-inner">
                <section aria-labelledby="compare-models-title">
                    <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                        <h1 id="compare-models-title" className="section-title">
                            Text models <span className="font-normal text-[var(--text-tertiary)]">· {selected.length} of {MAX_COMPARE_MODELS}</span>
                        </h1>
                        <span className="text-xs text-[var(--text-tertiary)]">Retrieval runs once; every model gets the identical context.</span>
                    </div>
                    <div className="model-picker">
                        {REASONING_MODELS.map((model) => {
                            const checked = selected.includes(model.id)
                            return (
                                <label key={model.id} className="model-option">
                                    <input
                                        type="checkbox"
                                        className="checkbox"
                                        checked={checked}
                                        disabled={locked || (!checked && selected.length >= MAX_COMPARE_MODELS) || (checked && totalSelected === 1)}
                                        onChange={(event) => toggleModel(model.id, event.target.checked)}
                                    />
                                    <span className="min-w-0">
                                        <span className="flex flex-wrap items-center gap-1.5">
                                            <span className="font-medium">{model.label}</span>
                                            {model.requiresCredits && <span className="tag tag-amber">credits</span>}
                                        </span>
                                        <span className="block text-xs text-[var(--text-tertiary)]">{PROVIDERS[model.provider].label}</span>
                                    </span>
                                </label>
                            )
                        })}
                    </div>
                    <div className="mb-2 mt-4 flex flex-wrap items-baseline justify-between gap-2">
                        <h2 className="section-title">
                            Voice models <span className="font-normal text-[var(--text-tertiary)]">· speech-to-speech · {selectedVoice.length} of {VOICE_MODELS.length}</span>
                        </h2>
                        <span className="text-xs text-[var(--text-tertiary)]">Each answers in its own voice. Speak your question and every voice model hears the same recording.</span>
                    </div>
                    <div className="model-picker">
                        {VOICE_MODELS.map((model) => {
                            const checked = selectedVoice.includes(model.id)
                            return (
                                <label key={model.id} className="model-option">
                                    <input
                                        type="checkbox"
                                        className="checkbox"
                                        checked={checked}
                                        disabled={locked || (!checked && selectedVoice.length >= MAX_COMPARE_MODELS) || (checked && totalSelected === 1)}
                                        onChange={(event) => toggleVoice(model.id, event.target.checked)}
                                    />
                                    <span className="min-w-0">
                                        <span className="flex flex-wrap items-center gap-1.5">
                                            <span className="font-medium">{model.label}</span>
                                            <span className="tag tag-blue">voice</span>
                                        </span>
                                        <span className="block text-xs text-[var(--text-tertiary)]">{PROVIDERS[model.provider].label}</span>
                                    </span>
                                </label>
                            )
                        })}
                    </div>
                </section>

                <form
                    className="card-solid space-y-3 p-3"
                    onSubmit={(event) => {
                        event.preventDefault()
                        void compare(question)
                    }}
                >
                    <label className="control-label" htmlFor="compare-question">Question</label>
                    <div className="flex flex-wrap items-start gap-2">
                        <textarea
                            id="compare-question"
                            className="control min-w-[14rem] flex-1"
                            rows={2}
                            maxLength={2000}
                            value={question}
                            placeholder="Ask one question; every selected model answers it."
                            onChange={(event) => setQuestion(event.target.value)}
                            onKeyDown={(event) => {
                                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                                    event.preventDefault()
                                    void compare(question)
                                }
                            }}
                        />
                        <div className="flex gap-2">
                            <RecordButton onRecorded={(wav, recordedAt) => void onRecorded(wav, recordedAt)} disabled={locked} />
                            {busy ? (
                                <button type="button" className="btn btn-soft" onClick={() => abortRef.current?.abort()}>Stop</button>
                            ) : (
                                <button type="submit" className="btn btn-primary" disabled={!question.trim() || transcribing}>Compare</button>
                            )}
                        </div>
                    </div>
                    <div className="prompt-chips !mt-1">
                        {EXAMPLE_QUESTIONS.map((example) => (
                            <button
                                key={example}
                                type="button"
                                className="prompt-chip"
                                disabled={locked}
                                onClick={() => {
                                    setQuestion(example)
                                    void compare(example)
                                }}
                            >
                                {example}
                            </button>
                        ))}
                    </div>
                    <details className="sources">
                        <summary>Voice settings · {getTranscriptionModel(sttModel)?.label} → {speech?.label}</summary>
                        <div className="grid gap-3 pb-2 sm:grid-cols-2">
                            <div>
                                <label className="control-label" htmlFor="compare-stt">Primary speech-to-text</label>
                                <TranscriptionModelSelect id="compare-stt" value={sttModel} onChange={setSttModel} disabled={locked} />
                                <p className="field-hint">A recording is transcribed by every speech-to-text model; this one&apos;s transcript becomes the question.</p>
                            </div>
                            <div>
                                <label className="control-label" htmlFor="compare-tts">Text-to-speech for text-model answers</label>
                                <SpeechModelSelect
                                    id="compare-tts"
                                    model={ttsModel}
                                    voice={voice}
                                    onChange={(nextModel, nextVoice) => {
                                        setTtsModel(nextModel)
                                        setTtsVoice(nextVoice)
                                    }}
                                />
                                <p className="field-hint">The same speech model and voice read every text answer, so differences come from the text. Voice models use their own voices.</p>
                            </div>
                        </div>
                    </details>
                    <details className="sources">
                        <summary>Grading · {gradeAnswers ? `on · judge ${getJudgeModel(judge)?.label ?? judge}` : "off"}</summary>
                        <div className="grid gap-3 pb-2 sm:grid-cols-2">
                            <div>
                                <label className="flex cursor-pointer items-center justify-between gap-3 text-sm">
                                    <span>Grade every answer against the live Vercel docs</span>
                                    <input type="checkbox" className="peer sr-only" checked={gradeAnswers} onChange={(event) => setGradeAnswers(event.target.checked)} disabled={locked} />
                                    <span className="switch-track" aria-hidden="true" />
                                </label>
                                <p className="field-hint">
                                    A judge model reads each answer, the passages the model was given, and the current vercel.com/docs page for each source, then scores correctness,
                                    groundedness, completeness, and citations. Each grade is one extra model call.
                                </p>
                            </div>
                            <div>
                                <label className="control-label" htmlFor="compare-judge">Judge model</label>
                                <ReasoningModelSelect id="compare-judge" judges value={judge} onChange={setJudge} disabled={locked || !gradeAnswers} />
                                <p className="field-hint">A judge can favor answers from its own provider. Re-run with a judge from another provider to cross-check close results.</p>
                            </div>
                        </div>
                    </details>
                </form>

                {transcriptions && (
                    <section className="card-solid p-3" aria-labelledby="stt-title">
                        <h2 id="stt-title" className="section-title mb-2">Same recording, every speech-to-text model</h2>
                        <div className="overflow-x-auto">
                            <table className="summary-table">
                                <thead>
                                    <tr>
                                        <th>Model</th>
                                        <th>Latency</th>
                                        <th>Transcript</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {transcriptions.map((row) => {
                                        const model = getTranscriptionModel(row.model)
                                        return (
                                            <tr key={row.model}>
                                                <td>
                                                    {model ? `${PROVIDERS[model.provider].label} · ${model.label}` : row.model}
                                                    {row.model === sttModel && <span className="tag tag-blue ml-1.5">primary</span>}
                                                </td>
                                                <td className="num">{row.result ? formatMs(row.result.latencyMs) : "—"}</td>
                                                <td className="!whitespace-normal">
                                                    {row.status === "pending" ? "Transcribing…" : row.status === "error" ? <span className="text-[var(--red)]">{row.error}</span> : row.result?.text || "(no speech)"}
                                                </td>
                                            </tr>
                                        )
                                    })}
                                </tbody>
                            </table>
                        </div>
                    </section>
                )}

                {run && (
                    <>
                        <section className="card-solid p-3" aria-labelledby="context-title">
                            <h2 id="context-title" className="section-title">&ldquo;{run.question}&rdquo;</h2>
                            {run.retrievalError ? (
                                <p className="notice notice-error mt-2" role="alert">{run.retrievalError}</p>
                            ) : run.retrieval ? (
                                <>
                                    <p className="mt-1 text-xs text-[var(--text-secondary)]">
                                        Shared context: {run.retrieval.documents.length} documents from <span className="model-id">{run.retrieval.index}</span> ({run.retrieval.strategy}) in{" "}
                                        {formatMs(run.retrieval.latencyMs)}. Every model received these same passages and ran concurrently{run.spoken ? "; voice models heard your recording" : ""}.
                                    </p>
                                    <SourcesPanel retrieval={run.retrieval} label="Shared sources" />
                                </>
                            ) : (
                                <p className="mt-1 text-xs text-[var(--text-tertiary)]">Searching the Vercel docs…</p>
                            )}
                        </section>

                        {!run.retrievalError && (
                        <div className="compare-grid">
                            {results.map((result) => {
                                const model = getReasoningModel(result.model)
                                return (
                                    <article key={result.model} className="answer-card" aria-busy={result.status === "pending" || result.status === "streaming"}>
                                        <div className="answer-head">
                                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                                                {model && <ProviderBadge provider={model.provider} />}
                                                <span className="text-sm font-medium">{model?.label ?? result.model}</span>
                                            </div>
                                            {result.status === "pending" && <span className="tag">Waiting…</span>}
                                            {result.status === "streaming" && <span className="tag tag-blue">Streaming</span>}
                                            {result.status === "done" && <span className="tag tag-green">Done</span>}
                                            {result.status === "error" && <span className="tag tag-amber">{result.error?.code === "stopped" ? "Stopped" : "Error"}</span>}
                                        </div>
                                        <div className="answer-body">
                                            <p className="model-id mb-2">{result.metrics?.responseModel ?? result.model}</p>
                                            {result.text && <AnswerMarkdown text={result.text} documents={run.retrieval?.documents ?? []} streaming={result.status === "streaming"} />}
                                            {result.error && (
                                                <p className={`notice ${result.error.code === "plan_restricted" || result.error.code === "stopped" ? "notice-warn" : "notice-error"} ${result.text ? "mt-3" : ""}`} role="alert">
                                                    {result.error.message}
                                                </p>
                                            )}
                                        </div>
                                        {result.metrics && (
                                            <div className="answer-foot">
                                                <AnswerMetricsList metrics={result.metrics} />
                                                {result.text && <SpeakButton text={result.text} model={ttsModel} voice={voice} surface="compare" />}
                                                <GradePanel state={run.grades[gradeKey("text", result.model)]} />
                                            </div>
                                        )}
                                        {result.status === "done" && (
                                            <div className="answer-foot">
                                                <RatingBar
                                                    value={run.ratings[gradeKey("text", result.model)] ?? null}
                                                    onRate={(value) => rateAnswer("text", result.model, value)}
                                                    prompt="How did this model do?"
                                                    thanks="Thanks for rating this answer."
                                                    label={`Rate ${model?.label ?? result.model}`}
                                                />
                                            </div>
                                        )}
                                    </article>
                                )
                            })}
                            {voiceResults.map(({ profile, state }) => {
                                const option = VOICE_MODELS.find((model) => model.id === profile)
                                const busyState = state.status === "connecting" || state.status === "waiting" || state.status === "speaking"
                                return (
                                    <article key={profile} className="answer-card" aria-busy={busyState} data-voice-model={profile}>
                                        <div className="answer-head">
                                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                                                {option && <ProviderBadge provider={option.provider} />}
                                                <span className="text-sm font-medium">{option?.label ?? profile}</span>
                                                <span className="tag tag-blue">voice</span>
                                            </div>
                                            {state.status === "connecting" && <span className="tag">Connecting…</span>}
                                            {state.status === "waiting" && <span className="tag">Listening…</span>}
                                            {state.status === "speaking" && <span className="tag tag-blue">Speaking</span>}
                                            {state.status === "done" && <span className="tag tag-green">Done</span>}
                                            {state.status === "error" && <span className="tag tag-amber">{state.error === "Stopped." ? "Stopped" : "Error"}</span>}
                                        </div>
                                        <div className="answer-body">
                                            <p className="model-id mb-2">{option?.model ?? profile}</p>
                                            {state.heard && <p className="voice-line mb-2">Heard: &ldquo;{state.heard}&rdquo;</p>}
                                            {state.transcript && <p className={`answer${state.status === "speaking" ? " caret" : ""}`}>{state.transcript}</p>}
                                            {state.audioUrl && <CompareVoicePlayback profile={profile} url={state.audioUrl} label={`${option?.label ?? profile} spoken answer`} />}
                                            {state.error && <p className={`notice ${state.error === "Stopped." ? "notice-warn" : "notice-error"} ${state.transcript ? "mt-3" : ""}`} role="alert">{state.error}</p>}
                                        </div>
                                        {(state.metrics.firstAudioMs !== null || state.metrics.connectMs !== null) && (
                                            <div className="answer-foot">
                                                <dl className="metrics" aria-label="Voice metrics">
                                                    <div className="metric"><dt>Connect</dt><dd>{formatMs(state.metrics.connectMs)}</dd></div>
                                                    <div className="metric"><dt>First audio</dt><dd>{formatMs(state.metrics.firstAudioMs)}</dd></div>
                                                    <div className="metric"><dt>Total</dt><dd>{formatMs(state.metrics.totalMs)}</dd></div>
                                                    <div className="metric"><dt>Answer audio</dt><dd>{state.metrics.audioSeconds ? `${state.metrics.audioSeconds.toFixed(1)} s` : "—"}</dd></div>
                                                    {state.metrics.inputTokens !== null && <div className="metric"><dt>Tokens</dt><dd>{formatTokens(state.metrics.inputTokens)} in / {formatTokens(state.metrics.outputTokens)} out</dd></div>}
                                                </dl>
                                                <GradePanel state={run.grades[gradeKey("voice", profile)]} />
                                            </div>
                                        )}
                                        {state.status === "done" && (
                                            <div className="answer-foot">
                                                <RatingBar
                                                    value={run.ratings[gradeKey("voice", profile)] ?? null}
                                                    onRate={(value) => rateAnswer("voice", profile, value)}
                                                    prompt="How did this voice model do?"
                                                    thanks="Thanks for rating this answer."
                                                    label={`Rate ${option?.label ?? profile}`}
                                                />
                                            </div>
                                        )}
                                    </article>
                                )
                            })}
                        </div>
                        )}

                        {run.judge && anyGrade && (
                            <section className="card-solid p-3" aria-labelledby="scorecard-title">
                                <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                                    <h2 id="scorecard-title" className="section-title">Scorecard</h2>
                                    <span className="text-xs text-[var(--text-tertiary)]">
                                        Graded by {getJudgeModel(run.judge)?.label ?? run.judge} against the live vercel.com/docs pages for the shared sources
                                    </span>
                                </div>
                                <div className="viz-grid-2">
                                    <QualityBars title="Quality score (0–100)" rows={qualityRows} />
                                    {scatterPoints.length > 0 && <QualityScatter title="Quality vs. time to first response" xLabel="Time to first token or audio" points={scatterPoints} />}
                                </div>
                                <p className="field-hint">
                                    Quality weights correctness 40%, groundedness 30%, completeness 20%, citations 10%. Up and to the left on the scatter is better: a good answer,
                                    sooner. One run is a sample; the Results tab keeps medians across runs.
                                </p>
                            </section>
                        )}

                        {finished.length > 0 && (
                            <section className="card-solid p-3" aria-labelledby="summary-title">
                                <h2 id="summary-title" className="section-title mb-2">Summary</h2>
                                <div className="overflow-x-auto">
                                    <table className="summary-table">
                                        <thead>
                                            <tr>
                                                <th>Model</th>
                                                <th>Time to first token</th>
                                                <th>Total time</th>
                                                <th>Input tokens</th>
                                                <th>Output tokens</th>
                                                <th>Cost</th>
                                                <th>Sources cited</th>
                                                {run.judge && <th>Quality</th>}
                                                {run.judge && <th>Verdict</th>}
                                                <th>Served by</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {results.map((result) => {
                                                const metrics = result.metrics
                                                const model = getReasoningModel(result.model)
                                                const cited = [...citedRanks(result.text)].filter((rank) => run.retrieval?.documents[rank - 1]).length
                                                return (
                                                    <tr key={result.model}>
                                                        <td>{model?.label ?? result.model}</td>
                                                        {metrics ? (
                                                            <>
                                                                <td className={`num${metrics.timeToFirstTokenMs === bestTtft ? " best" : ""}`}>{formatMs(metrics.timeToFirstTokenMs)}</td>
                                                                <td className={`num${metrics.totalMs === bestTotal ? " best" : ""}`}>{formatMs(metrics.totalMs)}</td>
                                                                <td className="num">{formatTokens(metrics.inputTokens)}</td>
                                                                <td className="num">{formatTokens(metrics.outputTokens)}</td>
                                                                <td className={`num${metrics.costUsd === bestCost ? " best" : ""}`}>{formatCost(metrics.costUsd)}</td>
                                                                <td className="num">{cited} / {run.retrieval?.documents.length ?? 0}</td>
                                                                {run.judge && <QualityCells state={run.grades[gradeKey("text", result.model)]} />}
                                                                <td>{metrics.resolvedProvider ?? "—"}</td>
                                                            </>
                                                        ) : (
                                                            <td colSpan={run.judge ? 9 : 7} className="text-[var(--text-tertiary)]">{result.status === "error" ? result.error?.message : "In progress…"}</td>
                                                        )}
                                                    </tr>
                                                )
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                                <p className="field-hint">Green marks the best value when two or more models finished. Cost is reported by AI Gateway when available.</p>
                            </section>
                        )}

                        {voiceFinished.length > 0 && (
                            <section className="card-solid p-3" aria-labelledby="voice-summary-title">
                                <h2 id="voice-summary-title" className="section-title mb-2">Voice summary</h2>
                                <div className="overflow-x-auto">
                                    <table className="summary-table">
                                        <thead>
                                            <tr>
                                                <th>Voice model</th>
                                                {run.spoken && <th>Heard the question as</th>}
                                                <th>First audio</th>
                                                <th>Total time</th>
                                                <th>Answer audio</th>
                                                <th>Tokens in / out</th>
                                                {run.judge && <th>Quality</th>}
                                                {run.judge && <th>Verdict</th>}
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {voiceResults.map(({ profile, state }) => (
                                                <tr key={profile}>
                                                    <td>{VOICE_MODELS.find((model) => model.id === profile)?.label ?? profile}</td>
                                                    {state.status === "done" ? (
                                                        <>
                                                            {run.spoken && <td className="!whitespace-normal">{state.heard || "—"}</td>}
                                                            <td className={`num${state.metrics.firstAudioMs === bestFirstAudio ? " best" : ""}`}>{formatMs(state.metrics.firstAudioMs)}</td>
                                                            <td className={`num${state.metrics.totalMs === bestVoiceTotal ? " best" : ""}`}>{formatMs(state.metrics.totalMs)}</td>
                                                            <td className="num">{state.metrics.audioSeconds ? `${state.metrics.audioSeconds.toFixed(1)} s` : "—"}</td>
                                                            <td className="num">{formatTokens(state.metrics.inputTokens)} / {formatTokens(state.metrics.outputTokens)}</td>
                                                            {run.judge && <QualityCells state={run.grades[gradeKey("voice", profile)]} />}
                                                        </>
                                                    ) : (
                                                        <td colSpan={(run.spoken ? 5 : 4) + (run.judge ? 2 : 0)} className="text-[var(--text-tertiary)]">{state.status === "error" ? state.error : "In progress…"}</td>
                                                    )}
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                                <p className="field-hint">First audio is measured from sending the question to the first audio the model returns. Each voice model answers from the same retrieved passages.</p>
                            </section>
                        )}
                    </>
                )}
            </div>
        </div>
    )
}
