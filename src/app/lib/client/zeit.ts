// Browser helpers for Zeit Docs: chat/compare streaming, recorded-utterance
// transcription, and speech playback. All model calls go through server routes;
// no credentials reach the browser.
import type { AnswerGrade, AnswerKind } from "@/app/lib/evaluation"
import type { OutcomeSurface, SessionRating, ToneAction, ToneEscalation, ToneResult } from "@/app/lib/outcomes"
import { startTurnMetrics, type TurnOutcome } from "./turn-metrics"

export interface RetrievedDocument {
    rank: number
    id: string
    title: string
    url: string | null
    score: number | null
    passages: string[]
}

export interface RetrievalPayload {
    query: string
    index: string
    strategy: string
    latencyMs: number
    documents: RetrievedDocument[]
}

export interface AnswerMetrics {
    retrievalMs: number
    timeToFirstTokenMs: number | null
    totalMs: number
    inputTokens: number | null
    outputTokens: number | null
    totalTokens: number | null
    reasoningTokens: number | null
    costUsd: number | null
    finishReason: string | null
    responseModel: string | null
    resolvedProvider: string | null
    generationId: string | null
}

export type ChatStreamEvent =
    | ({ type: "retrieval" } & RetrievalPayload)
    | { type: "start"; model: string; provider: string; label: string }
    | { type: "delta"; model: string; text: string }
    | { type: "done"; model: string; metrics: AnswerMetrics }
    | { type: "error"; model?: string; scope?: "retrieval"; code?: string; message: string; partial?: boolean }
    | { type: "end" }

export interface ChatTurnPayload {
    role: "user" | "assistant"
    content: string
}

/** POST /api/chat and dispatch each NDJSON event as it arrives. */
export async function streamChat(
    models: string[],
    messages: ChatTurnPayload[],
    onEvent: (event: ChatStreamEvent) => void,
    signal?: AbortSignal,
    timing?: { surface: "chat" | "compare"; recordedAt?: number },
): Promise<void> {
    const turns = new Map<string, { metric: ReturnType<typeof startTurnMetrics>; started: boolean; settled: boolean }>(timing ? models.map((model) => [model, {
        metric: startTurnMetrics(model, timing.surface, timing.recordedAt === undefined ? "text" : "recorded_text", timing.recordedAt),
        started: false,
        settled: false,
    }] as const) : [])
    const paintCallbacks: Array<() => void> = []
    const afterPaint = (callback: () => void) => {
        // Run after a paint opportunity. Flush on a timer when frames are throttled in a hidden tab.
        paintCallbacks.push(callback)
        if (paintCallbacks.length !== 1) return
        let flushed = false
        const flush = () => {
            if (flushed) return
            flushed = true
            clearTimeout(timer)
            for (const fn of paintCallbacks.splice(0)) fn()
        }
        const timer = setTimeout(flush, 250)
        requestAnimationFrame(() => requestAnimationFrame(flush))
    }
    const settle = (turn: NonNullable<ReturnType<typeof turns.get>>, outcome: TurnOutcome) => {
        if (turn.settled) return
        turn.settled = true
        if (turn.started || outcome === "success") afterPaint(() => turn.metric.finish(outcome))
        else turn.metric.finish(outcome)
    }
    const dispatch = (event: ChatStreamEvent) => {
        onEvent(event)
        const turn = "model" in event && event.model ? turns.get(event.model) : undefined
        if (event.type === "delta" && turn && !turn.started && event.text.trim()) {
            turn.started = true
            afterPaint(turn.metric.firstResponse)
        } else if (event.type === "done" && turn) {
            const reason = event.metrics.finishReason
            settle(turn, !turn.started ? "empty_output" : reason === "length" || reason === "content-filter" ? "partial_output" : "success")
        } else if (event.type === "error") {
            const affected = turn ? [turn] : turns.values()
            for (const item of affected) {
                settle(item, event.scope === "retrieval" ? "retrieval_error" : event.code === "timeout" ? "timeout" : event.code === "cancelled" ? "cancelled" :
                    event.code === "empty_output" ? "empty_output" : item.started || event.partial ? "partial_output" : "error")
            }
        }
    }
    try {
        const response = await fetch("/api/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ models, messages }),
            signal,
            cache: "no-store",
        })
        if (!response.ok || !response.body) {
            const data = await response.json().catch(() => null)
            throw new Error(typeof data?.error === "string" ? data.error : `The request failed (HTTP ${response.status}).`)
        }
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ""
        for (;;) {
            const { value, done } = await reader.read()
            buffer += decoder.decode(value, { stream: !done })
            let newline = buffer.indexOf("\n")
            while (newline >= 0) {
                const line = buffer.slice(0, newline).trim()
                buffer = buffer.slice(newline + 1)
                if (line) dispatch(JSON.parse(line) as ChatStreamEvent)
                newline = buffer.indexOf("\n")
            }
            if (done) break
        }
        if (buffer.trim()) dispatch(JSON.parse(buffer) as ChatStreamEvent)
    } finally {
        for (const turn of turns.values()) settle(turn, signal?.aborted ? "cancelled" : turn.started ? "partial_output" : "error")
    }
}

/** Grade one answer against the live Vercel docs pages for its retrieved documents. */
export async function evaluateAnswer(
    request: { question: string; answer: string; kind: AnswerKind; model: string; judge: string; documents: RetrievedDocument[] },
    signal?: AbortSignal,
): Promise<AnswerGrade> {
    const response = await fetch("/api/evaluate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            ...request,
            documents: request.documents.map(({ rank, title, url, passages }) => ({ rank, title, url, passages: passages.slice(0, 4) })),
        }),
        signal,
        cache: "no-store",
    })
    const data = await response.json().catch(() => null)
    if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "Grading failed.")
    return data as AnswerGrade
}

export interface OutcomeEvent {
    sessionId: string
    surface: OutcomeSurface
    event: "rating" | "answer_feedback" | "escalation" | "escalation_offer" | "feedback" | "switch_offer" | "model_switch" | "outcome"
    value: string
    model: string | null
    questions: number
}

/** Report an outcome signal. Fire-and-forget: it must never interrupt the conversation. */
export function sendOutcomeEvent(event: OutcomeEvent): void {
    void fetch("/api/outcomes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...event, observedAt: Date.now() }),
        keepalive: true,
        cache: "no-store",
    }).catch(() => undefined)
}

export interface ToneCheck {
    action: ToneAction
    reason: ToneEscalation | null
    tone: ToneResult | null
    source: "local" | "model" | "fallback" | "off"
}

/** Read one question's tone on the server. Returns null on any failure: a tone check must never interrupt the conversation. */
export async function checkTone(request: { text: string; previous: string[]; voice: boolean }, signal?: AbortSignal): Promise<ToneCheck | null> {
    try {
        const response = await fetch("/api/tone", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: request.text.slice(0, 2000), previous: request.previous.slice(-2).map((question) => question.slice(0, 500)), voice: request.voice }),
            signal,
            cache: "no-store",
        })
        return response.ok ? ((await response.json()) as ToneCheck) : null
    } catch {
        return null
    }
}

export interface FeedbackResult extends ToneCheck {
    reply: { title: string; text: string }
}

/** Send "Tell us more" feedback; the reply depends on its tone. */
export async function sendFeedback(
    request: { sessionId: string; surface: "chat" | "realtime"; rating: SessionRating; text: string; recentQuestions: string[] },
    signal?: AbortSignal,
): Promise<FeedbackResult> {
    const response = await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...request, recentQuestions: request.recentQuestions.slice(-3).map((question) => question.slice(0, 500)) }),
        signal,
        cache: "no-store",
    })
    const data = await response.json().catch(() => null)
    if (!response.ok || !data?.reply) throw new Error(typeof data?.error === "string" ? data.error : "Feedback could not be sent.")
    return data as FeedbackResult
}

export interface TranscriptionResult {
    text: string
    model: string
    provider: string
    latencyMs: number
    language: string | null
    durationSeconds: number | null
    costUsd: number | null
}

export async function transcribeRecording(audio: Blob, model: string, signal?: AbortSignal): Promise<TranscriptionResult> {
    const form = new FormData()
    form.set("model", model)
    form.set("audio", audio, "utterance.wav")
    const response = await fetch("/api/voice/transcribe", { method: "POST", body: form, signal, cache: "no-store" })
    const data = await response.json().catch(() => null)
    if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "Transcription failed.")
    return data as TranscriptionResult
}

export interface SpeechResult {
    url: string
    model: string
    voice: string
    latencyMs: number
    bytes: number
}

export async function synthesizeSpeech(text: string, model: string, voice: string | undefined, signal?: AbortSignal): Promise<SpeechResult> {
    const response = await fetch("/api/voice/speech", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, model, voice }),
        signal,
        cache: "no-store",
    })
    if (!response.ok) {
        const data = await response.json().catch(() => null)
        throw new Error(typeof data?.error === "string" ? data.error : "Speech generation failed.")
    }
    const blob = await response.blob()
    return {
        url: URL.createObjectURL(blob),
        model: response.headers.get("x-zeit-model") ?? model,
        voice: response.headers.get("x-zeit-voice") ?? voice ?? "default",
        latencyMs: Number(response.headers.get("x-zeit-latency-ms")) || 0,
        bytes: blob.size,
    }
}

// ---- Recording -------------------------------------------------------------

const TARGET_SAMPLE_RATE = 16_000
export const MAX_RECORDING_MS = 60_000

/** Decode any browser recording and resample it to mono 16-bit PCM at `rate`. */
export async function decodePcm16(recording: Blob, rate: number): Promise<Int16Array<ArrayBuffer>> {
    const AudioContextClass = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    const context = new AudioContextClass()
    let decoded: AudioBuffer
    try {
        decoded = await context.decodeAudioData(await recording.arrayBuffer())
    } finally {
        void context.close()
    }
    const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * rate)), rate)
    const source = offline.createBufferSource()
    source.buffer = decoded
    source.connect(offline.destination)
    source.start()
    const samples = (await offline.startRendering()).getChannelData(0)
    return Int16Array.from(samples, (value) => {
        const sample = Math.max(-1, Math.min(1, value))
        return sample < 0 ? sample * 0x8000 : sample * 0x7fff
    })
}

/** Wrap mono little-endian 16-bit PCM in a WAV header. */
export function pcmWav(parts: ArrayBufferView<ArrayBuffer>[], rate: number): Blob {
    const length = parts.reduce((sum, part) => sum + part.byteLength, 0)
    const view = new DataView(new ArrayBuffer(44))
    const writeString = (offset: number, value: string) => {
        for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i))
    }
    writeString(0, "RIFF")
    view.setUint32(4, 36 + length, true)
    writeString(8, "WAVE")
    writeString(12, "fmt ")
    view.setUint32(16, 16, true)
    view.setUint16(20, 1, true)
    view.setUint16(22, 1, true)
    view.setUint32(24, rate, true)
    view.setUint32(28, rate * 2, true)
    view.setUint16(32, 2, true)
    view.setUint16(34, 16, true)
    writeString(36, "data")
    view.setUint32(40, length, true)
    return new Blob([view.buffer, ...parts], { type: "audio/wav" })
}

/** Re-encode any browser recording as 16 kHz mono 16-bit WAV, which every STT model accepts. */
export async function toWav(recording: Blob): Promise<Blob> {
    return pcmWav([await decodePcm16(recording, TARGET_SAMPLE_RATE)], TARGET_SAMPLE_RATE)
}

export class UtteranceRecorder {
    private recorder: MediaRecorder | null = null
    private stream: MediaStream | null = null
    private chunks: Blob[] = []
    private timer: ReturnType<typeof setTimeout> | null = null
    startedAt = 0

    async start(onAutoStop: () => void): Promise<void> {
        this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
        this.chunks = []
        this.recorder = new MediaRecorder(this.stream)
        this.recorder.addEventListener("dataavailable", (event) => {
            if (event.data.size) this.chunks.push(event.data)
        })
        this.recorder.start()
        this.startedAt = Date.now()
        this.timer = setTimeout(onAutoStop, MAX_RECORDING_MS)
    }

    async stop(): Promise<Blob> {
        const recorder = this.recorder
        if (!recorder) throw new Error("Not recording.")
        const stopped = new Promise<void>((resolve) => recorder.addEventListener("stop", () => resolve(), { once: true }))
        if (recorder.state !== "inactive") recorder.stop()
        await stopped
        this.release()
        const recording = new Blob(this.chunks, { type: recorder.mimeType || "audio/webm" })
        if (recording.size < 1000) throw new Error("No speech was recorded.")
        return toWav(recording)
    }

    cancel() {
        if (this.recorder && this.recorder.state !== "inactive") this.recorder.stop()
        this.release()
    }

    private release() {
        if (this.timer) clearTimeout(this.timer)
        this.timer = null
        this.stream?.getTracks().forEach((track) => track.stop())
        this.stream = null
        this.recorder = null
    }
}

// ---- Formatting ------------------------------------------------------------

export function formatMs(value: number | null | undefined): string {
    if (value === null || value === undefined) return "—"
    return value >= 1000 ? `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)} s` : `${Math.round(value)} ms`
}

export function formatCost(value: number | null | undefined): string {
    if (value === null || value === undefined) return "—"
    if (value === 0) return "$0"
    return value < 0.01 ? `$${value.toFixed(5)}` : `$${value.toFixed(3)}`
}

export function formatTokens(value: number | null | undefined): string {
    if (value === null || value === undefined) return "—"
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value)
}

/** Citation numbers used in an answer, e.g. "[1][3]" → {1, 3}. */
export function citedRanks(text: string): Set<number> {
    return new Set([...text.matchAll(/\[(\d{1,2})\]/g)].map((match) => Number(match[1])))
}
