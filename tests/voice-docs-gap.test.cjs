/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const outcomes = load("src/app/lib/outcomes.ts", { env: {} })
const { voiceAnswerChecks } = load("src/app/lib/voice-docs-gap.ts", { dependencies: { "./outcomes": outcomes } })

// Modules run in a separate VM realm; compare their values as plain JSON.
const plain = (value) => JSON.parse(JSON.stringify(value))
const ready = (item) => item.status === "DONE" && item.title !== "[Transcribing...]"
const user = (itemId, title, status = "DONE") => ({ itemId, type: "MESSAGE", role: "user", title, status })
const reply = (itemId, title, status = "DONE") => ({ itemId, type: "MESSAGE", role: "assistant", title, status })
const search = (count) => ({
    itemId: `search-${count}-${Math.random()}`,
    type: "BREADCRUMB",
    title: "Function result: searchVercelDocs",
    data: { result: { results: Array.from({ length: count }, (_, rank) => ({ rank: rank + 1, title: `Doc ${rank + 1}` })) } },
})

test("a finished voice answer that says the docs miss it is a docs gap, even with results", () => {
    const items = [
        user("q1", "What's Vercel's office address in Tokyo?"),
        { itemId: "call", type: "BREADCRUMB", title: "Function call: searchVercelDocs" },
        search(10),
        reply("a1", "I’m sorry, but I can’t find a Vercel office address in Tokyo in the documentation results I have so far."),
    ]
    assert.deepEqual(plain(voiceAnswerChecks(items, ready)), [{ replyId: "a1", questionId: "q1", unanswered: true }])
})

test("a spoken preamble before the search is not a docs gap; the answer after it is checked on its own", () => {
    const items = [
        user("q1", "Who is the CEO of Vercel?"),
        reply("pre", "I’ll quickly check the Vercel docs for that."),
        search(10),
        reply("a1", "I couldn’t find CEO information in the Vercel docs."),
    ]
    assert.deepEqual(plain(voiceAnswerChecks(items, ready)).map((check) => [check.replyId, check.unanswered]), [["pre", false], ["a1", true]])
})

test("docs count across every search, so a later empty search does not flag a sourced answer", () => {
    const items = [user("q1", "How do I add env vars?"), search(4), search(0), reply("a1", "Add them under Project Settings, Environment Variables.")]
    assert.equal(voiceAnswerChecks(items, ready)[0].unanswered, false)
    const empty = [user("q1", "How do I add env vars?"), search(0), reply("a1", "Add them under Project Settings.")]
    assert.equal(voiceAnswerChecks(empty, ready)[0].unanswered, true, "every search came back empty")
})

test("a greeting with no search is judged on its words only", () => {
    const items = [user("q1", "Hi there"), reply("a1", "Hi! What can I help you with on Vercel today?")]
    assert.equal(voiceAnswerChecks(items, ready)[0].unanswered, false)
})

test("replies wait for their text and their question's transcript", () => {
    const streaming = [user("q1", "Who is the CEO of Vercel?"), search(10), reply("a1", "I couldn’t find", "IN_PROGRESS")]
    assert.deepEqual(plain(voiceAnswerChecks(streaming, ready)), [], "answer still streaming")
    const transcribing = [user("q1", "[Transcribing...]", "IN_PROGRESS"), search(10), reply("a1", "I couldn’t find that in the Vercel docs.")]
    assert.deepEqual(plain(voiceAnswerChecks(transcribing, ready)), [], "question not transcribed yet")
})

test("each reply belongs to the latest caller question before it", () => {
    const items = [
        user("q1", "How do I add env vars?"),
        search(4),
        reply("a1", "Add them under Project Settings."),
        user("q2", "What's Vercel's office address in Tokyo?"),
        search(10),
        reply("a2", "The Vercel docs don't list an office address in Tokyo."),
    ]
    assert.deepEqual(
        plain(voiceAnswerChecks(items, ready)).map((check) => [check.replyId, check.questionId, check.unanswered]),
        [["a1", "q1", false], ["a2", "q2", true]],
    )
})
