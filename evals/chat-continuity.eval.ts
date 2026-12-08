import { defineEval } from "eve/evals"
import { equals } from "eve/evals/expect"

// Chat continues in a new session after a failed model call ended the old one, and
// retries a question with another model in a new session. The channel seeds that session
// with the old one's answered questions (agent/lib/prior-history.ts). This checks the
// seeded history eve recorded, so it holds whether or not the model calls succeed.
const model = process.env.EVAL_MODEL?.trim()

type HistoryEntry = { role: string; text?: string }

export default defineEval({
    description: "A continued session starts from the earlier session's answered questions only",
    tags: ["continuity"],
    async test(t) {
        if (!t.target.capabilities.devRoutes) t.skip("Seeding the earlier session needs a local target with dev routes.")
        const earlier = await t.session({
            history: [
                { role: "user", text: "How do I add a cron job on Vercel?" },
                { role: "assistant", text: "Add a crons entry to vercel.json with a path and a schedule [1]." },
            ],
        })
        await earlier.send("What timezone does it run in?", { clientContext: model ? { model } : undefined })

        const continued = await t.send("Which plans include cron jobs?", { clientContext: { ...(model && { model }), continueFrom: earlier.id } })
        const consumed = continued.events.find((event) => event.type === "delivery.consumed")
        const history = ((consumed?.data as { history?: HistoryEntry[] } | undefined)?.history ?? []).map(({ role, text }) => ({ role, text }))
        t.log(`seeded history: ${JSON.stringify(history)}`)

        await t.require(history.slice(0, 2), equals([
            { role: "user", text: "How do I add a cron job on Vercel?" },
            { role: "assistant", text: "Add a crons entry to vercel.json with a path and a schedule [1]." },
        ]))
        // The follow-up carries over only if it was answered: no question without its answer.
        t.check(history.every((entry, index) => entry.role !== "user" || history[index + 1]?.role === "assistant"), equals(true))
        await t.require(continued.sessionId === earlier.id, equals(false))
    },
})
