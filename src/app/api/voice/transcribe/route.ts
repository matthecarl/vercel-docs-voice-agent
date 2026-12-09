import { transcribe } from "ai"
import { getTranscriptionModel, modelDisplayName } from "@/app/lib/models"
import { readBoundedBody, RequestBodyTooLargeError } from "@/app/lib/request-body"
import { describeModelError, getGateway, modelTelemetry, readGatewayMetadata, recordModelUsage } from "@/app/lib/server/gateway"

export const maxDuration = 60

const headers = { "Cache-Control": "private, no-store, max-age=0" }
const MAX_AUDIO_BYTES = 8 * 1024 * 1024

// The browser emits a canonical PCM WAV. Other formats use the provider's duration.
function recordedWavSeconds(bytes: ArrayBuffer): number | undefined {
    if (bytes.byteLength < 44) return
    const header = new DataView(bytes)
    if (header.getUint32(0) !== 0x52494646 || header.getUint32(8) !== 0x57415645 ||
        header.getUint32(12) !== 0x666d7420 || header.getUint32(16, true) !== 16 ||
        header.getUint16(20, true) !== 1 || header.getUint32(36) !== 0x64617461) return
    const byteRate = header.getUint32(28, true)
    const dataBytes = header.getUint32(40, true)
    if (byteRate > 0 && dataBytes > 0 && dataBytes <= bytes.byteLength - 44) return dataBytes / byteRate
}

// POST /api/voice/transcribe (multipart: audio=<file>, model=<gateway transcription id>)
// Speech-to-text for the pipeline voice mode. The browser sends one recorded
// utterance (16 kHz mono WAV), so comparisons can reuse the identical audio.
export async function POST(request: Request) {
    let form: FormData
    try {
        const body = await readBoundedBody(request, MAX_AUDIO_BYTES + 64_000)
        form = await new Response(body, { headers: { "Content-Type": request.headers.get("content-type") ?? "" } }).formData()
    } catch (error) {
        if (error instanceof RequestBodyTooLargeError) {
            return Response.json({ error: "The recording is too large. Keep questions under a minute." }, { status: 413, headers })
        }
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

    let started = performance.now()
    try {
        const bytes = await audio.arrayBuffer()
        started = performance.now()
        const result = await transcribe({
            model: getGateway().transcriptionModel(model.id),
            audio: new Uint8Array(bytes),
            maxRetries: 1,
            telemetry: modelTelemetry("transcription"),
            abortSignal: AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]),
        })
        const latencyMs = Math.round(performance.now() - started)
        const text = result.text.trim()
        recordModelUsage({
            operation: "transcription",
            model: model.id,
            ok: !!text,
            providerMetadata: result.providerMetadata,
            latencyMs,
            attributes: {
                audio_bytes: audio.size,
                audio_seconds: recordedWavSeconds(bytes) ?? result.durationInSeconds,
                language: result.language,
                error_code: text ? undefined : "empty_output",
            },
        })
        return Response.json(
            {
                text,
                model: model.id,
                provider: model.provider,
                latencyMs,
                costUsd: readGatewayMetadata(result.providerMetadata).costUsd ?? null,
                language: result.language ?? null,
                durationSeconds: result.durationInSeconds ?? null,
            },
            { headers },
        )
    } catch (error) {
        const failure = describeModelError(error, modelDisplayName(model), request.signal)
        recordModelUsage({
            operation: "transcription",
            model: model.id,
            ok: false,
            cancelled: request.signal.aborted,
            latencyMs: Math.round(performance.now() - started),
            attributes: { error_code: failure.code },
        })
        return Response.json({ error: failure.message, code: failure.code }, { status: failure.status, headers })
    }
}
