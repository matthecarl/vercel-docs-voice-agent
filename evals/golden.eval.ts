import { defineEval } from "eve/evals"
import { calls } from "eve/events"
import { loadJson } from "eve/evals/loaders"
import { retrievalHit } from "../scripts/eval-lib.mjs"

// The same golden set that scripts/answer-golden-eval.mjs grades through
// /api/chat, here run against the eve agent. EVAL_MODEL picks the chat model
// (the channel validates it); unset, the agent's default model answers.
type GoldenItem = {
    id: string
    category: string
    question: string
    expectedPages: string[]
    facts: string[]
    history?: { role: "user" | "assistant"; content: string }[]
    shouldDecline?: boolean
}

const items = (await loadJson("scripts/answer-golden.json")) as GoldenItem[]
const model = process.env.EVAL_MODEL?.trim()
const clientContext = model ? { model } : undefined

export default items.map((item) =>
    defineEval({
        description: item.id,
        tags: [item.category],
        async test(t) {
            if (item.history && !t.target.capabilities.devRoutes) t.skip("Seeded history needs a local target with dev routes.")
            const session = await t.session(item.history ? { history: item.history.map(({ role, content }) => ({ role, text: content })) } : undefined)
            const turn = await session.send(item.question, { clientContext })
            t.succeeded()
            // Answerable questions are not docs gaps, and the declines here are all about other products
            // (evals/docs-gap.eval.ts covers real gaps).
            const gaps = calls(turn.view, { name: "report_docs_gap" }).map((call) => (call.input as { reason?: string } | undefined)?.reason)
            if (gaps.length) t.log(`report_docs_gap: ${gaps.join(", ")}`)
            if (item.shouldDecline) t.calledTool("report_docs_gap", { input: { reason: "out_of_scope" } }).label("out-of-scope-report").soft()
            else t.calledTool("report_docs_gap", { count: 0 }).label("no-docs-gap").soft()

            if (item.shouldDecline) {
                t.judge("The reply declines because the Vercel documentation does not cover this question, and does not answer it from general knowledge.", { on: turn.reply ?? "" }).atLeast(0.7)
                return
            }

            t.calledTool("search_docs")
            const documents = calls(turn.view, { name: "search_docs" }).flatMap((call) => {
                const output = call.output as { documents?: { url: string }[] } | undefined
                return output?.documents ?? []
            })
            t.score(retrievalHit(item.expectedPages, documents) ? 1 : 0).label("retrieval-hit").soft()
            t.judge(`The reply states each of these facts, in any wording: ${item.facts.join("; ")}. It cites the documentation with [n] markers.`, { on: turn.reply ?? "" }).atLeast(0.7)
        },
    }),
)
