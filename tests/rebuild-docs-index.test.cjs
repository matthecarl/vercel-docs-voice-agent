/* global require */
const test = require("node:test")
const assert = require("node:assert/strict")
const crypto = require("node:crypto")
const load = require("./helpers/load-typescript.cjs")

const quiet = { log() {}, error() {}, warn() {} }
const SEP = "\n" + "-".repeat(80) + "\n"
// Values from the loader's sandbox have its prototypes; compare plain copies.
const plain = (value) => JSON.parse(JSON.stringify(value))

function llmsFull(pages) {
    return "# Vercel docs" + pages.map(({ url, title, body }) => `${SEP}title: "${title}"\nsource: ${url}\ndescription: About ${title}${SEP}${body}`).join("")
}
const pageList = (n) => Array.from({ length: n }, (_, i) => ({ url: `https://vercel.com/docs/p${i}`, title: `Page ${i}`, body: `# Page ${i}\n\n## Setup\n\nStep ${i}.` }))

function loadIndexer(fetch) {
    return load("agent/lib/vercel-docs-index.ts", { dependencies: { "node:crypto": crypto }, globals: { console: quiet, fetch } })
}

// An in-memory Elasticsearch with just the calls the indexer makes.
function fakeElasticsearch({ indices = {}, aliases = {}, onRefresh = () => {} } = {}) {
    const state = { indices: { ...indices }, aliases: { ...aliases }, actions: [], deleted: [] }
    const resolve = (name) => (name in state.aliases ? state.aliases[name] : [name])
    const notFound = () => Object.assign(new Error("not found"), { meta: { statusCode: 404 } })
    const es = {
        indices: {
            async exists({ index }) {
                return index in state.indices || index in state.aliases
            },
            async existsAlias({ name, index }) {
                return name in state.aliases && (index === undefined || state.aliases[name].includes(index))
            },
            async getAlias({ name }) {
                return Object.fromEntries(state.aliases[name].map((index) => [index, { aliases: { [name]: {} } }]))
            },
            async create({ index }) {
                if (index in state.indices) throw Object.assign(new Error("exists"), { meta: { body: { error: { type: "resource_already_exists_exception" } } } })
                state.indices[index] = { docs: new Map(), created: Date.now() }
            },
            async refresh({ index }) {
                onRefresh(index, state)
            },
            async delete({ index }) {
                for (const name of [].concat(index)) {
                    if (!(name in state.indices)) throw notFound()
                    delete state.indices[name]
                    state.deleted.push(name)
                }
            },
            async updateAliases({ actions }) {
                state.actions.push(actions)
                for (const action of actions) {
                    if (action.remove_index) {
                        delete state.indices[action.remove_index.index]
                        state.deleted.push(action.remove_index.index)
                    }
                    if (action.remove) state.aliases[action.remove.alias] = state.aliases[action.remove.alias].filter((name) => name !== action.remove.index)
                    // Adding an alias an index already has is a no-op, as in Elasticsearch.
                    if (action.add) state.aliases[action.add.alias] = [...new Set([...(state.aliases[action.add.alias] ?? []), action.add.index])]
                }
            },
        },
        async count({ index }) {
            return { count: resolve(index).reduce((sum, name) => sum + state.indices[name].docs.size, 0) }
        },
        cat: {
            async indices({ index }) {
                const prefix = index.replace(/\*$/, "")
                return Object.entries(state.indices)
                    .filter(([name]) => name.startsWith(prefix))
                    .map(([name, { created }]) => ({ index: name, "creation.date": String(created) }))
            },
        },
        helpers: {
            async bulk({ datasource, onDocument }) {
                let successful = 0
                for (const doc of datasource) {
                    const { index } = onDocument(doc)
                    state.indices[index._index].docs.set(index._id, doc)
                    successful++
                }
                return { successful, failed: 0 }
            },
        },
    }
    return { es, state }
}

const docsIndex = (n, created = Date.now()) => ({ docs: new Map(Array.from({ length: n }, (_, i) => [`d${i}`, {}])), created })

test("pages keep file order, duplicate URLs merge into one page, and frontmatter quotes are stripped", () => {
    const indexer = loadIndexer()
    const text = llmsFull([
        { url: "https://vercel.com/docs/a", title: "A", body: "stub" },
        { url: "https://vercel.com/docs/b", title: "B", body: "bee" },
        { url: "https://vercel.com/docs/a", title: "A", body: "full page" },
    ])
    const pages = plain(indexer.parsePages(text))
    assert.deepEqual(pages.map((page) => page.url), ["https://vercel.com/docs/a", "https://vercel.com/docs/b"])
    assert.equal(pages[0].title, "A")
    assert.equal(pages[0].content, "stub\n\nfull page")
})

test("chunks follow H2-H6 heading paths, ignore headings and blank lines inside code fences, and stay under maxWords", () => {
    const indexer = loadIndexer()
    const page = {
        url: "u",
        title: "Functions",
        content: "# Functions\n\nIntro words here.\n\n## Runtime\n\n```bash\n# not a heading\n\nnpm i\n```\n\n### Limits\n\none two three four\n\nfive six seven eight",
    }
    const chunks = plain(indexer.buildChunks(page, 5))
    assert.deepEqual(chunks.map((chunk) => chunk.path), [[], ["Runtime"], ["Runtime", "Limits"], ["Runtime", "Limits"]])
    assert.match(chunks[1].text, /# not a heading\n\nnpm i/)
    assert.equal(chunks[2].text, "one two three four")
    assert.equal(indexer.renderChunk(page, chunks[2]), "Functions > Runtime > Limits\n\none two three four")
})

test("a build index is named for the UTC start time under the alias's build prefix", () => {
    const indexer = loadIndexer()
    assert.equal(indexer.buildIndexName("vercel-docs", new Date("2026-12-07T08:00:05.123Z")), "vercel-docs-build-20261207-080005")
})

test("promotion moves the alias in one call and keeps the previous index listed for rollback", async () => {
    const indexer = loadIndexer()
    const { es, state } = fakeElasticsearch({
        indices: { "vercel-docs-build-1": docsIndex(100), "vercel-docs-build-2": docsIndex(98) },
        aliases: { "vercel-docs": ["vercel-docs-build-1"] },
    })
    const promoted = plain(await indexer.promoteBuild(es, { alias: "vercel-docs", index: "vercel-docs-build-2", expectedPages: 98 }))
    assert.deepEqual(promoted, { index: "vercel-docs-build-2", pages: 98, previous: ["vercel-docs-build-1"], replacedIndex: false })
    assert.deepEqual(plain(state.actions), [[{ remove: { index: "vercel-docs-build-1", alias: "vercel-docs" } }, { add: { index: "vercel-docs-build-2", alias: "vercel-docs" } }]])
    assert.deepEqual(state.aliases["vercel-docs"], ["vercel-docs-build-2"])
    assert.deepEqual(state.deleted, [])
})

test("promotion refuses a build with missing pages, one much smaller than the live index, and a non-build index", async () => {
    const indexer = loadIndexer()
    const { es, state } = fakeElasticsearch({
        indices: { "vercel-docs-build-1": docsIndex(100), "vercel-docs-build-2": docsIndex(80), "vercel-docs-v2": docsIndex(80) },
        aliases: { "vercel-docs": ["vercel-docs-build-1"] },
    })
    const refused = (options) => assert.rejects(indexer.promoteBuild(es, { alias: "vercel-docs", ...options }), (error) => error instanceof indexer.PromotionRefused)
    await refused({ index: "vercel-docs-build-2", expectedPages: 81 })
    await refused({ index: "vercel-docs-build-2", expectedPages: 80 })
    await refused({ index: "vercel-docs-v2", expectedPages: 80 })
    assert.deepEqual(state.actions, [])
})

test("a concrete index under the alias name is replaced only with replaceIndex, in the same atomic call", async () => {
    const indexer = loadIndexer()
    const { es, state } = fakeElasticsearch({ indices: { "vercel-docs": docsIndex(100), "vercel-docs-build-1": docsIndex(100) } })
    await assert.rejects(indexer.promoteBuild(es, { alias: "vercel-docs", index: "vercel-docs-build-1", expectedPages: 100 }), /concrete index/)
    assert.ok("vercel-docs" in state.indices)

    const promoted = await indexer.promoteBuild(es, { alias: "vercel-docs", index: "vercel-docs-build-1", expectedPages: 100, replaceIndex: true })
    assert.equal(promoted.replacedIndex, true)
    assert.deepEqual(plain(state.actions), [[{ remove_index: { index: "vercel-docs" } }, { add: { index: "vercel-docs-build-1", alias: "vercel-docs" } }]])
    assert.deepEqual(state.aliases["vercel-docs"], ["vercel-docs-build-1"])
})

test("cleanup deletes only old, unkept build indices, never other vercel-docs indices", async () => {
    const indexer = loadIndexer()
    const now = new Date("2026-12-08T00:00:00Z")
    const day = 24 * 60 * 60 * 1000
    const { es, state } = fakeElasticsearch({
        indices: {
            "vercel-docs-build-old": docsIndex(1, now - 3 * day),
            "vercel-docs-build-previous": docsIndex(1, now - 7 * day),
            "vercel-docs-build-current": docsIndex(1, now - 1000),
            "vercel-docs-build-other-run": docsIndex(1, now - 1000),
            "vercel-docs-context-cache": docsIndex(1, now - 30 * day),
            "vercel-docs-v2": docsIndex(1, now - 30 * day),
        },
    })
    const deleted = await indexer.deleteOldBuilds(es, { alias: "vercel-docs", keep: ["vercel-docs-build-current", "vercel-docs-build-previous"], now })
    assert.deepEqual(plain(deleted), ["vercel-docs-build-old"])
    assert.deepEqual(Object.keys(state.indices).sort(), ["vercel-docs-build-current", "vercel-docs-build-other-run", "vercel-docs-build-previous", "vercel-docs-context-cache", "vercel-docs-v2"])
})

test("discarding a build refuses the index the alias points at and any non-build index", async () => {
    const indexer = loadIndexer()
    const { es, state } = fakeElasticsearch({ indices: { "vercel-docs-build-1": docsIndex(1), "vercel-docs-build-2": docsIndex(1) }, aliases: { "vercel-docs": ["vercel-docs-build-1"] } })
    await assert.rejects(indexer.discardBuild(es, { alias: "vercel-docs", index: "vercel-docs-build-1" }), /points at it/)
    await assert.rejects(indexer.discardBuild(es, { alias: "vercel-docs", index: "vercel-docs-context-cache" }), /not a vercel-docs-build-/)
    assert.equal(await indexer.discardBuild(es, { alias: "vercel-docs", index: "vercel-docs-build-2" }), true)
    assert.equal(await indexer.discardBuild(es, { alias: "vercel-docs", index: "vercel-docs-build-2" }), false)
    assert.deepEqual(state.deleted, ["vercel-docs-build-2"])
})

// The workflow body and steps run here as plain async functions, in the order Workflow would.
function loadWorkflow({ es, texts }) {
    class FatalError extends Error {}
    const downloads = []
    const fetch = async (url) => {
        downloads.push(url)
        const text = texts[Math.min(downloads.length, texts.length) - 1]
        return { ok: true, status: 200, text: async () => text }
    }
    const workflow = load("agent/lib/rebuild-docs-index.ts", {
        globals: { console: quiet },
        dependencies: {
            "eve/workflow": { FatalError, getWorkflowMetadata: () => ({ workflowStartedAt: new Date("2026-12-07T08:00:00Z") }) },
            "../../src/app/lib/server/elasticsearch": { capstoneClient: () => es },
            "./vercel-docs-index": loadIndexer(fetch),
        },
    })
    return { workflow, FatalError, downloads }
}

test("a rebuild writes every page in batches into a new index, then moves the alias to it", async () => {
    const { es, state } = fakeElasticsearch({
        indices: { "vercel-docs-build-20261130-080000": docsIndex(240, Date.now() - 8 * 24 * 60 * 60 * 1000) },
        aliases: { "vercel-docs": ["vercel-docs-build-20261130-080000"] },
    })
    const text = llmsFull(pageList(250))
    const { workflow, downloads } = loadWorkflow({ es, texts: [text] })
    const result = plain(await workflow.rebuildDocsIndex())

    assert.equal(workflow.PAGES_PER_BATCH, 100)
    // One download to count pages, then one per batch of 100.
    assert.equal(downloads.length, 4)
    assert.deepEqual(result, {
        index: "vercel-docs-build-20261207-080000",
        pages: 250,
        previous: ["vercel-docs-build-20261130-080000"],
        replacedIndex: false,
        chunks: 250,
        deleted: [],
    })
    assert.deepEqual(state.aliases["vercel-docs"], ["vercel-docs-build-20261207-080000"])
    const doc = state.indices["vercel-docs-build-20261207-080000"].docs.get("https://vercel.com/docs/p7")
    assert.deepEqual(plain(doc.content_semantic), ["Page 7 > Setup\nAbout Page 7\n\nStep 7."])
    // The previous build stays for rollback; it is the one kept beside the new index.
    assert.ok("vercel-docs-build-20261130-080000" in state.indices)
})

test("a rebuild stops, deletes its build index, and leaves the alias alone when llms-full.txt changes mid-run", async () => {
    const { es, state } = fakeElasticsearch({ indices: { "vercel-docs-build-1": docsIndex(250) }, aliases: { "vercel-docs": ["vercel-docs-build-1"] } })
    const { workflow, FatalError } = loadWorkflow({ es, texts: [llmsFull(pageList(250)), llmsFull(pageList(250)), llmsFull(pageList(251))] })
    await assert.rejects(workflow.rebuildDocsIndex(), (error) => error instanceof FatalError && /changed during the rebuild/.test(error.message))
    assert.deepEqual(state.aliases["vercel-docs"], ["vercel-docs-build-1"])
    assert.deepEqual(state.deleted, ["vercel-docs-build-20261207-080000"])
    assert.deepEqual(state.actions, [])
})

test("a rebuild refuses to start while the alias name is still a concrete index", async () => {
    const { es, state } = fakeElasticsearch({ indices: { "vercel-docs": docsIndex(250) } })
    const { workflow, FatalError, downloads } = loadWorkflow({ es, texts: [llmsFull(pageList(250))] })
    await assert.rejects(workflow.rebuildDocsIndex(), (error) => error instanceof FatalError && /--replace-index/.test(error.message))
    assert.equal(downloads.length, 0)
    assert.deepEqual(Object.keys(state.indices), ["vercel-docs"])
})

test("a promote replayed after its swap already landed still keeps the previous build for rollback", async () => {
    const previousBuild = "vercel-docs-build-20261130-080000"
    const newBuild = "vercel-docs-build-20261207-080000"
    const { es, state } = fakeElasticsearch({
        indices: { [previousBuild]: docsIndex(250, Date.now() - 8 * 24 * 60 * 60 * 1000) },
        aliases: { "vercel-docs": [previousBuild] },
        // Promote starts with a refresh. Move the alias first, as a first attempt whose swap
        // landed but whose step result was lost would have, so this call is the retry.
        onRefresh: (index, current) => {
            if (index === newBuild) current.aliases["vercel-docs"] = [newBuild]
        },
    })
    const { workflow } = loadWorkflow({ es, texts: [llmsFull(pageList(250))] })
    const result = plain(await workflow.rebuildDocsIndex())

    assert.deepEqual(state.aliases["vercel-docs"], [newBuild])
    assert.deepEqual(result.previous, [previousBuild])
    assert.deepEqual(result.deleted, [])
    assert.ok(previousBuild in state.indices, "the rollback index survives cleanup")
})

test("a refused promotion is fatal, so Workflow does not retry a check that cannot pass", async () => {
    const { es, state } = fakeElasticsearch({ indices: { "vercel-docs-build-1": docsIndex(1000) }, aliases: { "vercel-docs": ["vercel-docs-build-1"] } })
    const { workflow, FatalError } = loadWorkflow({ es, texts: [llmsFull(pageList(250))] })
    await assert.rejects(workflow.rebuildDocsIndex(), (error) => error instanceof FatalError && /under 90%/.test(error.message))
    assert.deepEqual(state.aliases["vercel-docs"], ["vercel-docs-build-1"])
    assert.deepEqual(state.deleted, ["vercel-docs-build-20261207-080000"])
})

test("the schedule starts the rebuild workflow on production only, since previews share the cluster", async () => {
    const rebuildDocsIndex = async () => {}
    for (const [env, starts] of [[{ VERCEL_ENV: "production" }, 1], [{ VERCEL_ENV: "preview" }, 0], [{}, 0]]) {
        const started = []
        const waited = []
        const schedule = load("agent/schedules/rebuild-docs-index.ts", {
            env,
            globals: { console: quiet },
            dependencies: {
                "eve/schedules": { defineSchedule: (definition) => definition },
                "eve/workflow/api": { start: async (workflow, args) => (started.push({ workflow, args }), { runId: "wrun_1" }) },
                "../lib/rebuild-docs-index": { rebuildDocsIndex },
            },
        }).default
        assert.equal(schedule.cron, "0 8 * * 1")
        await schedule.run({ waitUntil: (promise) => waited.push(promise) })
        await Promise.all(waited)
        assert.equal(started.length, starts)
        if (starts) assert.equal(started[0].workflow, rebuildDocsIndex)
    }
})
