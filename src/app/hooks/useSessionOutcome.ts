"use client"

import { useEffect, useRef } from "react"
import { sendOutcomeEvent } from "@/app/lib/client/zeit"
import { sessionHistory, type SessionRecord } from "@/app/lib/client/history"

export type SessionDraft = Omit<SessionRecord, "updatedAt">
type OutcomeEvent = Parameters<typeof sendOutcomeEvent>[0]

function reportOutcome(record: SessionDraft | null) {
    if (!record) return
    sendOutcomeEvent({ sessionId: record.id, surface: record.surface, event: "outcome", value: record.outcome, model: record.model, questions: record.questions })
}

/**
 * Keep this browser's session history current (the Results charts read it) and
 * report the session outcome once per change, and again when the page goes away
 * mid-session. `report` sends any other session event with the record's model.
 */
export function useSessionOutcome(surface: SessionRecord["surface"], sessionId: string, record: SessionDraft | null) {
    const latest = useRef<SessionDraft | null>(null)
    const json = record ? JSON.stringify(record) : ""

    useEffect(() => {
        if (!json) return
        const next = JSON.parse(json) as SessionDraft
        const previous = latest.current
        latest.current = next
        sessionHistory.upsert({ ...next, updatedAt: new Date().toISOString() })
        if (previous?.id !== next.id || previous.outcome !== next.outcome) reportOutcome(next)
    }, [json])

    useEffect(() => {
        const onPageHide = () => reportOutcome(latest.current)
        window.addEventListener("pagehide", onPageHide)
        return () => window.removeEventListener("pagehide", onPageHide)
    }, [])

    return {
        report: (event: Exclude<OutcomeEvent["event"], "outcome">, value: string) =>
            sendOutcomeEvent({ sessionId, surface, event, value, model: record?.model ?? null, questions: record?.questions ?? 0 }),
        reportOutcome,
    }
}
