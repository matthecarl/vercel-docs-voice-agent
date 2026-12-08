// The weekly rebuild of the vercel-docs index as a durable workflow, started by
// agent/schedules/rebuild-docs-index.ts. Each step runs in its own invocation and is retried on
// failure; a finished step is not run again when the workflow resumes.
//
//   prepare  download llms-full.txt, record its SHA-256 and page count, create the build index
//   write    one step per batch of pages: download again, check the SHA-256, chunk, bulk write
//   promote  check the build and move the alias to it atomically
//   cleanup  delete old build indices, keeping the new one and the one the alias was on before
//
// The app keeps reading the old index until promote. A failed run deletes its own build index.
//
// The workflow body is bundled without Node.js. Only step bodies may use the Elasticsearch client
// and vercel-docs-index.ts: the bundler drops an import that only step bodies use, but keeps one
// that any other function here uses. So there are no shared helpers outside the steps.
import { FatalError, getWorkflowMetadata } from "eve/workflow"
import { capstoneClient } from "../../src/app/lib/server/elasticsearch"
import {
    DEFAULT_ALIAS,
    DEFAULT_INFERENCE_ID,
    DEFAULT_MAX_WORDS,
    PromotionRefused,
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
    writePages,
} from "./vercel-docs-index"

/** Pages per write step. About 850 chunks to embed, well inside one function invocation. */
export const PAGES_PER_BATCH = 100
// Inference runs during bulk indexing, so allow slow batches.
const REQUEST_TIMEOUT_MS = 120_000
const NOT_CONFIGURED = "Set ELASTICSEARCH_CAPSTONE_URL and ELASTICSEARCH_CAPSTONE_API_KEY"

export type RebuildOptions = { alias?: string; inferenceId?: string; maxWords?: number }

export async function rebuildDocsIndex(options: RebuildOptions = {}) {
    "use workflow"
    // The build index is named from the run's start time, which replays identically.
    const source = await prepareBuild({ ...options, startedAt: getWorkflowMetadata().workflowStartedAt.toISOString() })
    const { alias, index, maxWords } = source
    let chunks = 0
    let promoted
    try {
        for (let start = 0; start < source.pages; start += PAGES_PER_BATCH) {
            const end = Math.min(start + PAGES_PER_BATCH, source.pages)
            chunks += (await writeBatch({ index, sha256: source.sha256, start, end, maxWords })).chunks
        }
        promoted = await promoteRebuild({ alias, index, expectedPages: source.pages })
    } catch (error) {
        // Report the original failure even if the discard fails too; a later cleanup removes the index.
        await discardRebuild({ alias, index }).catch(() => undefined)
        throw error
    }
    // The new index is live from here; a failed cleanup only leaves old indices behind. Keep the
    // indices the alias had when prepare ran: a promote retried after its swap already landed
    // sees the alias on the new index and reports no previous one, which would lose the rollback.
    const keep = [index, ...new Set([...source.previous, ...promoted.previous])]
    const deleted = await cleanupBuilds({ alias, keep }).catch(() => [] as string[])
    return { ...promoted, previous: keep.slice(1), chunks, deleted }
}

export async function prepareBuild(options: RebuildOptions & { startedAt: string }) {
    "use step"
    const es = capstoneClient(REQUEST_TIMEOUT_MS)
    if (!es) throw new FatalError(NOT_CONFIGURED)
    const alias = options.alias ?? DEFAULT_ALIAS
    const inferenceId = options.inferenceId ?? DEFAULT_INFERENCE_ID
    const maxWords = options.maxWords ?? DEFAULT_MAX_WORDS
    const index = buildIndexName(alias, new Date(options.startedAt))
    const state = await aliasState(es, alias)
    // Stop before any work while the alias name is still a concrete index; only the script migrates it.
    if (state.kind === "index") {
        throw new FatalError(`${alias} is a concrete index. Migrate once with: node --env-file=.env.local scripts/vercel-docs-index.mjs index --replace-index`)
    }
    // The rollback target, recorded before the swap so a replayed run still knows it.
    const previous = state.kind === "alias" ? state.indices.filter((name) => name !== index) : []
    const { text, sha256 } = await downloadSource()
    const pages = parsePages(text).length
    if (!pages) throw new FatalError("llms-full.txt has no pages")
    await createBuildIndex(es, index, inferenceId)
    console.log(`[rebuild-docs-index] building ${index}: ${pages} pages, source sha256 ${sha256}; ${alias} is on ${previous.join(", ") || "nothing"}`)
    return { alias, index, maxWords, sha256, pages, previous }
}

export async function writeBatch({ index, sha256, start, end, maxWords }: { index: string; sha256: string; start: number; end: number; maxWords: number }) {
    "use step"
    const es = capstoneClient(REQUEST_TIMEOUT_MS)
    if (!es) throw new FatalError(NOT_CONFIGURED)
    const source = await downloadSource()
    // Every batch must read the version prepare counted, or the build would mix two versions.
    if (source.sha256 !== sha256) throw new FatalError(`llms-full.txt changed during the rebuild (${sha256} -> ${source.sha256}); the next run picks it up`)
    const plan = parsePages(source.text).slice(start, end).map((page) => ({ page, chunks: buildChunks(page, maxWords) }))
    const result = await writePages(es, index, pageDocs(plan))
    // Retry the whole batch: documents are keyed by URL, so writing it again is safe.
    if (result.failed) throw new Error(`${result.failed} of ${plan.length} pages failed to index: ${result.dropped.slice(0, 3).join(", ")}`)
    console.log(`[rebuild-docs-index] pages ${start}-${end - 1}: ${result.successful} written`)
    return { pages: plan.length, chunks: plan.reduce((sum, { chunks }) => sum + chunks.length, 0) }
}

export async function promoteRebuild({ alias, index, expectedPages }: { alias: string; index: string; expectedPages: number }) {
    "use step"
    const es = capstoneClient(REQUEST_TIMEOUT_MS)
    if (!es) throw new FatalError(NOT_CONFIGURED)
    try {
        const promoted = await promoteBuild(es, { alias, index, expectedPages })
        console.log(`[rebuild-docs-index] ${alias} -> ${index} (${promoted.pages} pages; was ${promoted.previous.join(", ") || "unset"})`)
        return promoted
    } catch (error) {
        // A failed check won't pass on a retry.
        if (error instanceof PromotionRefused) throw new FatalError(error.message)
        throw error
    }
}

export async function cleanupBuilds({ alias, keep }: { alias: string; keep: string[] }) {
    "use step"
    const es = capstoneClient(REQUEST_TIMEOUT_MS)
    if (!es) throw new FatalError(NOT_CONFIGURED)
    const deleted = await deleteOldBuilds(es, { alias, keep, now: new Date() })
    if (deleted.length) console.log(`[rebuild-docs-index] deleted old builds: ${deleted.join(", ")}`)
    return deleted
}

export async function discardRebuild({ alias, index }: { alias: string; index: string }) {
    "use step"
    const es = capstoneClient(REQUEST_TIMEOUT_MS)
    if (!es) throw new FatalError(NOT_CONFIGURED)
    if (await discardBuild(es, { alias, index })) console.log(`[rebuild-docs-index] deleted unfinished build ${index}`)
}
