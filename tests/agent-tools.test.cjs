/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

function agents(search = async (query) => ({ result: { query } })) {
    const searches = []
    const voiceRoutes = load("src/app/lib/voice-routes.ts")
    const config = load("src/app/agentConfigs/zeitDocs.ts", {
        dependencies: {
            zod: require("zod"),
            "@/app/types": {},
            "@/app/lib/voice-routes": voiceRoutes,
            "./utility": { searchVercelDocsUtil: async (query) => (searches.push(query), search(query)) },
        },
    })
    return { list: config.default, searches, voiceRoutes }
}

test("every voice profile gets the docs search and transfer tools as plain JSON Schema", () => {
    const { list, voiceRoutes } = agents()
    assert.deepEqual(Array.from(list, (agent) => agent.name), Object.keys(voiceRoutes.VOICE_ROUTES))
    for (const agent of list) {
        const [search, transfer] = agent.tools
        assert.equal(search.name, "searchVercelDocs")
        assert.equal(search.parameters.type, "object")
        assert.deepEqual(Array.from(search.parameters.required), ["query"])
        assert.equal(search.parameters.additionalProperties, false)
        assert.equal(search.parameters.$schema, undefined, "providers receive the schema without a $schema key")
        assert.equal(transfer.name, "transferAgents")
        const destinations = Array.from(transfer.parameters.properties.destination_agent.enum)
        assert.ok(!destinations.includes(agent.name), "an agent cannot transfer to itself")
        assert.equal(destinations.length, list.length - 1)
        assert.deepEqual(Array.from(transfer.parameters.required).sort(), ["conversation_context", "destination_agent", "rationale_for_transfer", "user_question"])
    }
})

test("searchVercelDocs validates model arguments before searching", async () => {
    const { list, searches } = agents()
    const run = list[0].toolLogic.searchVercelDocs
    assert.equal((await run({ query: "preview deployments" })).result.query, "preview deployments")
    assert.ok((await run({})).error)
    assert.ok((await run({ query: 42 })).error)
    assert.deepEqual(searches, ["preview deployments"])
})
