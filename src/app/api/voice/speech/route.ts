import { generateSpeech } from "ai"
import { getSpeechModel, modelDisplayName } from "@/app/lib/models"
import { readRequestObject, InvalidRequestError } from "@/app/lib/request-json"
import { describeModelError, getGateway, modelTelemetry, recordModelUsage } from "@/app/lib/server/gateway"
import { toSpeakableText } from "@/app/lib/server/grounding"

import { emitMetric } from "@/app/lib/server/metrics"

export const maxDuration = 60

const headers = { "Cache-Control": "private, no-store, max-age=0" }
const MAX_SPEECH_CHARS = 2500

// POST /api/voice/speech { model, voice?, text }
// Text-to-speech for the pipeline voice mode. Returns audio bytes with
// latency and model identity in response headers.
export async function POST(request: Request) {
    let body: Record<string, unknown>
    try {
        body = await readRequestObject(request, 40_000)
    } catch (error) {
        const status = error instanceof InvalidRequestError ? error.status : 400
        return Response.json({ error: error instanceof Error ? error.message : "Invalid request." }, { status, headers })
    }
    const model = getSpeechModel(body.model)
    if (!model) return Response.json({ error: "Select a supported speech model." }, { status: 400, headers })
    // Only registry voices are accepted; an empty list means the provider default.
    const voice = typeof body.voice === "string" && body.voice ? body.voice : undefined
    if (voice && !model.voices.some((candidate) => candidate.id === voice)) {
        return Response.json({ error: "Select a supported voice for this speech model." }, { status: 400, headers })
    }
    const raw = typeof body.text === "string" ? body.text : ""
    const speakable = toSpeakableText(raw)
    if (!speakable) return Response.json({ error: "There is no text to speak." }, { status: 400, headers })
    const text = speakable.length > MAX_SPEECH_CHARS
        ? `${speakable.slice(0, speakable.lastIndexOf(" ", MAX_SPEECH_CHARS))}…`
        : speakable

    const started = performance.now()
    try {
        const result = await generateSpeech({
            model: getGateway().speechModel(model.id),
            text,
            ...(voice && { voice }),
            outputFormat: "mp3",
            maxRetries: 1,
            telemetry: modelTelemetry("speech"),
            abortSignal: AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]),
        })
        const latencyMs = Math.round(performance.now() - started)
        const bytes = result.audio.uint8Array
        const mediaType = result.audio.mediaType || "audio/mpeg"
        emitMetric("voice.tts_ms", latencyMs, { model: model.id, outcome: bytes.byteLength ? "success" : "error" })
        recordModelUsage({
            operation: "speech",
            model: model.id,
            ok: true,
            latencyMs,
            attributes: { characters: text.length, audio_bytes: bytes.byteLength, media_type: mediaType, voice },
        })
        return new Response(new Uint8Array(bytes), {
            headers: {
                ...headers,
                "Content-Type": mediaType,
                "X-Zeit-Model": model.id,
                "X-Zeit-Voice": voice ?? "default",
                "X-Zeit-Latency-Ms": String(latencyMs),
                "X-Zeit-Characters": String(text.length),
            },
        })
    } catch (error) {
        const failure = describeModelError(error, modelDisplayName(model))
        const latencyMs = Math.round(performance.now() - started)
        emitMetric("voice.tts_ms", latencyMs, { model: model.id, outcome: request.signal.aborted ? "cancelled" : "error" })
        recordModelUsage({
            operation: "speech",
            model: model.id,
            ok: false,
            latencyMs,
            attributes: { error_code: failure.code },
        })
        return Response.json({ error: failure.message, code: failure.code }, { status: failure.status, headers })
    }
}
