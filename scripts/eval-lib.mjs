// Shared helpers for the offline eval scripts. Pure functions are unit tested in
// tests/eval-lib.test.cjs; nothing here reads credentials except appClient.
import { mkdir, writeFile } from "node:fs/promises"

/** Where --save writes the latest run. The Admin → Evals tab renders these files. */
export const RESULTS_DIR = new URL("../src/evals/results/", import.meta.url)

export async function saveResult(name, data) {
    await mkdir(RESULTS_DIR, { recursive: true })
    const file = new URL(`${name}.json`, RESULTS_DIR)
    await writeFile(file, `${JSON.stringify(data, null, 2)}\n`)
    return file.pathname
}

/** Accept HTTPS app URLs, or plain HTTP on localhost only. */
export function appBaseUrl(base) {
    const url = new URL(base)
    if (url.username || url.password || (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
        throw new Error("Use an HTTPS app URL or localhost.")
    }
    return url
}

/** fetch() against the app with demo access, when DEMO_PASSWORD is set. */
export function appClient(base) {
    const root = appBaseUrl(base)
    const auth = process.env.DEMO_PASSWORD
        ? { authorization: `Basic ${Buffer.from(`demo:${process.env.DEMO_PASSWORD}`).toString("base64")}` }
        : {}
    return (path, { headers, timeoutMs = 120_000, ...init } = {}) =>
        fetch(new URL(path, root), { ...init, redirect: "error", headers: { ...auth, ...headers }, signal: AbortSignal.timeout(timeoutMs) })
}

export async function errorText(response) {
    const text = await response.text().catch(() => "")
    try {
        return JSON.parse(text).error ?? `HTTP ${response.status}`
    } catch {
        return `HTTP ${response.status}${text ? `: ${text.slice(0, 160)}` : ""}`
    }
}

/** Parse an NDJSON response body into events. */
export async function readNdjson(response) {
    const events = []
    const decoder = new TextDecoder()
    let buffer = ""
    for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true })
        const lines = buffer.split("\n")
        buffer = lines.pop()
        for (const line of lines) if (line.trim()) events.push(JSON.parse(line))
    }
    if (buffer.trim()) events.push(JSON.parse(buffer))
    return events
}

/** Run fn over items with at most `limit` in flight, keeping input order. */
export async function mapLimit(items, limit, fn) {
    const results = new Array(items.length)
    let next = 0
    const worker = async () => {
        while (next < items.length) {
            const index = next++
            results[index] = await fn(items[index], index)
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
    return results
}

// ---- Speech-to-text -----------------------------------------------------------

/** Unicode words, case-folded, punctuation ignored. "FUNCTION_INVOCATION_TIMEOUT" is three words. */
export const words = (text) => text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu) ?? []

/** Word-level Levenshtein distance: substitutions + deletions + insertions. */
export function wordDistance(reference, hypothesis) {
    let previous = Array.from({ length: hypothesis.length + 1 }, (_, i) => i)
    for (const [i, expected] of reference.entries()) {
        const next = [i + 1]
        for (const [j, actual] of hypothesis.entries()) {
            next.push(Math.min(next[j] + 1, previous[j + 1] + 1, previous[j] + Number(expected !== actual)))
        }
        previous = next
    }
    return previous[hypothesis.length]
}

/** Share of domain terms ("vercel env pull", "OIDC") heard word for word, in order. */
export function termRecall(terms, hypothesis) {
    if (!terms?.length) return null
    const heard = ` ${words(hypothesis).join(" ")} `
    return terms.filter((term) => heard.includes(` ${words(term).join(" ")} `)).length / terms.length
}

export function median(values) {
    const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
    if (!sorted.length) return null
    const middle = Math.floor(sorted.length / 2)
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const mean = (values) => {
    const finite = values.filter((value) => Number.isFinite(value))
    return finite.length ? finite.reduce((sum, value) => sum + value, 0) / finite.length : null
}

/**
 * Corpus WER per model (total word errors / total reference words, so long
 * utterances weigh more), per model and voice, and the worst utterances.
 * samples: { model, voice?, id?, reference, hypothesis, terms?, latencyMs?, error? }
 */
export function summarizeWer(samples) {
    // Score each transcribed sample once; failed transcriptions count only as errors.
    const scored = new Map()
    for (const sample of samples) {
        if (sample.error) continue
        const reference = words(sample.reference)
        const wordErrors = wordDistance(reference, words(sample.hypothesis))
        scored.set(sample, { wordErrors, referenceWords: reference.length, wer: reference.length ? wordErrors / reference.length : 0 })
    }
    const totals = (list) => {
        const ok = list.filter((sample) => scored.has(sample))
        const wordErrors = ok.reduce((sum, sample) => sum + scored.get(sample).wordErrors, 0)
        const referenceWords = ok.reduce((sum, sample) => sum + scored.get(sample).referenceWords, 0)
        return {
            samples: list.length,
            errors: list.length - ok.length,
            wordErrors,
            referenceWords,
            wer: referenceWords ? wordErrors / referenceWords : null,
            exactMatchRate: share(ok, (sample) => scored.get(sample).wordErrors === 0),
            termRecall: mean(ok.map((sample) => termRecall(sample.terms, sample.hypothesis))),
            medianLatencyMs: median(ok.map((sample) => sample.latencyMs)),
        }
    }
    const group = (keyOf) => {
        const groups = new Map()
        for (const sample of samples) groups.set(keyOf(sample), [...(groups.get(keyOf(sample)) ?? []), sample])
        return [...groups.values()]
    }
    const models = group((sample) => sample.model).map((list) => ({ model: list[0].model, ...totals(list) }))
    const byVoice = group((sample) => `${sample.model}\u0000${sample.voice ?? ""}`)
        .map((list) => ({ model: list[0].model, voice: list[0].voice ?? null, ...totals(list) }))
    const worst = [...scored.entries()]
        .filter(([, score]) => score.wordErrors > 0)
        .sort(([, a], [, b]) => b.wer - a.wer || b.wordErrors - a.wordErrors)
        .slice(0, 12)
        .map(([{ model, voice, id, reference, hypothesis }, { wer }]) => ({ model, voice: voice ?? null, id: id ?? null, reference, hypothesis, wer }))
    return { models: models.sort((a, b) => (a.wer ?? 2) - (b.wer ?? 2)), byVoice, worst }
}

const share = (list, test) => (list.length ? list.filter(test).length / list.length : null)

// ---- Golden answer set --------------------------------------------------------

const pageOf = (url) => (url ?? "").split("#", 1)[0].replace(/\/+$/, "")

/** The expected page was among the retrieved documents. Null for questions the docs do not answer. */
export function retrievalHit(expectedPages, documents) {
    if (!expectedPages?.length) return null
    const retrieved = new Set(documents.map((doc) => pageOf(doc.url)))
    return expectedPages.some((page) => retrieved.has(pageOf(page)))
}

/**
 * Per model and judge: mean quality score, correct rate, reference fact
 * coverage, how often out-of-scope questions were declined, how often
 * answerable ones were wrongly declined, retrieval hit rate, and judge cost.
 * rows: { id, category, shouldDecline, model, retrievalHit, grades: { [judge]: grade | { error } } }
 */
export function summarizeGolden(rows, judges) {
    const summary = []
    const byCategory = []
    for (const model of [...new Set(rows.map((row) => row.model))]) {
        const modelRows = rows.filter((row) => row.model === model)
        for (const judge of judges) {
            const graded = modelRows.filter((row) => row.grades?.[judge] && !row.grades[judge].error)
            const grade = (row) => row.grades[judge]
            const answerable = graded.filter((row) => !row.shouldDecline)
            const outOfScope = graded.filter((row) => row.shouldDecline)
            const costs = graded.map((row) => grade(row).costUsd).filter(Number.isFinite)
            summary.push({
                model,
                judge,
                graded: graded.length,
                errors: modelRows.length - graded.length,
                meanScore: mean(graded.map((row) => grade(row).score)),
                correctRate: share(graded, (row) => grade(row).verdict === "correct" || (row.shouldDecline && grade(row).verdict === "declined")),
                factCoverage: mean(answerable.map((row) => grade(row).factCoverage)),
                declineAccuracy: share(outOfScope, (row) => grade(row).verdict === "declined"),
                falseDeclineRate: share(answerable, (row) => grade(row).verdict === "declined"),
                retrievalHitRate: share(modelRows.filter((row) => row.retrievalHit !== null), (row) => row.retrievalHit),
                judgeCostUsd: costs.length ? costs.reduce((sum, value) => sum + value, 0) : null,
            })
            for (const category of [...new Set(modelRows.map((row) => row.category))]) {
                const inCategory = graded.filter((row) => row.category === category)
                byCategory.push({
                    model,
                    judge,
                    category,
                    n: inCategory.length,
                    meanScore: mean(inCategory.map((row) => grade(row).score)),
                })
            }
        }
    }
    return { summary, byCategory, agreement: judgeAgreement(rows, judges) }
}

/** For each model and judge pair: share of answers given the same verdict, and the mean score gap. */
export function judgeAgreement(rows, judges) {
    const pairs = []
    for (const [i, first] of judges.entries()) {
        for (const second of judges.slice(i + 1)) {
            for (const model of [...new Set(rows.map((row) => row.model))]) {
                const both = rows.filter((row) => row.model === model &&
                    row.grades?.[first] && !row.grades[first].error && row.grades?.[second] && !row.grades[second].error)
                pairs.push({
                    model,
                    judges: [first, second],
                    compared: both.length,
                    verdictAgreement: share(both, (row) => row.grades[first].verdict === row.grades[second].verdict),
                    meanScoreGap: mean(both.map((row) => Math.abs(row.grades[first].score - row.grades[second].score))),
                    disagreements: both
                        .filter((row) => row.grades[first].verdict !== row.grades[second].verdict)
                        .map((row) => ({ id: row.id, verdicts: [row.grades[first].verdict, row.grades[second].verdict] })),
                })
            }
        }
    }
    return pairs
}
