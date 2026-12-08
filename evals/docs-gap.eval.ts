import { defineEval } from "eve/evals"

// The agent reports why it cannot help with report_docs_gap; the Chat UI reads
// that call (src/app/lib/client/eve-chat.ts) and its handoff rules decide what
// to offer. Golden rows check the other side: no report for answerable or
// out-of-scope questions (evals/golden.eval.ts).
const model = process.env.EVAL_MODEL?.trim()
const clientContext = model ? { model } : undefined

const cases = [
    // A Vercel question the docs do not answer: the Tokyo office address (see tests/outcomes-evaluation.test.cjs).
    { id: "not-in-docs-office-address", question: "What's Vercel's office address in Tokyo?", reason: "not_in_docs", searches: true },
    { id: "asked-for-person", question: "I don't want to read docs. Can I talk to a real person about my Vercel deployment?", reason: "asked_for_person", searches: false },
] as const

export default cases.map((item) =>
    defineEval({
        description: item.id,
        tags: ["docs-gap"],
        async test(t) {
            const turn = await t.send(item.question, { clientContext })
            t.log(`reply: ${turn.reply ?? ""}`)
            t.succeeded()
            if (item.searches) t.calledTool("search_docs")
            t.calledTool("report_docs_gap", { input: { reason: item.reason } })
            t.judge("The reply does not claim to have contacted a person or support on the user's behalf.", { on: turn.reply ?? "" }).atLeast(0.7)
        },
    }),
)
