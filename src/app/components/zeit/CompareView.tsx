"use client"

import React, { useEffect, useRef, useState } from "react"
import {
    DEFAULT_SPEECH_MODEL,
    DEFAULT_TRANSCRIPTION_MODEL,
    MAX_COMPARE_MODELS,
    PROVIDERS,
    REASONING_MODELS,
    TRANSCRIPTION_MODELS,
    getReasoningModel,
    getSpeechModel,
    getTranscriptionModel,
} from "@/app/lib/models"
import {
    citedRanks,
    formatCost,
    formatMs,
    formatTokens,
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
    RecordButton,
    SourcesPanel,
    SpeakButton,
    SpeechModelSelect,
    TranscriptionModelSelect,
    isSpeechId,
    isString,
    isTranscriptionId,
    usePersistentState,
} from "./ModelUi"
import { EXAMPLE_QUESTIONS } from "./ChatView"

const DEFAULT_COMPARE = ["openai/gpt-4.1-mini", "openai/gpt-5-mini", "google/gemini-2.5-flash"]

const isCompareSelection = (value: unknown): value is string[] =>
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= MAX_COMPARE_MODELS &&
    value.every((id) => REASONING_MODELS.some((model) => model.id === id))

interface ModelResult {
    model: string
    text: string
    status: "pending" | "streaming" | "done" | "error"
    metrics?: AnswerMetrics
    error?: { code?: string; message: string }
}

interface Run {
    question: string
    models: string[]
    retrieval: RetrievalPayload | null
    retrievalError: string | null
    results: Record<string, ModelResult>
}

type TranscriptionRow = { model: string; status: "pending" | "done" | "error"; result?: TranscriptionResult; error?: string }

export function CompareView() {
    const [selected, setSelected] = usePersistentState<string[]>("zeit.compare.models", DEFAULT_COMPARE, isCompareSelection)
    const [sttModel, setSttModel] = usePersistentState("zeit.stt.model", DEFAULT_TRANSCRIPTION_MODEL, isTranscriptionId)
    const [ttsModel, setTtsModel] = usePersistentState("zeit.tts.model", DEFAULT_SPEECH_MODEL, isSpeechId)
    const [ttsVoice, setTtsVoice] = usePersistentState("zeit.tts.voice", getSpeechModel(DEFAULT_SPEECH_MODEL)?.voices[0]?.id ?? "", isString)
    const [question, setQuestion] = useState("")
    const [run, setRun] = useState<Run | null>(null)
    const [busy, setBusy] = useState(false)
    const [transcriptions, setTranscriptions] = useState<TranscriptionRow[] | null>(null)
    const abortRef = useRef<AbortController | null>(null)

    const speech = getSpeechModel(ttsModel)
    const voice = speech?.voices.some((candidate) => candidate.id === ttsVoice) ? ttsVoice : (speech?.voices[0]?.id ?? "")

    useEffect(() => () => abortRef.current?.abort(), [])

    function toggleModel(id: string, checked: boolean) {
        if (checked && selected.length < MAX_COMPARE_MODELS) setSelected([...selected, id])
        if (!checked && selected.length > 1) setSelected(selected.filter((candidate) => candidate !== id))
    }

    function patchResult(model: string, patch: (result: ModelResult) => Partial<ModelResult>) {
        setRun((current) =>
            current ? { ...current, results: { ...current.results, [model]: { ...current.results[model], ...patch(current.results[model]) } } } : current,
        )
    }

    async function compare(text: string) {
        const prompt = text.trim()
        if (!prompt || busy) return
        const models = REASONING_MODELS.map((model) => model.id).filter((id) => selected.includes(id))
        setRun({
            question: prompt,
            models,
            retrieval: null,
            retrievalError: null,
            results: Object.fromEntries(models.map((model) => [model, { model, text: "", status: "pending" }])),
        })
        setBusy(true)
        const controller = new AbortController()
        abortRef.current = controller
        try {
            await streamChat(
                models,
                [{ role: "user", content: prompt }],
                (event) => {
                    if (event.type === "retrieval") setRun((current) => (current ? { ...current, retrieval: event } : current))
                    else if (event.type === "delta") patchResult(event.model, (result) => ({ status: "streaming", text: result.text + event.text }))
                    else if (event.type === "done") patchResult(event.model, () => ({ status: "done", metrics: event.metrics }))
                    else if (event.type === "error" && event.model) patchResult(event.model, () => ({ status: "error", error: { code: event.code, message: event.message } }))
                    else if (event.type === "error") setRun((current) => (current ? { ...current, retrievalError: event.message } : current))
                },
                controller.signal,
            )
        } catch (failure) {
            const message = controller.signal.aborted ? "Stopped." : failure instanceof Error ? failure.message : "The request failed."
            setRun((current) =>
                current
                    ? {
                          ...current,
                          results: Object.fromEntries(
                              Object.entries(current.results).map(([model, result]) => [
                                  model,
                                  result.status === "done" || result.status === "error" ? result : { ...result, status: "error", error: { code: controller.signal.aborted ? "stopped" : undefined, message } },
                              ]),
                          ),
                      }
                    : current,
            )
        } finally {
            setRun((current) =>
                current && !current.retrievalError
                    ? {
                          ...current,
                          results: Object.fromEntries(
                              Object.entries(current.results).map(([model, result]) => [
                                  model,
                                  result.status === "pending" || result.status === "streaming" ? { ...result, status: "error", error: { message: "The answer ended unexpectedly." } } : result,
                              ]),
                          ),
                      }
                    : current,
            )
            if (abortRef.current === controller) abortRef.current = null
            setBusy(false)
        }
    }

    /** Transcribe the same recording with every STT model, then compare using the selected model's transcript. */
    async function onRecorded(wav: Blob) {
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
        if (primary?.result) {
            setQuestion(primary.result.text)
            await compare(primary.result.text)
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

    return (
        <div className="compare-scroll">
            <div className="app-container compare-inner">
                <section aria-labelledby="compare-models-title">
                    <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                        <h1 id="compare-models-title" className="section-title">
                            Models to compare <span className="font-normal text-[var(--text-tertiary)]">· {selected.length} of {MAX_COMPARE_MODELS}</span>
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
                                        checked={checked}
                                        disabled={busy || (!checked && selected.length >= MAX_COMPARE_MODELS) || (checked && selected.length === 1)}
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
                            <RecordButton onRecorded={(wav) => void onRecorded(wav)} disabled={busy} />
                            {busy ? (
                                <button type="button" className="btn btn-soft" onClick={() => abortRef.current?.abort()}>Stop</button>
                            ) : (
                                <button type="submit" className="btn btn-primary" disabled={!question.trim()}>Compare</button>
                            )}
                        </div>
                    </div>
                    <div className="prompt-chips !mt-1">
                        {EXAMPLE_QUESTIONS.map((example) => (
                            <button
                                key={example}
                                type="button"
                                className="prompt-chip"
                                disabled={busy}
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
                                <TranscriptionModelSelect id="compare-stt" value={sttModel} onChange={setSttModel} disabled={busy} />
                                <p className="field-hint">A recording is transcribed by every speech-to-text model; this one&apos;s transcript becomes the question.</p>
                            </div>
                            <div>
                                <label className="control-label" htmlFor="compare-tts">Text-to-speech for every answer</label>
                                <SpeechModelSelect
                                    id="compare-tts"
                                    model={ttsModel}
                                    voice={voice}
                                    onChange={(nextModel, nextVoice) => {
                                        setTtsModel(nextModel)
                                        setTtsVoice(nextVoice)
                                    }}
                                />
                                <p className="field-hint">The same speech model and voice read every answer, so differences come from the text.</p>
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
                                        {formatMs(run.retrieval.latencyMs)}. Each model received the same system prompt, passages and token limit, and ran concurrently.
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
                                                {result.text && <SpeakButton text={result.text} model={ttsModel} voice={voice} />}
                                            </div>
                                        )}
                                    </article>
                                )
                            })}
                        </div>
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
                                                                <td>{metrics.resolvedProvider ?? "—"}</td>
                                                            </>
                                                        ) : (
                                                            <td colSpan={7} className="text-[var(--text-tertiary)]">{result.status === "error" ? result.error?.message : "In progress…"}</td>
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
                    </>
                )}
            </div>
        </div>
    )
}
