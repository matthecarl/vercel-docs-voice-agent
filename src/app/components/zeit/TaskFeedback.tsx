import type { useTaskResult } from "@/app/hooks/useTaskResult"

export function TaskFeedback({ tracker }: { tracker: ReturnType<typeof useTaskResult> }) {
    const { prompt, answer } = tracker
    if (!prompt) return null
    const saving = prompt.status === "saving"
    return (
        <div className="task-feedback" role="group" aria-label="Task feedback">
            <span className="font-medium">Did this solve your task?</span>
            <div className="flex gap-1.5">
                <button type="button" className="btn btn-soft" disabled={saving} aria-pressed={prompt.feedback === "yes"} onClick={() => void answer("yes")}>Yes</button>
                <button type="button" className="btn btn-soft" disabled={saving} aria-pressed={prompt.feedback === "no"} onClick={() => void answer("no")}>No</button>
            </div>
            <span className="task-feedback-status" role="status">
                {saving && "Saving…"}
                {prompt.status === "saved" && "Feedback saved."}
                {prompt.status === "error" && "Couldn’t save feedback. Please try again."}
            </span>
        </div>
    )
}
