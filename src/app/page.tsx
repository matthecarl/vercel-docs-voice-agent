import { redirect } from "next/navigation"
import { isAdminView } from "./components/Header"

// Realtime voice is the landing view. Older /?view= links still resolve.
export default async function Home({ searchParams }: { searchParams: Promise<{ [key: string]: string | string[] | undefined }> }) {
    const { view } = await searchParams
    if (view === "chat") redirect("/chat")
    if (isAdminView(view)) redirect(view === "results" ? "/admin" : `/admin?view=${view}`)
    redirect("/realtime")
}
