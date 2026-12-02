/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const routes = load("src/app/lib/voice-routes.ts")
const { default: agents } = load("src/app/agentConfigs/zeitDocs.ts", {
    dependencies: {
        "@/app/lib/voice-routes": routes,
        "./utility": { searchVercelDocsUtil: async () => ({ result: { results: [] } }) },
    },
})
const profiles = Object.keys(routes.VOICE_ROUTES)

test("every realtime voice model can transfer to every other model by voice", () => {
    assert.deepEqual(Array.from(agents, (agent) => agent.name), profiles)
    for (const agent of agents) {
        const others = profiles.filter((name) => name !== agent.name)
        const transfer = agent.tools.find((tool) => tool.name === "transferAgents")
        assert.ok(transfer, `${agent.name} has transferAgents`)
        assert.deepEqual(Array.from(transfer.parameters.properties.destination_agent.enum), others)
        assert.deepEqual(Array.from(agent.downstreamAgents, (downstream) => downstream.name), others)
        assert.ok(agent.tools.some((tool) => tool.name === "searchVercelDocs"), `${agent.name} keeps searchVercelDocs`)
        // Each model knows its own name so the caller hears who picked up.
        assert.ok(agent.instructions.includes(`You are ${routes.VOICE_ROUTES[agent.name].label}`))
        assert.match(agent.instructions, /Never switch on your own initiative/)
        for (const other of others) assert.ok(transfer.description.includes(`- ${other}: `))
    }
})
