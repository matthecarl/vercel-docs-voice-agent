// Which model to suggest when an answer misses. Browser-safe.
import type { ModelSummary } from "./evaluation"
import type { ProviderId } from "./models"

export interface SwitchCandidate {
    id: string
    provider: ProviderId
    label: string
    requiresCredits?: boolean
}

/** A model's resolved rate counts for ranking only after this many graded answers. */
export const MIN_GRADED_FOR_RANKING = 3

/** Resolved rate per model for one surface and kind, from this browser's Results history. */
export function resolvedRates(summaries: ModelSummary[], surface: ModelSummary["surface"], kind: ModelSummary["kind"]): Map<string, number> {
    const rates = new Map<string, number>()
    for (const summary of summaries) {
        if (summary.surface !== surface || summary.kind !== kind || summary.resolvedRate === null || summary.graded < MIN_GRADED_FOR_RANKING) continue
        rates.set(summary.model, summary.resolvedRate)
    }
    return rates
}

/**
 * The model to offer instead of `current`: never a model already tried, never
 * one that needs Gateway credits, a different provider first (a different
 * model family is likelier to read the passages differently), then the best
 * resolved rate in Results, then list order. Null when nothing is left.
 */
export function suggestSwitch<T extends SwitchCandidate>(
    current: string,
    candidates: T[],
    { exclude = [], rates = new Map<string, number>() }: { exclude?: string[]; rates?: Map<string, number> } = {},
): T | null {
    const provider = candidates.find((candidate) => candidate.id === current)?.provider
    const open = candidates.filter((candidate) => candidate.id !== current && !exclude.includes(candidate.id) && !candidate.requiresCredits)
    const otherProvider = (candidate: T) => (candidate.provider !== provider ? 1 : 0)
    const rate = (candidate: T) => rates.get(candidate.id) ?? -1
    // Array.prototype.sort is stable, so ties keep list order.
    return [...open].sort((a, b) => otherProvider(b) - otherProvider(a) || rate(b) - rate(a))[0] ?? null
}
