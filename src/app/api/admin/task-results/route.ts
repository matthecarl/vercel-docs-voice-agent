import { createHash, timingSafeEqual } from "node:crypto"
import { InvalidRequestError, readRequestObject } from "@/app/lib/request-json"
import { readTaskReport, taskReportSchema } from "@/app/lib/server/task-results"

const headers = { "Cache-Control": "private, no-store" }
const digest = (value: string) => createHash("sha256").update(value).digest()

export async function POST(request: Request) {
    try {
        const result = taskReportSchema.safeParse(await readRequestObject(request, 2_000))
        if (!result.success) return Response.json({ error: "Invalid report request." }, { status: 400, headers })
        const password = process.env.DEMO_PASSWORD
        if (!password || password.trim().length < 16) {
            return Response.json({ error: "Report access is not configured." }, { status: 503, headers })
        }
        if (!timingSafeEqual(digest(result.data.password), digest(password))) {
            return Response.json({ error: "The access password is incorrect." }, { status: 401, headers })
        }
        return Response.json(await readTaskReport(result.data.mode, result.data.page), { headers })
    } catch (error) {
        if (error instanceof InvalidRequestError) return Response.json({ error: error.message }, { status: error.status, headers })
        console.error("[task-results] report failed", error instanceof Error ? error.name : "unknown")
        return Response.json({ error: "The task report is temporarily unavailable." }, { status: 503, headers })
    }
}
