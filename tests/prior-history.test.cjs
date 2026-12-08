/* global require, console */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const plain = (value) => JSON.parse(JSON.stringify(value))

// A stand-in for eve's transcriptOf: user text per consumed delivery, completed assistant text.
function transcriptOf(events) {
    return {
        messages: events.flatMap((event) => {
            if (event.type === "delivery.consumed") return [{ role: "user", text: event.data.text }]
            if (event.type === "message.completed") return [{ role: "assistant", text: event.data.text }]
            return []
        }),
    }
}

function fixture(events, { fail = false } = {}) {
    const reads = []
    const history = load("agent/lib/prior-history.ts", {
        dependencies: {
            "eve/client": { transcriptOf },
            "eve/server": {
                sessions: {
                    attach(sessionId) {
                        reads.push(sessionId)
                        return {
                            async *stream() {
                                if (fail) throw new Error("gone")
                                yield* events
                            },
                        }
                    },
                },
            },
        },
        globals: { console: { ...console, warn() {} } },
    })
    return { history, reads }
}

const admitted = (id) => ({ type: "delivery.admitted", data: { principal: { id, type: "user" } } })
const conversation = [
    admitted("zeit-demo"),
    { type: "delivery.consumed", data: { text: "How do I add a cron job?" } },
    { type: "message.completed", data: { text: "Add a crons entry to vercel.json [1]." } },
    { type: "delivery.consumed", data: { text: "What timezone does it use?" } },
]

test("only answered questions carry over, so a failed or retried question is not asked twice", async () => {
    const { history, reads } = fixture(conversation)
    assert.deepEqual(plain(await history.priorHistory("session_01ABC", "zeit-demo")), [
        { role: "user", text: "How do I add a cron job?" },
        { role: "assistant", text: "Add a crons entry to vercel.json [1]." },
    ])
    assert.deepEqual(reads, ["session_01ABC"])
})

test("another principal's session, a malformed id, or an unreadable session seeds nothing", async () => {
    const other = fixture([admitted("someone-else"), ...conversation.slice(1)])
    assert.deepEqual(plain(await other.history.priorHistory("session_01ABC", "zeit-demo")), [])

    const malformed = fixture(conversation)
    assert.deepEqual(plain(await malformed.history.priorHistory("../session", "zeit-demo")), [])
    assert.deepEqual(plain(await malformed.history.priorHistory({ id: "session_01ABC" }, "zeit-demo")), [])
    assert.deepEqual(malformed.reads, [])

    const unreadable = fixture(conversation, { fail: true })
    assert.deepEqual(plain(await unreadable.history.priorHistory("session_01ABC", "zeit-demo")), [])
})
