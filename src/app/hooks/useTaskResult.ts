import { useCallback, useRef, useState } from "react"
import type { TaskFeedback, TaskMode, TaskSnapshot } from "@/app/lib/task-results"

interface ActiveTask {
    snapshot: TaskSnapshot
    startedAt: number
    pending: boolean
    costComplete: boolean
}

interface TurnResult {
    model: string
    costUsd?: number | null
    additionalModels?: string[]
    partialCost?: boolean
    producedAnswer: boolean
    at?: number
}

async function save(snapshot: TaskSnapshot) {
    const body = JSON.stringify(snapshot)
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const response = await fetch("/api/task-results", {
                method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true,
            })
            if (response.ok) return true
            if (response.status < 500) return false
        } catch {
            // A newer revision can still be saved even if a prior request timed out.
        }
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)))
    }
    return false
}

function modelsUsed(previous: string[], next: string[]) {
    return [...new Set([...next, ...previous])].slice(0, 40)
}

export function useTaskResult() {
    const current = useRef<ActiveTask | null>(null)
    const [prompt, setPrompt] = useState<{ feedback: TaskFeedback | null; status: "ready" | "saving" | "saved" | "error" } | null>(null)

    const begin = useCallback((mode: TaskMode, model: string, startedAt = Date.now()) => {
        let task = current.current
        if (!task || task.snapshot.feedback === "yes" || task.snapshot.escalated) {
            task = {
                startedAt,
                pending: true,
                costComplete: true,
                snapshot: {
                    taskId: crypto.randomUUID(), revision: 0, mode, model, models: [model], turns: 0,
                    costUsd: null, costStatus: "unavailable", elapsedMs: null, feedback: null, escalated: false,
                },
            }
            current.current = task
        }
        const snapshot = task.snapshot
        task.pending = true
        task.snapshot = {
            ...snapshot,
            model,
            models: modelsUsed(snapshot.models, [model]),
            costStatus: snapshot.costUsd === null ? "unavailable" : "partial",
            turns: snapshot.turns + 1,
            revision: snapshot.revision + 1,
        }
        setPrompt(null)
        void save(task.snapshot)
        return task
    }, [])

    const finish = useCallback((task: ActiveTask, result: TurnResult) => {
        if (!task.pending) return
        const snapshot = task.snapshot
        const reported = result.costUsd != null && Number.isFinite(result.costUsd) && result.costUsd >= 0 ? result.costUsd : null
        const costUsd = snapshot.costUsd === null && reported === null ? null : (snapshot.costUsd ?? 0) + (reported ?? 0)
        task.costComplete &&= reported !== null && !result.partialCost
        const costStatus = costUsd === null ? "unavailable" : task.costComplete ? "reported" : "partial"
        task.pending = false
        task.snapshot = {
            ...snapshot,
            model: result.model,
            models: modelsUsed(snapshot.models, [result.model, ...(result.additionalModels ?? [])]),
            costUsd,
            costStatus,
            elapsedMs: result.producedAnswer ? Math.min(2_147_483_647, Math.max(0, (result.at ?? Date.now()) - task.startedAt)) : snapshot.elapsedMs,
            revision: snapshot.revision + 1,
        }
        if (current.current === task) setPrompt({ feedback: snapshot.feedback, status: "ready" })
        void save(task.snapshot)
    }, [])

    const answer = async (feedback: TaskFeedback) => {
        const task = current.current
        if (!task || task.pending || prompt?.status === "saving") return
        const previous = task.snapshot
        const snapshot = { ...previous, feedback, revision: previous.revision + 1 }
        task.snapshot = snapshot
        setPrompt({ feedback, status: "saving" })
        const saved = await save(snapshot)
        if (task.snapshot === snapshot && !saved) task.snapshot = { ...snapshot, feedback: previous.feedback }
        if (current.current === task && !task.pending && task.snapshot.revision === snapshot.revision) {
            setPrompt({ feedback: saved ? feedback : previous.feedback, status: saved ? "saved" : "error" })
        }
    }

    const escalate = () => {
        const task = current.current
        if (!task || task.snapshot.escalated) return
        task.snapshot = { ...task.snapshot, escalated: true, revision: task.snapshot.revision + 1 }
        void save(task.snapshot)
    }

    const reset = () => {
        current.current = null
        setPrompt(null)
    }

    return { begin, finish, answer, escalate, reset, prompt }
}
