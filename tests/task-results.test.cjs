/* global require, Request */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const contract = load("src/app/lib/task-results.ts")
const store = load("src/app/lib/server/task-results.ts", {
    dependencies: {
        "./elasticsearch": load("src/app/lib/server/elasticsearch.ts", { dependencies: { "@elastic/elasticsearch": {} } }),
        "zod": require("zod"),
        "@/app/lib/task-results": contract,
    },
})
const requestJson = load("src/app/lib/request-json.ts")
const sample = {
    taskId: "c4cf8fe8-82da-4432-9e39-e727fdc07426", revision: 1, mode: "voice", model: "openai/gpt-realtime-2.1",
    models: ["openai/gpt-realtime-2.1"], costUsd: null, costStatus: "unavailable", feedback: null,
    escalated: false, elapsedMs: null, turns: 1,
}

function request(body) {
    return new Request("https://zeit.example/api/task-results", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    })
}

test("the intake records started tasks without accepting conversation text or invented zero costs", async () => {
    const saved = []
    const route = load("src/app/api/task-results/route.ts", {
        dependencies: {
            "@/app/lib/request-json": requestJson,
            "@/app/lib/server/task-results": { ...store, saveTaskResult: async (task) => saved.push(task) },
        },
    })
    assert.equal((await route.POST(request(sample))).status, 204)
    assert.equal(saved[0].costUsd, null)
    assert.equal(saved[0].feedback, null)
    assert.equal((await route.POST(request({ ...sample, transcript: "private" }))).status, 400)
    assert.equal((await route.POST(request({ ...sample, costUsd: 0 }))).status, 400)
    assert.equal((await route.POST(request({ ...sample, turns: 0 }))).status, 400)
    assert.equal(saved.length, 1)
})

