// Builds the vercel-docs Elasticsearch index from Vercel's llms-full.txt. Shared by the weekly
// rebuild workflow (agent/lib/rebuild-docs-index.ts) and scripts/vercel-docs-index.mjs, which
// imports this file directly, so it uses only syntax Node can strip types from.
//
// A rebuild never writes to the index the app reads. It writes a new <alias>-build-<timestamp>
// index, checks it, and then moves the alias to it in one atomic _aliases call.
import { createHash } from "node:crypto"
import type { Client, estypes } from "@elastic/elasticsearch"

export const SOURCE_URL = "https://vercel.com/docs/llms-full.txt"
export const DEFAULT_ALIAS = "vercel-docs"
export const DEFAULT_INFERENCE_ID = ".jina-embeddings-v5-text-small"
export const DEFAULT_MAX_WORDS = 200
// A new index this much smaller than the one it replaces is not promoted: a truncated download
// or a parser break would otherwise silently drop pages from search.
export const MIN_SIZE_RATIO = 0.9
// Build indices younger than this are never cleaned up, so a run that overlaps another does not
// delete the index the other is still writing.
export const CLEANUP_MIN_AGE_MS = 24 * 60 * 60 * 1000

// Each page starts with a frontmatter block fenced by two lines of 80 dashes.
const SEPARATOR = "\n" + "-".repeat(80) + "\n"
// Bump to regenerate every cached context sentence after changing contextPrompt.
const CONTEXT_PROMPT_VERSION = 1
const CONTEXT_CONCURRENCY = 4

export type Page = { url: string; title: string; description?: string; content: string }
export type Chunk = { path: string[]; text: string; context?: string }
export type PagePlan = { page: Page; chunks: Chunk[] }
export type PageDoc = Page & { content_semantic: string[]; chunks_sha256: string }

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")
export const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length

/** Downloads llms-full.txt with its SHA-256, so later batches can check they read the same version. */
export async function downloadSource(signal?: AbortSignal) {
    // Without this header vercel.com answers 413 CONTENT_TOO_LARGE for the 13 MB file.
    const response = await fetch(SOURCE_URL, { headers: { Accept: "text/markdown" }, signal })
    if (!response.ok) throw new Error(`Download failed: ${response.status}`)
    const text = await response.text()
    return { text, sha256: sha256(text) }
}

/** Splits llms-full.txt into pages, in file order. */
export function parsePages(text: string): Page[] {
    const parts = text.split(SEPARATOR)
    // parts = [preamble, frontmatter1, body1, frontmatter2, body2, ...]
    // A few URLs appear twice (a short stub and the full page). The URL is the document id, so
    // merge them; otherwise one copy is silently overwritten.
    const pages = new Map<string, Page>()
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
function splitSections(content: string) {
    const sections: { path: string[]; paragraphs: string[] }[] = []
    const path: string[] = []
    let paragraphs: string[] = []
    let lines: string[] = []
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
function splitLongParagraph(paragraph: string, maxWords: number) {
    if (wordCount(paragraph) <= maxWords * 2) return [paragraph]
    const pieces: string[] = []
    let lines: string[] = []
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

/** Packs each section's paragraphs into chunks of up to maxWords. Chunks never span sections. */
export function buildChunks(page: Page, maxWords: number): Chunk[] {
    const chunks: Chunk[] = []
    for (const { path, paragraphs } of splitSections(page.content)) {
        let parts: string[] = []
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

/** The text that gets embedded: heading path, page description, optional context sentence, chunk. */
export function renderChunk(page: Page, chunk: Chunk) {
    const header = [[page.title, ...chunk.path].join(" > ")]
    if (page.description) header.push(page.description)
    if (chunk.context) header.push(chunk.context)
    return `${header.join("\n")}\n\n${chunk.text}`
}

/** The documents to index, one per page, each with its rendered chunks. */
export function pageDocs(plan: PagePlan[]): PageDoc[] {
    return plan.map(({ page, chunks }) => {
        const contentSemantic = chunks.map((chunk) => renderChunk(page, chunk))
        // Hash what gets embedded, so a changed context sentence or chunker is visible per page.
        return { ...page, content_semantic: contentSemantic, chunks_sha256: sha256(JSON.stringify(contentSemantic)) }
    })
}

function contextPrompt(page: Page, chunk: Chunk) {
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
const contextKey = (page: Page, chunk: Chunk, contextId: string) =>
    sha256(JSON.stringify([CONTEXT_PROMPT_VERSION, contextId, page.title, page.description, chunk.path, chunk.text]))

/** Sets chunk.context on every chunk, from the cache index where possible and the LLM otherwise. */
export async function addContext(client: Client, plan: PagePlan[], { cacheIndex, contextId, prune }: { cacheIndex: string; contextId: string; prune: boolean }) {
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

    const sentences = new Map<string, string>()
    for (let i = 0; i < keys.length; i += 1000) {
        const { docs } = await client.mget<{ sentence: string }>({ index: cacheIndex, ids: keys.slice(i, i + 1000), _source: ["sentence"] })
        for (const doc of docs) if ("found" in doc && doc.found && doc._source) sentences.set(doc._id, doc._source.sentence)
    }

    const todo = [...new Map(items.filter((item) => !sentences.has(item.key)).map((item) => [item.key, item])).values()]
    const fresh: { key: string; url: string; sentence: string }[] = []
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
            if (errors.length) console.error(`context cache: ${errors.length} writes failed`, errors[0].index?.error?.reason)
        } catch (error) {
            // This run still uses the sentences; only the cache misses them next time.
            console.error(`context cache: ${batch.length} writes failed`, (error as Error).message)
        }
    }
    const worker = async () => {
        while (next < todo.length) {
            const { page, chunk, key } = todo[next++]
            try {
                const response = await client.transport.request<{ completion?: { result?: string }[] }>({
                    method: "POST",
                    path: `/_inference/completion/${contextId}`,
                    body: { input: contextPrompt(page, chunk) },
                })
                const sentence = response.completion?.[0]?.result?.trim()
                if (!sentence) throw new Error("empty completion")
                sentences.set(key, sentence)
                fresh.push({ key, url: page.url, sentence })
            } catch (error) {
                // The chunk is indexed without context; the next run retries it.
                failed++
                console.error("context failed", page.url, chunk.path.join(" > "), (error as Error).message)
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
        const stale: string[] = []
        for await (const result of client.helpers.scrollSearch({ index: cacheIndex, size: 5000, _source: false, query: { match_all: {} } })) {
            for (const hit of result.body.hits.hits) if (hit._id && !used.has(hit._id)) stale.push(hit._id)
        }
        for (let i = 0; i < stale.length; i += 1000) {
            await client.bulk({ operations: stale.slice(i, i + 1000).map((id) => ({ delete: { _index: cacheIndex, _id: id } })) })
        }
        pruned = stale.length
    }
    return { chunks: items.length, cached: items.length - todo.length, generated: todo.length - failed, failed, pruned }
}

const buildPrefix = (alias: string) => `${alias}-build-`

/** The index one rebuild writes, named for when the rebuild started (UTC), such as vercel-docs-build-20261208-090000. */
export function buildIndexName(alias: string, startedAt: Date) {
    const stamp = startedAt.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)
    return `${buildPrefix(alias)}${stamp}`
}

export function indexMappings(inferenceId: string): estypes.MappingTypeMapping {
    return {
        properties: {
            url: { type: "keyword" },
            title: { type: "text", fields: { keyword: { type: "keyword" } } },
            description: { type: "text" },
            // BM25 only. No copy_to: with strategy none, the whole page would become one truncated chunk.
            content: { type: "text", analyzer: "english" },
            // Holds our own chunks; each array item is embedded as one chunk. The client's type
            // wants max_chunk_size, which strategy none doesn't take.
            content_semantic: { type: "semantic_text", inference_id: inferenceId, chunking_settings: { strategy: "none" } as estypes.MappingChunkingSettings },
            chunks_sha256: { type: "keyword" },
        },
    }
}

const errorType = (error: unknown) => (error as { meta?: { body?: { error?: { type?: string } } } })?.meta?.body?.error?.type

/** Creates a build index. Creating one that already exists is fine, so a retried step can run it again. */
export async function createBuildIndex(client: Client, index: string, inferenceId: string) {
    try {
        await client.indices.create({ index, mappings: indexMappings(inferenceId) })
    } catch (error) {
        if (errorType(error) !== "resource_already_exists_exception") throw error
    }
}

/** Bulk-writes page documents, keyed by URL, so writing the same batch twice gives the same index. */
export async function writePages(client: Client, index: string, docs: PageDoc[]) {
    const dropped: string[] = []
    const result = await client.helpers.bulk<PageDoc>({
        datasource: docs,
        onDocument: (doc) => ({ index: { _index: index, _id: doc.url } }),
        flushBytes: 500_000,
        concurrency: 2,
        retries: 2,
        onDrop: (drop) => {
            dropped.push(drop.document.url)
            console.error("dropped", drop.document.url, drop.error?.reason ?? drop.error)
        },
    })
    return { successful: result.successful, failed: result.failed, dropped }
}

export type AliasState = { kind: "missing" } | { kind: "index" } | { kind: "alias"; indices: string[] }

/** What the name the app reads currently is: nothing, a concrete index, or an alias over some indices. */
export async function aliasState(client: Client, alias: string): Promise<AliasState> {
    if (await client.indices.existsAlias({ name: alias })) {
        return { kind: "alias", indices: Object.keys(await client.indices.getAlias({ name: alias })) }
    }
    return (await client.indices.exists({ index: alias })) ? { kind: "index" } : { kind: "missing" }
}

export class PromotionRefused extends Error {}

/**
 * Checks a finished build and moves the alias to it in one atomic _aliases call. Refuses when
 * the build is missing pages or is much smaller than the index it replaces. When the alias name
 * is still a concrete index, only replaceIndex lets the same call delete that index.
 */
export async function promoteBuild(client: Client, { alias, index, expectedPages, replaceIndex = false }: { alias: string; index: string; expectedPages: number; replaceIndex?: boolean }) {
    if (!index.startsWith(buildPrefix(alias))) throw new PromotionRefused(`${index} is not a ${buildPrefix(alias)}* build index`)
    await client.indices.refresh({ index })
    const { count } = await client.count({ index })
    if (count !== expectedPages) throw new PromotionRefused(`${index} holds ${count} pages, expected ${expectedPages}`)

    const state = await aliasState(client, alias)
    if (state.kind === "index" && !replaceIndex) {
        throw new PromotionRefused(
            `${alias} is a concrete index, not an alias. Migrate once with: node --env-file=.env.local scripts/vercel-docs-index.mjs index --replace-index`,
        )
    }
    if (state.kind !== "missing") {
        const { count: previousCount } = await client.count({ index: alias })
        if (count < previousCount * MIN_SIZE_RATIO) {
            throw new PromotionRefused(`${index} holds ${count} pages, under ${MIN_SIZE_RATIO * 100}% of the ${previousCount} in ${alias}`)
        }
    }
    const previous = state.kind === "alias" ? state.indices.filter((name) => name !== index) : []
    await client.indices.updateAliases({
        actions: [
            ...(state.kind === "index" ? [{ remove_index: { index: alias } }] : []),
            ...previous.map((name) => ({ remove: { index: name, alias } })),
            { add: { index, alias } },
        ],
    })
    return { index, pages: count, previous, replacedIndex: state.kind === "index" }
}

/**
 * Deletes old build indices: never the ones in keep, never one younger than minAgeMs, and never
 * an index outside the <alias>-build- prefix.
 */
export async function deleteOldBuilds(client: Client, { alias, keep, now, minAgeMs = CLEANUP_MIN_AGE_MS }: { alias: string; keep: string[]; now: Date; minAgeMs?: number }) {
    const rows = await client.cat.indices({ index: `${buildPrefix(alias)}*`, h: "index,creation.date", format: "json" })
    const stale = (rows as { index?: string; "creation.date"?: string }[])
        .filter((row) => row.index?.startsWith(buildPrefix(alias)) && !keep.includes(row.index))
        .filter((row) => now.getTime() - Number(row["creation.date"]) >= minAgeMs)
        .map((row) => row.index as string)
    if (stale.length) await client.indices.delete({ index: stale })
    return stale
}

/** Deletes one unfinished build index; refuses any other name, and the index the alias points at. */
export async function discardBuild(client: Client, { alias, index }: { alias: string; index: string }) {
    if (!index.startsWith(buildPrefix(alias))) throw new Error(`Refusing to delete ${index}: not a ${buildPrefix(alias)}* build index`)
    if (!(await client.indices.exists({ index }))) return false
    if (await client.indices.existsAlias({ name: alias, index })) throw new Error(`Refusing to delete ${index}: ${alias} points at it`)
    await client.indices.delete({ index })
    return true
}
