// Results kept in this browser (localStorage) so model choices can be judged
// across many runs and sessions, not one. Durable, cross-user numbers come from
// the `zeit.evaluation` and `zeit.outcome` spans and log lines on the server.
import { useSyncExternalStore } from "react"
import type { EvalRecord } from "@/app/lib/evaluation"
import type { EscalationChannel, EscalationReason, OutcomeSurface, SessionOutcome, SessionRating, ToneAction, ToneResult } from "@/app/lib/outcomes"

export interface SessionRecord {
    id: string
    surface: OutcomeSurface
    startedAt: string
    updatedAt: string
    /** Model that gave the latest answer (reasoning model id or voice profile). */
    model: string | null
    modelLabel: string | null
    questions: number
    helpful: number
    notHelpful: number
    unanswered: number
    rating: SessionRating | null
    escalation: EscalationChannel | null
    outcome: SessionOutcome
    /** Handoff offers shown, by reason (each once). Missing on records saved before offers were kept. */
    offers?: EscalationReason[]
    /** "Tell us more" messages, oldest first. Kept only in this browser. */
    feedback?: FeedbackEntry[]
    /** Model switches the user took from a handoff offer, oldest first. */
    switches?: ModelSwitch[]
}

export interface ModelSwitch {
    at: string
    /** Model ids: reasoning model ids in Chat, voice profile ids in Realtime. */
    from: string
    to: string
    reason: EscalationReason
    /** Whether the new model's answer helped: feedback or a grade. Null until known (always null in voice). */
    helped: boolean | null
}

export interface FeedbackEntry {
    at: string
    rating: SessionRating
    text: string
    action: ToneAction
    tone: ToneResult | null
}

const EMPTY: never[] = []

function createStore<T extends { id: string }>(key: string, cap: number) {
    const listeners = new Set<() => void>()
    let cachedRaw: string | null | undefined
    let cached: T[] = EMPTY

    function read(): T[] {
        let raw: string | null
        try {
            raw = localStorage.getItem(key)
        } catch {
            return EMPTY
        }
        if (raw === cachedRaw) return cached
        cachedRaw = raw
        try {
            const parsed: unknown = raw ? JSON.parse(raw) : []
            cached = Array.isArray(parsed) ? parsed.filter((item): item is T => !!item && typeof item === "object" && typeof item.id === "string") : EMPTY
        } catch {
            cached = EMPTY
        }
        return cached
    }

    function write(items: T[]) {
        try {
            localStorage.setItem(key, JSON.stringify(items.slice(-cap)))
        } catch {
            // Storage can be full or unavailable (private mode); results stay on screen only.
        }
        listeners.forEach((listener) => listener())
    }

    return {
        read,
        /** Insert, or replace the item with the same id in place. */
        upsert(item: T) {
            const items = read()
            const index = items.findIndex((existing) => existing.id === item.id)
            write(index >= 0 ? items.map((existing, position) => (position === index ? item : existing)) : [...items, item])
        },
        clear() {
            write([])
        },
        subscribe(listener: () => void) {
            listeners.add(listener)
            const onStorage = (event: StorageEvent) => {
                if (event.key === key) listener()
            }
            window.addEventListener("storage", onStorage)
            return () => {
                listeners.delete(listener)
                window.removeEventListener("storage", onStorage)
            }
        },
    }
}

export const evalHistory = createStore<EvalRecord>("zeit.results.answers", 1000)
export const sessionHistory = createStore<SessionRecord>("zeit.results.sessions", 500)

type Store<T> = { read: () => T[]; subscribe: (listener: () => void) => () => void }

export function useStoredList<T>(store: Store<T>): T[] {
    return useSyncExternalStore(store.subscribe, store.read, () => EMPTY)
}

/** RFC 4180 CSV. */
export function toCsv(rows: Record<string, string | number | boolean | null>[]): string {
    if (!rows.length) return ""
    const columns = Object.keys(rows[0])
    const cell = (value: string | number | boolean | null) => {
        const raw = value === null ? "" : String(value)
        // Spreadsheet apps may execute formula-shaped CSV cells. Keep numeric metrics numeric.
        const text = typeof value === "string" && /^[\s\p{Cc}]*[=+\-@]/u.test(value) ? `'${raw}` : raw
        return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
    }
    return [columns.map(cell).join(","), ...rows.map((row) => columns.map((column) => cell(row[column] ?? null)).join(","))].join("\r\n")
}

export function downloadCsv(filename: string, rows: Record<string, string | number | boolean | null>[]) {
    const url = URL.createObjectURL(new Blob([toCsv(rows)], { type: "text/csv;charset=utf-8" }))
    const link = document.createElement("a")
    link.href = url
    link.download = filename
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export const newRecordId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
