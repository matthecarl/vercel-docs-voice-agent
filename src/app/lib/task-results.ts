export const TASK_MODES = ["chat", "voice"] as const
export const TASK_REPORT_DAYS = 30
export const TASK_PAGE_SIZE = 25
export const TASK_MAX_PAGE = 399

export type TaskMode = (typeof TASK_MODES)[number]
export type TaskFeedback = "yes" | "no"
export type CostStatus = "reported" | "partial" | "unavailable"

export interface TaskSnapshot {
    taskId: string
    revision: number
    mode: TaskMode
    model: string
    models: string[]
    costUsd: number | null
    costStatus: CostStatus
    feedback: TaskFeedback | null
    escalated: boolean
    elapsedMs: number | null
    turns: number
}

export interface TaskResult extends TaskSnapshot {
    createdAt: string
}

export interface ModeScore {
    mode: TaskMode
    started: number
    confirmed: number
    answered: number
}

export interface TaskReport {
    scores: ModeScore[]
    results: TaskResult[]
    hasMore: boolean
}

export function taskResultLabel(task: Pick<TaskSnapshot, "escalated" | "feedback">) {
    if (task.escalated) return "Escalated"
    if (task.feedback === "yes") return "Confirmed resolved"
    if (task.feedback === "no") return "Not resolved"
    return "No feedback"
}
