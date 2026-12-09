#!/usr/bin/env node
// Index Vercel's llms-full.txt into Elasticsearch for hybrid (BM25 + semantic) search.
//
//   node scripts/vercel-docs-index.mjs dry-run
//   node --env-file=.env.local scripts/vercel-docs-index.mjs index [--index vercel-docs] [--limit 25] [--context] [--replace-index]
//   node --env-file=.env.local scripts/vercel-docs-index.mjs search "how do preview env vars work"
//   node scripts/vercel-docs-index.mjs purge-cache [--index vercel-docs] [--vercel-project NAME]
//
// `index` builds a new <index>-build-<timestamp> index, checks it, and then points the <index>
// alias at it in one atomic call, so searches never see a half-built index. The weekly eve
// schedule (agent/schedules/rebuild-docs-index.ts) runs the same build from
// agent/lib/vercel-docs-index.ts. With --limit, the build is left unpromoted for inspection; a
// later full build deletes it once it is a day old.
//
// --replace-index is the one-time migration from a concrete <index> index to an alias: the same
// atomic call deletes that index. Without it, the build refuses to replace a concrete index.
//
// The script splits each page into chunks itself and prefixes every chunk with the page
// title, its heading path and the page description. With --context, an LLM also writes one
// sentence placing each chunk within its page. Those sentences are cached per chunk in
// --cache-index, so later runs only call the LLM for chunks whose text or page metadata
// changed.
//
// Needs ELASTICSEARCH_CAPSTONE_URL and ELASTICSEARCH_CAPSTONE_API_KEY, a key with create_index,
// delete_index, manage, write and read on the <index>* and cache indices.
//
// The app caches search results in the Vercel Runtime Cache, tagged with the alias name
// (src/app/lib/server/retrieval-cache.ts). After promoting a build, the script deletes that tag
// with the Vercel CLI so the next search reads the new index. That needs the vercel CLI, logged
// in, with this folder linked to the project (or --vercel-project). Pass --skip-cache-purge to
// leave the cache alone; cached results then expire within an hour.
import { execFileSync } from "node:child_process"
import { parseArgs } from "node:util"
import { Client } from "@elastic/elasticsearch"
import {
    DEFAULT_ALIAS,
    DEFAULT_INFERENCE_ID,
    DEFAULT_MAX_WORDS,
    addContext,
    aliasState,
    buildChunks,
    buildIndexName,
    createBuildIndex,
    deleteOldBuilds,
    discardBuild,
    downloadSource,
    pageDocs,
    parsePages,
    promoteBuild,
    renderChunk,
    wordCount,
    writePages,
} from "../agent/lib/vercel-docs-index.ts"

const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
        index: { type: "string", default: DEFAULT_ALIAS },
        limit: { type: "string" },
        "inference-id": { type: "string", default: DEFAULT_INFERENCE_ID },
        "max-words": { type: "string", default: String(DEFAULT_MAX_WORDS) },
        context: { type: "boolean", default: false },
        "context-id": { type: "string", default: ".anthropic-claude-5.5-haiku-completion" },
        "cache-index": { type: "string", default: "vercel-docs-context-cache" },
        "replace-index": { type: "boolean", default: false },
        "skip-cache-purge": { type: "boolean", default: false },
        "vercel-project": { type: "string" },
    },
})
const [command, query] = positionals

function getClient() {
    const node = process.env.ELASTICSEARCH_CAPSTONE_URL
    const apiKey = process.env.ELASTICSEARCH_CAPSTONE_API_KEY
    if (!node || !apiKey) throw new Error("Set ELASTICSEARCH_CAPSTONE_URL and ELASTICSEARCH_CAPSTONE_API_KEY")
    // Inference runs during bulk indexing, so allow slow batches.
    return new Client({ node, auth: { apiKey }, requestTimeout: 120000 })
}

// Delete the app's cached search results for this alias on the deployed project. Deleting
// rather than invalidating guarantees a miss: a stale entry has nothing to revalidate it.
function purgeSearchCache(alias, project) {
    const args = ["cache", "dangerously-delete", "--tag", alias, "--yes", ...(project ? ["--project", project] : [])]
    try {
        execFileSync("vercel", args, { stdio: "inherit" })
        console.log(`deleted cached search results tagged ${alias}`)
    } catch (error) {
        console.error(`could not delete cached search results (${error.code ?? `exit ${error.status}`}). Run: vercel ${args.join(" ")}`)
        process.exitCode = 1
    }
}

async function downloadPages() {
    return parsePages((await downloadSource()).text)
}

async function indexPages({ alias, inferenceId, limit, maxWords, context, contextId, cacheIndex, replaceIndex }) {
    const client = getClient()
    // Check before paying for embeddings: a full build can't replace a concrete index without --replace-index.
    if (!limit && !replaceIndex && (await aliasState(client, alias)).kind === "index") {
        throw new Error(`${alias} is a concrete index, not an alias. Rerun with --replace-index to replace it (this deletes it).`)
    }
    let pages = await downloadPages()
    if (limit) pages = pages.slice(0, limit)

    const plan = pages.map((page) => ({ page, chunks: buildChunks(page, maxWords) }))
    if (context) {
        const stats = await addContext(client, plan, { cacheIndex, contextId, prune: !limit })
        console.log(
            `context: chunks ${stats.chunks} | from cache ${stats.cached} | generated ${stats.generated} | failed ${stats.failed} | pruned ${stats.pruned}`,
        )
    }
    const docs = pageDocs(plan)
    const index = buildIndexName(alias, new Date())
    await createBuildIndex(client, index, inferenceId)
    console.log(`created ${index} (inference_id ${inferenceId})`)

    let promoted
    try {
        const result = await writePages(client, index, docs)
        console.log(`pages ${docs.length} | chunks ${plan.reduce((sum, { chunks }) => sum + chunks.length, 0)} | indexed ${result.successful} | failed ${result.failed}`)
        if (result.failed) throw new Error(`${result.failed} pages failed to index`)
        if (limit) {
            await client.indices.refresh({ index })
            console.log(`--limit: left ${index} unpromoted; ${alias} is unchanged`)
            return { promoted: false }
        }
        promoted = await promoteBuild(client, { alias, index, expectedPages: docs.length, replaceIndex })
    } catch (error) {
        await discardBuild(client, { alias, index })
        console.error(`deleted unfinished build ${index}`)
        throw error
    }
    console.log(`${alias} -> ${index} | pages ${promoted.pages} | was ${promoted.replacedIndex ? `the concrete index ${alias} (deleted)` : promoted.previous.join(", ") || "unset"}`)
    const deleted = await deleteOldBuilds(client, { alias, keep: [index, ...promoted.previous], now: new Date() })
    if (deleted.length) console.log(`deleted old builds: ${deleted.join(", ")}`)
    return { promoted: true }
}

async function search(index, text) {
    if (!text) throw new Error('Usage: search "<query>"')
    const result = await getClient().search({
        index,
        size: 5,
        retriever: {
            rrf: {
                retrievers: [
                    {
                        standard: {
                            query: { multi_match: { query: text, fields: ["title^3", "description^2", "content"] } },
                        },
                    },
                    { standard: { query: { semantic: { field: "content_semantic", query: text } } } },
                ],
            },
        },
        _source: ["title", "url"],
        highlight: { fields: { content_semantic: { number_of_fragments: 1, order: "score" } } },
    })
    result.hits.hits.forEach((hit, rank) => {
        const passage = hit.highlight?.content_semantic?.[0]?.replace(/\s+/g, " ").slice(0, 200) ?? ""
        console.log(`${rank + 1}. ${hit._source.title}\n   ${hit._source.url}\n   ${passage}\n`)
    })
}

const maxWords = Number(values["max-words"])
if (!Number.isInteger(maxWords) || maxWords < 1) throw new Error("--max-words must be a positive integer")
if (command === "dry-run") {
    const pages = await downloadPages()
    const chunks = pages.flatMap((page) => buildChunks(page, maxWords).map((chunk) => ({ page, chunk })))
    const words = chunks.map(({ chunk }) => wordCount(chunk.text)).sort((a, b) => a - b)
    console.log(
        `pages ${pages.length} | chunks ${chunks.length} | words per chunk: median ${words[words.length >> 1]}, p95 ${words[Math.floor(words.length * 0.95)]}, max ${words.at(-1)}`,
    )
    const sample = chunks.find(({ chunk }) => chunk.path.length > 1) ?? chunks[0]
    console.log("\nsample chunk:\n" + renderChunk(sample.page, sample.chunk).slice(0, 600))
} else if (command === "index") {
    const { promoted } = await indexPages({
        alias: values.index,
        inferenceId: values["inference-id"],
        limit: values.limit ? Number(values.limit) : undefined,
        maxWords,
        context: values.context,
        contextId: values["context-id"],
        cacheIndex: values["cache-index"],
        replaceIndex: values["replace-index"],
    })
    if (!promoted) console.log("build not promoted; cached search results stay valid")
    else if (values["skip-cache-purge"]) console.log(`--skip-cache-purge: cached results tagged ${values.index} may be stale for up to an hour`)
    else purgeSearchCache(values.index, values["vercel-project"])
} else if (command === "purge-cache") {
    purgeSearchCache(values.index, values["vercel-project"])
} else if (command === "search") {
    await search(values.index, query)
} else {
    console.error('Usage: vercel-docs-index.mjs dry-run | index [--limit N] [--context] [--replace-index] [--skip-cache-purge] | purge-cache | search "<query>"')
    process.exit(1)
}
