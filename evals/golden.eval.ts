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
