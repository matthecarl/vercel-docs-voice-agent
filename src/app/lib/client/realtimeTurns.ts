// Per-turn timings measured by the realtime connection, passed to the Realtime
// tab so each live answer can be kept with its model and latency in Results.

export interface RealtimeTurnMetric {
    /** Voice profile the turn ran on. */
    model: string
    outcome: string
    /** End of the caller's speech (or typed send) to first audio played. */
    firstResponseMs?: number
    /** End of the caller's speech to the end of playback; success only. */
    completionMs?: number
}

const listeners = new Set<(metric: RealtimeTurnMetric) => void>()

export function onRealtimeTurn(listener: (metric: RealtimeTurnMetric) => void): () => void {
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

/** Called with every `app_metrics` event from a realtime session; only turn events are passed on. */
export function emitRealtimeTurn(event: Record<string, unknown>) {
    if (event.kind !== "turn" || event.surface !== "realtime" || typeof event.model !== "string" || typeof event.outcome !== "string") return
    const metric: RealtimeTurnMetric = {
        model: event.model,
        outcome: event.outcome,
        firstResponseMs: typeof event.firstResponseMs === "number" ? event.firstResponseMs : undefined,
        completionMs: typeof event.completionMs === "number" ? event.completionMs : undefined,
    }
    listeners.forEach((listener) => listener(metric))
}
