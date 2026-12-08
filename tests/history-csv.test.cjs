/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const { toCsv } = load("src/app/lib/client/history.ts", {
    dependencies: { react: { useSyncExternalStore() {} } },
})

test("CSV export keeps formula-shaped text inert while preserving numeric metrics", () => {
    const csv = toCsv([
        { question: "=SUM(1,2)", cost: -1 },
        { question: " +cmd", cost: 0 },
        { question: "\t@danger", cost: 1 },
        { question: "\r\n-42", cost: 2 },
        { question: "ordinary, question", cost: 3 },
    ])
    assert.equal(csv, [
        "question,cost",
        "\"'=SUM(1,2)\",-1",
        "' +cmd,0",
        "'\t@danger,1",
        "\"'\r\n-42\",2",
        "\"ordinary, question\",3",
    ].join("\r\n"))
    assert.equal(toCsv([{ "=formula": "safe" }]), "'=formula\r\nsafe")
})
