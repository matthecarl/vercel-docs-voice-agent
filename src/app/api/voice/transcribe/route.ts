import { transcribe } from "ai"
import { getTranscriptionModel, modelDisplayName } from "@/app/lib/models"
import { describeModelError, getGateway, modelTelemetry, recordModelUsage } from "@/app/lib/server/gateway"

import { emitMetric } from "@/app/lib/server/metrics"

export const maxDuration = 60

const headers = { "Cache-Control": "private, no-store, max-age=0" }
const MAX_AUDIO_BYTES = 8 * 1024 * 1024

// POST /api/voice/transcribe (multipart: audio=<file>, model=<gateway transcription id>)
// Speech-to-text for the pipeline voice mode. The browser sends one recorded
// utterance (16 kHz mono WAV), so comparisons can reuse the identical audio.
export async function POST(request: Request) {
    if (Number(request.headers.get("content-length")) > MAX_AUDIO_BYTES + 64_000) {
        return Response.json({ error: "The recording is too large. Keep questions under a minute." }, { status: 413, headers })
    }
    let form: FormData
    try {
        form = await request.formData()
    } catch {
        return Response.json({ error: "Send the recording as multipart form data." }, { status: 400, headers })
    }
    const model = getTranscriptionModel(form.get("model"))
    if (!model) return Response.json({ error: "Select a supported transcription model." }, { status: 400, headers })
    const audio = form.get("audio")
    if (!(audio instanceof Blob) || audio.size < 1000) {
        return Response.json({ error: "No speech was recorded. Hold the button while you speak." }, { status: 400, headers })
    }
    if (audio.size > MAX_AUDIO_BYTES) {
        return Response.json({ error: "The recording is too large. Keep questions under a minute." }, { status: 413, headers })
    }

    const started = performance.now()
    try {
        const result = await transcribe({
            model: getGateway().transcriptionModel(model.id),
            audio: new Uint8Array(await audio.arrayBuffer()),
            maxRetries: 1,
            telemetry: modelTelemetry("transcription"),
            abortSignal: AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]),
        })
        const latencyMs = Math.round(performance.now() - started)
        const text = result.text.trim()
        emitMetric("voice.stt_ms", latencyMs, { model: model.id, outcome: text ? "success" : "error" })
        recordModelUsage({
            operation: "transcription",
            model: model.id,
            ok: true,
            latencyMs,
            attributes: { audio_bytes: audio.size, audio_seconds: result.durationInSeconds, language: result.language },
        })
        return Response.json(
            {
                text,
                model: model.id,
                provider: model.provider,
                latencyMs,
                language: result.language ?? null,
                durationSeconds: result.durationInSeconds ?? null,
            },
            { headers },
        )
    } catch (error) {
        const failure = describeModelError(error, modelDisplayName(model))
        const latencyMs = Math.round(performance.now() - started)
        emitMetric("voice.stt_ms", latencyMs, { model: model.id, outcome: request.signal.aborted ? "cancelled" : "error" })
        recordModelUsage({
            operation: "transcription",
            model: model.id,
            ok: false,
            latencyMs,
            attributes: { error_code: failure.code },
        })
        return Response.json({ error: failure.message, code: failure.code }, { status: failure.status, headers })
    }
}
