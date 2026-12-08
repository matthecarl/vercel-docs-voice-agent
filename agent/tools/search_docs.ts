import { defineTool } from "eve/tools"
import { z } from "zod"
import { formatExcerpts } from "../../src/app/lib/docs-instructions"
import { DOCS_GAP_REMINDER } from "../../src/app/lib/outcomes"
import { cachedRetrieveVercelDocs } from "../../src/app/lib/server/retrieval-cache"

// The same hybrid Elasticsearch retrieval that Compare and the voice agent use,
// through the shared Runtime Cache so repeated questions skip Elasticsearch.
// The browser renders sources from this tool's full output; the model sees the
// numbered excerpts it cites as [n], and a reminder to report a docs gap.
export default defineTool({
    description: "Search the Vercel documentation. Returns numbered excerpts with their page URLs; cite them as [n].",
    inputSchema: z.object({
        query: z.string().trim().min(1).max(2000).describe("The person's question, with the earlier topic added for short follow-ups."),
    }),
    label: { start: () => "Searching the Vercel docs" },
    async execute({ query }, ctx) {
        const { index, latencyMs, documents } = await cachedRetrieveVercelDocs(query, { signal: ctx.abortSignal })
        return { query, index, latencyMs, documents }
    },
    toModelOutput(output) {
        return { type: "text", value: `Documentation excerpts retrieved from the ${output.index} index:\n\n${formatExcerpts(output.documents)}\n\n${DOCS_GAP_REMINDER}` }
    },
})
