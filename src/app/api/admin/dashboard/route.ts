import { DASHBOARD_RANGES, type DashboardRange } from "@/app/lib/dashboard"
import { readDashboard } from "@/app/lib/server/dashboard-store"

const headers = { "Cache-Control": "private, no-store" }

export async function GET(request: Request) {
    const value = new URL(request.url).searchParams.get("days") ?? "7"
    const days = Number(value) as DashboardRange
    if (!DASHBOARD_RANGES.includes(days) || String(days) !== value) {
        return Response.json({ error: "Choose a 7, 14, or 30 day range." }, { status: 400, headers })
    }
    try {
        return Response.json(await readDashboard(days), { headers })
    } catch (error) {
        console.error("[dashboard] report failed", error instanceof Error ? error.name : "unknown")
        return Response.json({ error: "Live dashboard data is temporarily unavailable." }, { status: 503, headers })
    }
}
