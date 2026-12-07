import { metric } from "@vercel/functions"
import { collectDashboardMetric } from "./dashboard-store"

export type EmitMetric = (name: string, value: number, attributes?: Record<string, string>) => void

// Observability must never change the result of an application request.
export const emitMetric: EmitMetric = (name, value, attributes) => {
    if (!Number.isFinite(value) || value < 0) return
    try {
        metric(name, value, attributes)
    } catch {
        // The runtime metric sink may be unavailable.
    }
    try {
        collectDashboardMetric(name, value, attributes)
    } catch {
        // Dashboard collection is also best-effort.
    }
}
