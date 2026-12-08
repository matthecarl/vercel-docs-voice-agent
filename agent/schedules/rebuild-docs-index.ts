import { defineSchedule } from "eve/schedules"
import { start } from "eve/workflow/api"
import { rebuildDocsIndex } from "../lib/rebuild-docs-index"

// Rebuild the vercel-docs index from llms-full.txt every Monday at 08:00 UTC. The work runs as a
// workflow (agent/lib/rebuild-docs-index.ts) so each batch is retried on its own; this handler
// only starts it. On Vercel it runs as an `eve.`-prefixed Vercel schedule; `vercel schedules invoke`
// with that name starts a run now.
// eve dev's /eve/v1/dev/schedules route can't start a workflow from a schedule (eve 1.10); test
// with `eve build && eve start`, or run scripts/vercel-docs-index.mjs index.
export default defineSchedule({
    cron: "0 8 * * 1",
    timezone: "UTC",
    async run({ waitUntil }) {
        // Preview deployments read and would rebuild the same cluster index, so only production runs it.
        if (process.env.VERCEL_ENV !== "production") {
            console.log(`[rebuild-docs-index] skipped: VERCEL_ENV is ${process.env.VERCEL_ENV ?? "unset"}, not production`)
            return
        }
        waitUntil(start(rebuildDocsIndex, [{}]).then((run) => console.log(`[rebuild-docs-index] started workflow run ${run.runId}`)))
    },
})
