import { z } from "zod"
import { getReasoningModel, getSpeechModel, getTranscriptionModel } from "../models"
import { getVoiceRoute } from "../voice-routes"
import type { EmitMetric } from "./metrics"

export const APP_METRICS_EVENT = "app_metrics"
const ms = z.number().finite().min(0).max(600_000)
const modelId = z.string().min(1).max(63)
const outcome = z.enum(["success", "cancelled", "timeout", "empty_output", "partial_output", "playback_error", "retrieval_error", "transcription_error", "error"])
const fraction = z.number().min(0).max(1)
const count = z.number().int().positive().max(1_000_000)
const stage = z.enum(["session_requested", "session_received", "requesting_microphone", "microphone_received", "exchanging_sdp", "answer_received", "waiting_for_data_channel", "data_channel_open"])
export const appMetricsSchema = z.discriminatedUnion("kind", [
    z.strictObject({
        kind: z.literal("turn"),
        mode: z.enum(["text", "recorded_text", "manual_tts", "auto_tts", "recorded_auto_tts", "realtime", "realtime_typed", "compare_voice", "compare_voice_playback"]),
        surface: z.enum(["chat", "compare", "realtime"]),
        model: modelId,
        outcome,
        firstResponseMs: ms.optional(),
        completionMs: ms.optional(),
        firstAudioMs: ms.optional(),
        playbackDelayMs: ms.optional(),
    }),
    z.strictObject({
        kind: z.literal("connection"),
        surface: z.enum(["realtime", "compare"]),
        agent: modelId,
        stage,
        outcome: z.enum(["success", "timeout", "error", "cancelled"]),
        durationMs: ms,
    }),
    z.strictObject({
        kind: z.literal("retrieval_eval"),
        strategy: z.string().regex(/^[a-z0-9_]{1,32}$/),
        hitAt10: fraction,
        mrrAt10: fraction,
        scored: count,
        coverage: fraction,
        searchErrorRate: fraction,
    }),
    z.strictObject({
        kind: z.literal("stt_eval"),
        model: modelId,
        wordErrors: z.number().int().min(0).max(1_000_000),
        referenceWords: count,
    }),
]).superRefine((data, ctx) => {
    if (data.kind === "turn") {
        const known = data.mode === "text" || data.mode === "recorded_text" ? getReasoningModel(data.model) :
            data.mode === "manual_tts" || data.mode === "auto_tts" || data.mode === "recorded_auto_tts" ? getSpeechModel(data.model) : getVoiceRoute(data.model)
        if (!known) ctx.addIssue({ code: "custom", message: "Unknown model" })
    } else if (data.kind === "connection" ? !getVoiceRoute(data.agent) :
        data.kind === "stt_eval" && !getTranscriptionModel(data.model)) {
        ctx.addIssue({ code: "custom", message: "Unknown model" })
    }
})

type AppMetric = z.infer<typeof appMetricsSchema>

export function recordAppMetrics(data: AppMetric, emit: EmitMetric, directModel: string) {
    if (data.kind === "retrieval_eval") {
        const tags = { strategy: data.strategy, source: "labeled_eval" }
        emit("retrieval.hit_at_10", data.hitAt10, tags)
        emit("retrieval.mrr_at_10", data.mrrAt10, tags)
        emit("retrieval.eval_scored", data.scored, tags)
        emit("retrieval.eval_index_coverage", data.coverage, tags)
        emit("retrieval.eval_search_error_rate", data.searchErrorRate, tags)
        return
    }
    if (data.kind === "stt_eval") {
        const tags = { model: data.model, source: "labeled_eval" }
        emit("voice.stt_word_error_rate", data.wordErrors / data.referenceWords, tags)
        emit("voice.stt_eval_reference_words", data.referenceWords, tags)
        return
    }
    const route = getVoiceRoute(data.kind === "connection" ? data.agent : data.model)
    const tags = {
        surface: data.surface,
        outcome: data.outcome,
        model: route ? (route.transport === "direct" ? directModel : route.model) : data.kind === "turn" ? data.model : "unknown",
        ...(route && { transport: route.transport, provider: route.provider.toLowerCase() }),
    }
    if (data.kind === "connection") {
        const connectionTags = { ...tags, stage: data.stage }
        emit("voice.realtime_connect_ms", data.durationMs, connectionTags)
        if (data.outcome !== "cancelled") emit("voice.realtime_connect_error_rate", Number(data.outcome !== "success"), connectionTags)
        return
    }

    const turnTags = { ...tags, mode: data.mode }
    emit("turn.cancel_rate", Number(data.outcome === "cancelled"), turnTags)
    if (data.outcome !== "cancelled") emit("turn.success_rate", Number(data.outcome === "success"), turnTags)
    if (data.firstResponseMs !== undefined) emit("turn.first_response_ms", data.firstResponseMs, turnTags)
    if (data.completionMs !== undefined) emit("turn.completion_ms", data.completionMs, turnTags)
    if (route && data.firstAudioMs !== undefined) emit("voice.realtime_first_audio_ms", data.firstAudioMs, turnTags)
    if (route && data.playbackDelayMs !== undefined) emit("voice.playback_start_delay_ms", data.playbackDelayMs, turnTags)
}
