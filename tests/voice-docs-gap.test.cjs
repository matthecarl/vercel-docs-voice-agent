/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const outcomes = load("src/app/lib/outcomes.ts", { dependencies: { zod: require("zod") } })
const { voiceAnswerChecks, voiceDocsGaps, voiceGapSignals } = load("src/app/lib/voice-docs-gap.ts", { dependencies: { "./outcomes": outcomes } })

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

const gapReport = (itemId, reason) => ({ itemId, type: "BREADCRUMB", title: "Function result: report_docs_gap", data: { recorded: true, reason } })

test("the voice model's report_docs_gap result belongs to the latest transcribed caller question", () => {
    const items = [
        user("q1", "How do I add env vars?"),
        search(4),
        reply("a1", "Add them under Project Settings."),
        user("q2", "What's Vercel's office address in Tokyo?"),
        search(10),
        gapReport("g1", "not_in_docs"),
        reply("a2", "That isn't something I can find."),
        user("q3", "Can I just talk to someone?"),
        gapReport("g2", "asked_for_person"),
        gapReport("g3", "escalate_now"),
        user("q4", "How do I set up a Netlify redirect?"),
        gapReport("g4", "out_of_scope"),
    ]
    assert.deepEqual(plain(voiceDocsGaps(items, ready)), [
        { reportId: "g1", questionId: "q2", reason: "not_in_docs" },
        { reportId: "g2", questionId: "q3", reason: "asked_for_person" },
        { reportId: "g4", questionId: "q4", reason: "out_of_scope" },
    ])
})

test("a report waits for its question's transcript, and one before any question is ignored", () => {
    assert.deepEqual(plain(voiceDocsGaps([gapReport("g0", "not_in_docs")], ready)), [])
    const transcribing = [user("q1", "[Transcribing...]", "IN_PROGRESS"), gapReport("g1", "not_in_docs")]
    assert.deepEqual(plain(voiceDocsGaps(transcribing, ready)), [])
})

// Run voiceGapSignals the way RealtimeView's effect does: one call per transcript update.
function signalsOver(snapshots) {
    let ledger = null
    return snapshots.map((items) => {
        const result = voiceGapSignals(items, ready, ledger)
        ledger = result.ledger
        return plain(result.signals)
    })
}

test("a late transcription makes the report and the reply eligible together; out_of_scope still wins over the wording", () => {
    const pending = [user("q1", "[Transcribing...]", "IN_PROGRESS"), gapReport("g1", "out_of_scope"), reply("a1", "The Vercel docs don't cover Netlify redirects.")]
    const transcribed = [user("q1", "How do I set up a Netlify redirect?"), gapReport("g1", "out_of_scope"), reply("a1", "The Vercel docs don't cover Netlify redirects.")]
    assert.deepEqual(signalsOver([[], pending, transcribed]), [[], [], []])
})

test("a not_in_docs report and a matching reply count the question once", () => {
    const items = [user("q1", "What's Vercel's office address in Tokyo?"), search(10), gapReport("g1", "not_in_docs"), reply("a1", "The Vercel docs don't list an office address in Tokyo.")]
    assert.deepEqual(signalsOver([[], items]), [[], [{ questionId: "q1", reason: "unknown_answer" }]])
})

test("without a report the reply's wording decides, and a person request is offered on its own", () => {
    const fallback = [user("q1", "Who is the CEO of Vercel?"), search(10), reply("a1", "I couldn’t find CEO information in the Vercel docs.")]
    assert.deepEqual(signalsOver([[], fallback]), [[], [{ questionId: "q1", reason: "unknown_answer" }]])
    const person = [user("q1", "Can I talk to someone?"), gapReport("g1", "asked_for_person"), reply("a1", "Sure, select Talk to a person below.")]
    assert.deepEqual(signalsOver([[], person]), [[], [{ questionId: "q1", reason: "asked_for_person" }]])
})

test("what was on screen when the view mounted is not offered again", () => {
    const items = [user("q1", "What's Vercel's office address in Tokyo?"), gapReport("g1", "not_in_docs"), reply("a1", "The docs don't list it.")]
    assert.deepEqual(signalsOver([items, items]), [[], []])
})
