#!/usr/bin/env node
// Index Vercel's llms-full.txt into Elasticsearch for hybrid (BM25 + semantic) search.
//
//   node scripts/vercel-docs-index.mjs dry-run
//   node --env-file=.env scripts/vercel-docs-index.mjs index [--index vercel-docs] [--limit 25] [--context]
//   node --env-file=.env scripts/vercel-docs-index.mjs search "how do preview env vars work"
//   node scripts/vercel-docs-index.mjs purge-cache [--index vercel-docs] [--vercel-project NAME]
//
// The script splits each page into chunks itself and prefixes every chunk with the page
// title, its heading path and the page description. With --context, an LLM also writes one
// sentence placing each chunk within its page. Those sentences are cached per chunk in
// --cache-index, so later runs only call the LLM for chunks whose text or page metadata
// changed.
//
// Needs ELASTICSEARCH_CAPSTONE_URL and ELASTICSEARCH_CAPSTONE_API_KEY, a key with
// create_index, write and read on the target and cache indices.
//
// The app caches search results in the Vercel Runtime Cache, tagged with the index name
// (src/app/lib/server/retrieval-cache.ts). When an index run adds, updates or deletes pages,
// the script deletes that tag with the Vercel CLI so the next search reads the new index.
// That needs the vercel CLI, logged in, with this folder linked to the project (or
// --vercel-project). Pass --skip-cache-purge to leave the cache alone.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { parseArgs } from "node:util"
import { Client } from "@elastic/elasticsearch"

const SOURCE_URL = "https://vercel.com/docs/llms-full.txt"
// Each page starts with a frontmatter block fenced by two lines of 80 dashes.
const SEPARATOR = "\n" + "-".repeat(80) + "\n"
// Bump to regenerate every cached context sentence after changing contextPrompt.
const CONTEXT_PROMPT_VERSION = 1
const CONTEXT_CONCURRENCY = 4

const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
        index: { type: "string", default: "vercel-docs" },
        limit: { type: "string" },
        "inference-id": { type: "string", default: ".jina-embeddings-v5-text-small" },
        "max-words": { type: "string", default: "200" },
        context: { type: "boolean", default: false },
        "context-id": { type: "string", default: ".anthropic-claude-5.5-haiku-completion" },
        "cache-index": { type: "string", default: "vercel-docs-context-cache" },
        "skip-cache-purge": { type: "boolean", default: false },
        "vercel-project": { type: "string" },
    },
})
const [command, query] = positionals

const sha256 = (text) => createHash("sha256").update(text).digest("hex")
const wordCount = (text) => text.split(/\s+/).filter(Boolean).length

function getClient() {
    const node = process.env.ELASTICSEARCH_CAPSTONE_URL
    const apiKey = process.env.ELASTICSEARCH_CAPSTONE_API_KEY
    if (!node || !apiKey) throw new Error("Set ELASTICSEARCH_CAPSTONE_URL and ELASTICSEARCH_CAPSTONE_API_KEY")
    // Inference runs during bulk indexing, so allow slow batches.
    return new Client({ node, auth: { apiKey }, requestTimeout: 120000 })
}

async function downloadPages() {
    // Without this header vercel.com answers 413 CONTENT_TOO_LARGE for the 13 MB file.
    const response = await fetch(SOURCE_URL, { headers: { Accept: "text/markdown" } })
    if (!response.ok) throw new Error(`Download failed: ${response.status}`)
    const parts = (await response.text()).split(SEPARATOR)
    // parts = [preamble, frontmatter1, body1, frontmatter2, body2, ...]
    // A few URLs appear twice (a short stub and the full page). The URL is the document id, so
    // merge them; otherwise one copy is silently overwritten and re-embedded on every run.
    const pages = new Map()
    for (let i = 1; i + 1 < parts.length; i += 2) {
        const meta = Object.fromEntries(
            [...parts[i].matchAll(/^(\w+): (.*)$/gm)].map(([, key, value]) => [key, value.trim().replace(/^"|"$/g, "")]),
        )
        const content = parts[i + 1].trim()
        const seen = pages.get(meta.source)
        if (seen) seen.content += `\n\n${content}`
        else pages.set(meta.source, { url: meta.source, title: meta.title, description: meta.description, content })
    }
    return [...pages.values()]
}

// Split a page into sections at H2-H6 headings, each with its heading path and its
// paragraphs. Blank lines inside code blocks do not end a paragraph.
function splitSections(content) {
    const sections = []
    const path = []
    let paragraphs = []
    let lines = []
    // The open fence's marker. A fence closes only on a bare marker at least as long, so a
    // ```bash block quoted inside a ````text block does not end it early.
    let fence = ""
    const endParagraph = () => {
        if (lines.length) paragraphs.push(lines.join("\n"))
        lines = []
    }
    const endSection = () => {
        endParagraph()
        if (paragraphs.length) sections.push({ path: [...path], paragraphs })
        paragraphs = []
    }
    for (const line of content.split("\n")) {
        const marker = line.trimStart().match(/^(`{3,}|~{3,})(.*)$/)
        if (marker && !fence) fence = marker[1]
        else if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = ""
        const inCode = Boolean(fence)
        const heading = !inCode && line.match(/^(#{1,6})\s+(.*)/)
        if (heading) {
            endSection()
            // The H1 repeats the page title, so only H2 and below form the path; an H1 resets it.
            path.splice(Math.max(heading[1].length - 2, 0))
            if (heading[1].length > 1) path.push(heading[2].trim())
        } else if (!inCode && !line.trim()) {
            endParagraph()
        } else {
            lines.push(line)
        }
    }
    endSection()
    return sections
}

// Cut a paragraph that is far over the limit, usually a long code block, at line breaks.
function splitLongParagraph(paragraph, maxWords) {
    if (wordCount(paragraph) <= maxWords * 2) return [paragraph]
    const pieces = []
    let lines = []
    let words = 0
    for (const line of paragraph.split("\n")) {
        const n = wordCount(line)
        if (words && words + n > maxWords) {
            pieces.push(lines.join("\n"))
            lines = []
            words = 0
        }
        lines.push(line)
        words += n
    }
    if (lines.length) pieces.push(lines.join("\n"))
    return pieces
}

// Pack each section's paragraphs into chunks of up to maxWords. Chunks never span sections.
function buildChunks(page, maxWords) {
    const chunks = []
    for (const { path, paragraphs } of splitSections(page.content)) {
        let parts = []
        let words = 0
        const emit = () => {
            if (parts.length) chunks.push({ path, text: parts.join("\n\n") })
            parts = []
            words = 0
        }
        for (const paragraph of paragraphs.flatMap((p) => splitLongParagraph(p, maxWords))) {
            const n = wordCount(paragraph)
            if (words && words + n > maxWords) emit()
            parts.push(paragraph)
            words += n
        }
        emit()
    }
    return chunks.length ? chunks : [{ path: [], text: page.description || page.title }]
}

// The text that gets embedded: heading path, page description, optional context sentence, chunk.
function renderChunk(page, chunk) {
    const header = [[page.title, ...chunk.path].join(" > ")]
    if (page.description) header.push(page.description)
    if (chunk.context) header.push(chunk.context)
    return `${header.join("\n")}\n\n${chunk.text}`
}

function contextPrompt(page, chunk) {
    return `<page title="${page.title}">
${page.content.slice(0, 40000)}
</page>

Here is one chunk from that page, under the section "${[page.title, ...chunk.path].join(" > ")}":
<chunk>
${chunk.text}
</chunk>

Write one sentence of at most 40 words that places this chunk within the page, to improve search retrieval of the chunk. Name the product or feature and what the chunk covers. Do not add facts that are not in the chunk. Reply with the sentence only.`
}

// A cached sentence is reused only if everything that shaped it is unchanged.
const contextKey = (page, chunk, contextId) =>
    sha256(JSON.stringify([CONTEXT_PROMPT_VERSION, contextId, page.title, page.description, chunk.path, chunk.text]))

// Set chunk.context on every chunk, from the cache where possible and the LLM otherwise.
async function addContext(client, plan, { cacheIndex, contextId, prune }) {
    if (!(await client.indices.exists({ index: cacheIndex }))) {
        await client.indices.create({
            index: cacheIndex,
            mappings: {
                properties: {
                    sentence: { type: "text", index: false },
                    url: { type: "keyword" },
                    created: { type: "date" },
                },
            },
        })
    }
    const items = plan.flatMap(({ page, chunks }) => chunks.map((chunk) => ({ page, chunk, key: contextKey(page, chunk, contextId) })))
    const keys = [...new Set(items.map((item) => item.key))]

    const sentences = new Map()
    for (let i = 0; i < keys.length; i += 1000) {
        const { docs } = await client.mget({ index: cacheIndex, ids: keys.slice(i, i + 1000), _source: ["sentence"] })
        for (const doc of docs) if (doc.found) sentences.set(doc._id, doc._source.sentence)
    }

    const todo = [...new Map(items.filter((item) => !sentences.has(item.key)).map((item) => [item.key, item])).values()]
    const fresh = []
    let next = 0
    let failed = 0
    // Save as we go so an interrupted run keeps the sentences it already paid for.
    const flush = async () => {
        const batch = fresh.splice(0)
        if (!batch.length) return
        const created = new Date().toISOString()
        try {
            const response = await client.bulk({
                operations: batch.flatMap(({ key, url, sentence }) => [{ index: { _index: cacheIndex, _id: key } }, { sentence, url, created }]),
            })
            const errors = response.items.filter((item) => item.index?.error)
            if (errors.length) console.error(`context cache: ${errors.length} writes failed`, errors[0].index.error.reason)
        } catch (error) {
            // This run still uses the sentences; only the cache misses them next time.
            console.error(`context cache: ${batch.length} writes failed`, error.message)
        }
    }
    const worker = async () => {
        while (next < todo.length) {
            const { page, chunk, key } = todo[next++]
            try {
                const response = await client.transport.request({
                    method: "POST",
                    path: `/_inference/completion/${contextId}`,
                    body: { input: contextPrompt(page, chunk) },
                })
                const sentence = response.completion?.[0]?.result?.trim()
                if (!sentence) throw new Error("empty completion")
                sentences.set(key, sentence)
                fresh.push({ key, url: page.url, sentence })
            } catch (error) {
                // The chunk is indexed without context; its page hash differs, so the next run retries it.
                failed++
                console.error("context failed", page.url, chunk.path.join(" > "), error.message)
            }
            if (fresh.length >= 100) await flush()
        }
    }
    await Promise.all(Array.from({ length: CONTEXT_CONCURRENCY }, worker))
    await flush()
    for (const { chunk, key } of items) chunk.context = sentences.get(key)

    // Drop sentences for chunks that no longer exist, but only after a full load.
    let pruned = 0
    if (prune) {
        const used = new Set(keys)
        const stale = []
        for await (const result of client.helpers.scrollSearch({ index: cacheIndex, size: 5000, _source: false, query: { match_all: {} } })) {
            for (const hit of result.body.hits.hits) if (!used.has(hit._id)) stale.push(hit._id)
        }
        for (let i = 0; i < stale.length; i += 1000) {
            await client.bulk({ operations: stale.slice(i, i + 1000).map((id) => ({ delete: { _index: cacheIndex, _id: id } })) })
        }
        pruned = stale.length
    }
    return { chunks: items.length, cached: items.length - todo.length, generated: todo.length - failed, failed, pruned }
}

async function ensureIndex(client, index, inferenceId) {
    if (await client.indices.exists({ index })) {
        const mapping = Object.values(await client.indices.getMapping({ index }))[0]
        const strategy = mapping.mappings.properties?.content_semantic?.chunking_settings?.strategy
        if (strategy !== "none") {
            throw new Error(`${index} lets Elasticsearch chunk (strategy ${strategy}); index into a new name such as ${index}-v2`)
        }
        return
    }
    await client.indices.create({
        index,
        mappings: {
            properties: {
                url: { type: "keyword" },
                title: { type: "text", fields: { keyword: { type: "keyword" } } },
                description: { type: "text" },
                // BM25 only. No copy_to: with strategy none, the whole page would become one truncated chunk.
                content: { type: "text", analyzer: "english" },
                // Holds the script's own chunks; each array item is embedded as one chunk.
                content_semantic: { type: "semantic_text", inference_id: inferenceId, chunking_settings: { strategy: "none" } },
                chunks_sha256: { type: "keyword" },
            },
        },
    })
    console.log(`created index ${index} (inference_id ${inferenceId})`)
}

async function indexPages({ index, inferenceId, limit, maxWords, context, contextId, cacheIndex }) {
    const client = getClient()
    let pages = await downloadPages()
    if (limit) pages = pages.slice(0, limit)
    await ensureIndex(client, index, inferenceId)

    const plan = pages.map((page) => ({ page, chunks: buildChunks(page, maxWords) }))
    if (context) {
        const stats = await addContext(client, plan, { cacheIndex, contextId, prune: !limit })
        console.log(
            `context: chunks ${stats.chunks} | from cache ${stats.cached} | generated ${stats.generated} | failed ${stats.failed} | pruned ${stats.pruned}`,
        )
    }
    const docs = plan.map(({ page, chunks }) => {
        const contentSemantic = chunks.map((chunk) => renderChunk(page, chunk))
        // Hash what gets embedded, so a new context sentence or chunker change also re-embeds the page.
        return { ...page, content_semantic: contentSemantic, chunks_sha256: sha256(JSON.stringify(contentSemantic)) }
    })

    // 2,091 pages fits under the default 10,000 result window.
    const existing = await client.search({ index, size: 10000, _source: ["chunks_sha256"], query: { match_all: {} } })
    const hashes = new Map(existing.hits.hits.map((hit) => [hit._id, hit._source.chunks_sha256]))
    const changed = docs.filter((doc) => hashes.get(doc.url) !== doc.chunks_sha256)

    const result = await client.helpers.bulk({
        datasource: changed,
        onDocument: (doc) => ({ index: { _index: index, _id: doc.url } }),
        flushBytes: 500_000,
        concurrency: 2,
        retries: 2,
        onDrop: (drop) => console.error("dropped", drop.document.url, drop.error?.reason ?? drop.error),
    })

    // Only prune pages Vercel removed when the whole file was loaded.
    let deleted = 0
    if (!limit) {
        const current = new Set(docs.map((doc) => doc.url))
        const stale = [...hashes.keys()].filter((id) => !current.has(id))
        if (stale.length) {
            await client.bulk({ operations: stale.map((id) => ({ delete: { _index: index, _id: id } })) })
            deleted = stale.length
        }
    }
    await client.indices.refresh({ index })
    const { count } = await client.count({ index })
    console.log(
        `pages ${docs.length} | unchanged ${docs.length - changed.length} | indexed ${result.successful} | failed ${result.failed} | deleted ${deleted} | index count ${count}`,
    )
    return { changed: result.successful + deleted }
}

// Delete the app's cached search results for this index on the deployed project. Deleting
// rather than invalidating guarantees a miss: a stale entry has nothing to revalidate it.
function purgeSearchCache(index, project) {
    const args = ["cache", "dangerously-delete", "--tag", index, "--yes", ...(project ? ["--project", project] : [])]
    try {
        execFileSync("vercel", args, { stdio: "inherit" })
        console.log(`deleted cached search results tagged ${index}`)
    } catch (error) {
        console.error(`could not delete cached search results (${error.code ?? `exit ${error.status}`}). Run: vercel ${args.join(" ")}`)
        process.exitCode = 1
    }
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
    const { changed } = await indexPages({
        index: values.index,
        inferenceId: values["inference-id"],
        limit: values.limit ? Number(values.limit) : undefined,
        maxWords,
        context: values.context,
        contextId: values["context-id"],
        cacheIndex: values["cache-index"],
    })
    if (!changed) console.log("no pages changed; cached search results stay valid")
    else if (values["skip-cache-purge"]) console.log(`--skip-cache-purge: cached results tagged ${values.index} may be stale for up to an hour`)
    else purgeSearchCache(values.index, values["vercel-project"])
} else if (command === "purge-cache") {
    purgeSearchCache(values.index, values["vercel-project"])
} else if (command === "search") {
    await search(values.index, query)
} else {
    console.error('Usage: vercel-docs-index.mjs dry-run | index [--limit N] [--context] [--skip-cache-purge] | purge-cache | search "<query>"')
    process.exit(1)
}
