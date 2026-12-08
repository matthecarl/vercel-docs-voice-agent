// Which model to suggest when an answer misses. Browser-safe.
import type { ModelSummary } from "./evaluation"
import type { ProviderId } from "./models"

export interface SwitchCandidate {
    id: string
    provider: ProviderId
    label: string
}

/**
 * Chat models in the order to suggest them, best first, from the 25-question
 * golden set (scripts/answer-golden-eval.mjs, GPT-5 mini judge; 2026-12-04 and
 * 2026-12-08): Claude Haiku 5.5 96.3 (72% correct), GPT-5 mini 95.9 (72%, graded
 * by itself), Gemini 3.5 Flash 93.1 (72%), GPT-4.1 mini 92.1 (60%), GPT-5.4 mini
 * 91.5 (48%), Gemini 2.5 Flash 90.7 (44%). Unmeasured models follow, in list order.
 */
export const SWITCH_PREFERENCE = [
    "anthropic/claude-haiku-5.5",
    "openai/gpt-5-mini",
    "google/gemini-3.5-flash",
    "openai/gpt-4.1-mini",
    "openai/gpt-5.4-mini",
    "google/gemini-2.5-flash",
]

/** A model's resolved rate in Results outranks the golden-set order only after this many graded answers. */
export const MIN_GRADED_FOR_RANKING = 10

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
 * The model to offer instead of `current`: never the current model or one
 * already tried, then the best resolved rate in Results (once a model has
 * enough graded answers there), then the golden-set order, then list order.
 * Null when nothing is left.
 */
export function suggestSwitch<T extends SwitchCandidate>(
    current: string,
    candidates: T[],
    { exclude = [], rates = new Map<string, number>() }: { exclude?: string[]; rates?: Map<string, number> } = {},
): T | null {
    const open = candidates.filter((candidate) => candidate.id !== current && !exclude.includes(candidate.id))
    const rate = (candidate: T) => rates.get(candidate.id) ?? -1
    const rank = (candidate: T) => {
        const index = SWITCH_PREFERENCE.indexOf(candidate.id)
        return index < 0 ? SWITCH_PREFERENCE.length : index
    }
    // Array.prototype.sort is stable, so ties keep list order.
    return [...open].sort((a, b) => rate(b) - rate(a) || rank(a) - rank(b))[0] ?? null
}
