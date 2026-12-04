import { recordRealtimeTrace } from "../client-telemetry"

export type TurnOutcome = "success" | "cancelled" | "timeout" | "empty_output" | "partial_output" | "playback_error" | "retrieval_error" | "transcription_error" | "error"

export function startTurnMetrics(
    model: string,
    surface: "chat" | "compare",
    mode: "text" | "recorded_text" | "manual_tts" | "auto_tts" | "recorded_auto_tts" | "compare_voice_playback",
    started = performance.now(),
) {
    let firstResponseMs: number | undefined
    let finished = false
    const elapsed = () => Math.max(0, performance.now() - started)
    return {
        firstResponse() { firstResponseMs ??= elapsed() },
        finish(outcome: TurnOutcome) {
            if (finished) return
            finished = true
            recordRealtimeTrace("app_metrics", {
                kind: "turn", model, surface, mode, outcome, firstResponseMs,
                ...(outcome === "success" && { completionMs: elapsed() }),
            })
        },
    }
}
