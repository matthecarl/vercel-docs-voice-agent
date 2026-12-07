/**
 * Client-side telemetry utility
 *
 * Browser events go to server-side OpenTelemetry ingestion via /api/telemetry.
 */

import { ClientTelemetryEnvelope, TokenUsage } from "../types"

function isBrowser(): boolean {
    return typeof window !== "undefined"
}

function normalizeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

async function postTelemetry(eventType: string, eventData: Record<string, unknown>): Promise<void> {
    if (!isBrowser()) {
        return
    }

    const envelope: ClientTelemetryEnvelope = {
        eventType,
        eventData,
        timestamp: new Date().toISOString(),
        schemaVersion: "v1",
    }

    const response = await fetch("/api/telemetry", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
        },
        body: JSON.stringify(envelope),
        keepalive: true,
    })

    if (response.status === 401) return
    if (!response.ok) {
        const body = await response.text().catch(() => "")
        // Don't throw: Next dev overlay will show this as a "Console Error" and it distracts during demos.
        console.warn(`Telemetry endpoint returned ${response.status}: ${body || response.statusText}`)
    }
}

/** Realtime spans and browser measurements for the server telemetry endpoint. */
export function recordRealtimeTrace(
    eventType: "realtime_turn" | "realtime_session" | "voice_model_switch" | "app_metrics",
    eventData: Record<string, unknown>,
    { beacon = false } = {},
): void {
    if (!isBrowser()) return
    if (beacon && typeof navigator.sendBeacon === "function") {
        const envelope: ClientTelemetryEnvelope = { eventType, eventData, timestamp: new Date().toISOString(), schemaVersion: "v1" }
        // The page is unloading: a beacon survives where fetch may not.
        if (navigator.sendBeacon("/api/telemetry", new Blob([JSON.stringify(envelope)], { type: "application/json" }))) return
    }
    postTelemetry(eventType, eventData).catch((error) => console.warn("Browser telemetry was not recorded:", normalizeError(error)))
}

export async function recordTokenUsage(usageData: TokenUsage, model?: string, provider?: string) {
    try {
        const eventData: Record<string, unknown> = {
            totalTokens: usageData.total_tokens,
            inputTokens: usageData.input_tokens,
            outputTokens: usageData.output_tokens,
            model: model || "unknown",
            provider,
            input_token_details: usageData.input_token_details,
            output_token_details: usageData.output_token_details,
        }

        await postTelemetry("token_usage", eventData)
    } catch (error) {
        console.error("Error recording token usage:", error)
    }
}

export async function recordResponseDoneDetails(responseData: any) {
    try {
        const output = responseData?.output?.[0] || {}
        const content = Array.isArray(output?.content) ? output.content : []
        const transcriptContent = content.find((c: any) => typeof c?.transcript === "string" && c.transcript.trim())
        const transcript = transcriptContent?.transcript || ""

        const eventData: Record<string, unknown> = {
            responseId: responseData?.id,
            responseStatus: responseData?.status,
            conversationId: responseData?.conversation_id,
            model: responseData?.model,
            provider: responseData?.provider,
            voice: responseData?.voice,
            outputAudioFormat: responseData?.output_audio_format,
            temperature: responseData?.temperature,
            maxOutputTokens: responseData?.max_output_tokens,
            modalities: responseData?.modalities,
            outputItemId: output?.id,
            outputItemType: output?.type,
            outputItemStatus: output?.status,
            outputItemRole: output?.role,
            contentTypes: content.map((c: any) => c?.type).filter(Boolean),
            hasAudioContent: content.some((c: any) => c?.type === "audio"),
            hasTranscript: transcript.length > 0,
            transcriptLength: transcript.length,
            transcriptPreview: transcript.slice(0, 150),
        }

        await postTelemetry("response_details", eventData)
    } catch (error) {
        console.error("Error recording response details:", error)
    }
}

export async function recordToolCall(toolName: string, success: boolean, resultCount?: number, error?: any) {
    try {
        const eventData: Record<string, unknown> = {
            toolName,
            success,
            resultCount,
            error: error ? normalizeError(error) : undefined,
        }

        await postTelemetry("tool_call", eventData)
    } catch (err) {
        console.error("Error recording tool call:", err)
    }
}

export async function recordRealtimeFetch(
    url: string,
    method: string,
    statusCode?: number,
    error?: any,
    model?: string,
) {
    try {
        const eventData: Record<string, unknown> = {
            url,
            method,
            statusCode,
            error: error ? normalizeError(error) : undefined,
            model,
        }

        await postTelemetry("realtime_fetch", eventData)
    } catch (err) {
        console.error("Error recording realtime fetch:", err)
    }
}

export async function recordServerEvent(eventType: string, eventData: any) {
    try {
        const normalizedEventData: Record<string, unknown> = {
            ...eventData,
            sourceEventType: eventType,
            eventId: eventData?.eventId || eventData?.event_id,
            responseId: eventData?.responseId || eventData?.response_id,
            itemId: eventData?.itemId || eventData?.item_id,
            sessionId: eventData?.sessionId || eventData?.session_id,
            conversationId: eventData?.conversationId || eventData?.conversation_id,
            model: eventData?.model,
            provider: eventData?.provider,
        }

        await postTelemetry(eventType, normalizedEventData)
    } catch (error) {
        console.error("Error recording server event:", error)
    }
}

export async function recordFullTranscript(responseData: any) {
    try {
        const output = responseData?.output?.[0] || {}
        const content = Array.isArray(output?.content) ? output.content : []
        const transcriptContent = content.find((c: any) => typeof c?.transcript === "string" && c.transcript.trim())
        const transcript = transcriptContent?.transcript || ""

        if (!transcript) {
            return
        }

        const eventData: Record<string, unknown> = {
            responseId: responseData?.id,
            outputItemId: output?.id,
            status: responseData?.status,
            conversationId: responseData?.conversation_id,
            model: responseData?.model,
            provider: responseData?.provider,
            transcript,
            transcriptSource: "assistant",
            role: "assistant",
            timestamp: Date.now(),
        }

        await postTelemetry("full_transcript", eventData)
    } catch (error) {
        console.error("Error recording full transcript:", error)
    }
}

export async function recordUserTranscript(event: any) {
    try {
        const transcript = event?.transcript || ""
        if (!transcript || transcript === "\n") {
            return
        }

        const eventData: Record<string, unknown> = {
            eventId: event?.event_id,
            itemId: event?.item_id,
            contentIndex: event?.content_index,
            model: event?.model,
            provider: event?.provider,
            transcript,
            timestamp: Date.now(),
            role: "user",
            transcriptSource: "user",
        }

        await postTelemetry("user_transcript", eventData)
    } catch (error) {
        console.error("Error recording user transcript:", error)
    }
}

export async function recordCompleteDoneEvent(eventData: any) {
    try {
        await postTelemetry("response.done", eventData)
    } catch (error) {
        console.error("Error recording complete done event:", error)
    }
}
