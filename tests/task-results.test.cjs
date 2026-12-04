/* global require, Request */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const contract = load("src/app/lib/task-results.ts")
const store = load("src/app/lib/server/task-results.ts", {
    dependencies: {
        "@elastic/elasticsearch": {},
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

test("the Admin report requires its own password even with demo access bypassed", async () => {
    const password = "a-test-password-only"
    const queries = []
    const route = load("src/app/api/admin/task-results/route.ts", {
        dependencies: {
            "node:crypto": require("node:crypto"),
            "@/app/lib/request-json": requestJson,
            "@/app/lib/server/task-results": { ...store, readTaskReport: async (...args) => { queries.push(args); return { scores: [], results: [] } } },
        },
        env: { DEMO_PASSWORD: password, DEMO_ACCESS_BYPASS: "true" },
    })
    assert.equal((await route.POST(request({ password: "bad", page: 0, mode: "all" }))).status, 401)
    assert.equal((await route.POST(request({ password, page: -1, mode: "all" }))).status, 400)
    assert.equal(queries.length, 0)
    const report = await route.POST(request({ password, page: 0, mode: "voice" }))
    assert.equal(report.status, 200)
    assert.equal(report.headers.get("cache-control"), "private, no-store")
    assert.deepEqual(queries, [["voice", 0]])
    assert.equal(contract.taskResultLabel({ feedback: "yes", escalated: true }), "Escalated")
    assert.equal(contract.taskResultLabel({ feedback: "yes", escalated: false }), "Confirmed resolved")
})
