import { InvalidRequestError, readRequestObject } from "@/app/lib/request-json"
import { saveTaskResult, taskSchema } from "@/app/lib/server/task-results"

const headers = { "Cache-Control": "private, no-store" }

export async function POST(request: Request) {
    try {
        const result = taskSchema.safeParse(await readRequestObject(request, 8_000))
        if (!result.success) return Response.json({ error: "Invalid task result." }, { status: 400, headers })
        await saveTaskResult(result.data)
        return new Response(null, { status: 204, headers })
    } catch (error) {
        if (error instanceof InvalidRequestError) return Response.json({ error: error.message }, { status: error.status, headers })
        console.error("[task-results] write failed", error instanceof Error ? error.name : "unknown")
        return Response.json({ error: "Task results are temporarily unavailable." }, { status: 503, headers })
    }
}
