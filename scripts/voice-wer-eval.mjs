#!/usr/bin/env node
import { readFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { publishEvalMetrics } from "./publish-eval-metrics.mjs"

const { values, positionals } = parseArgs({ allowPositionals: true, options: { "metrics-url": { type: "string" } } })
if (positionals.length !== 1) {
    throw new Error("Usage: node scripts/voice-wer-eval.mjs <labeled-transcripts.json> [--metrics-url <app-url>]")
}

// Compare Unicode words case-insensitively and ignore punctuation. Use the same normalization for both sides.
const words = (text) => text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu) ?? []
function wordDistance(reference, hypothesis) {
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

const samples = JSON.parse(await readFile(positionals[0], "utf8"))
if (!Array.isArray(samples) || !samples.length) throw new Error("Provide an array of labeled transcripts.")
const totals = new Map()
for (const [i, sample] of samples.entries()) {
    if (typeof sample?.model !== "string" || !sample.model || typeof sample.reference !== "string" || typeof sample.hypothesis !== "string") {
        throw new Error(`Sample ${i + 1} requires model, reference, and hypothesis strings.`)
    }
    const reference = words(sample.reference)
    if (!reference.length) throw new Error(`Sample ${i + 1} needs a nonempty reference transcript.`)
    const total = totals.get(sample.model) ?? { kind: "stt_eval", model: sample.model, wordErrors: 0, referenceWords: 0 }
    total.wordErrors += wordDistance(reference, words(sample.hypothesis))
    total.referenceWords += reference.length
    totals.set(sample.model, total)
}
const events = [...totals.values()]
console.table(events.map(({ model, wordErrors, referenceWords }) =>
    ({ model, wordErrors, referenceWords, wer: wordErrors / referenceWords })))
if (values["metrics-url"]) await publishEvalMetrics(values["metrics-url"], events)
