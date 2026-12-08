/**
 * Client-side telemetry utility
 *
 * Browser events go to server-side OpenTelemetry ingestion via /api/telemetry.
 */

import { ClientTelemetryEnvelope } from "../types"

async function postTelemetry(body: string): Promise<void> {
    const response = await fetch("/api/telemetry", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
        },
        body,
        keepalive: true,
    })

    if (response.status === 401) return
    if (!response.ok) {
        const text = await response.text().catch(() => "")
        // Don't throw: Next dev overlay will show this as a "Console Error" and it distracts during demos.
        console.warn(`Telemetry endpoint returned ${response.status}: ${text || response.statusText}`)
    }
}

/** Realtime spans and browser measurements for the server telemetry endpoint. */
export function recordRealtimeTrace(
    eventType: "realtime_turn" | "realtime_session" | "voice_model_switch" | "app_metrics",
    eventData: Record<string, unknown>,
    { beacon = false } = {},
): void {
    if (typeof window === "undefined") return
    const envelope: ClientTelemetryEnvelope = { eventType, eventData, timestamp: new Date().toISOString(), schemaVersion: "v1" }
    const body = JSON.stringify(envelope)
    // The page is unloading: a beacon survives where fetch may not.
    if (beacon && typeof navigator.sendBeacon === "function" &&
        navigator.sendBeacon("/api/telemetry", new Blob([body], { type: "application/json" }))) return
    postTelemetry(body).catch((error) => {
        console.warn("Browser telemetry was not recorded:", error instanceof Error ? error.message : String(error))
    })
}
