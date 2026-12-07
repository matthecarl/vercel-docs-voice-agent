"use client"

import React, { Suspense, useEffect, useRef, useState } from "react"
import { ErrorBoundary } from "react-error-boundary"
import { useSearchParams } from "next/navigation"
import { AdminNav, Header, isAdminView, isAppView, type AdminView, type AppView } from "./components/Header"
import { ChatView } from "./components/zeit/ChatView"
import { CompareView } from "./components/zeit/CompareView"
import { DashboardView } from "./components/zeit/DashboardView"
import { EvalsView } from "./components/zeit/EvalsView"
import { RealtimeView } from "./components/zeit/RealtimeView"
import { ResultsView } from "./components/zeit/ResultsView"
import { TaskOutcomesView } from "./components/zeit/TaskOutcomesView"

function Loading() {
    return <div className="app-container py-12 text-sm text-[var(--text-secondary)]">Loading…</div>
}

function ErrorFallback({ error }: { error: Error }) {
    if (typeof window !== "undefined") window.elasticApm?.captureError(error)
    console.log("error boundary: ", error)
    return (
        <div role="alert" className="app-container py-12">
            <div className="card-solid p-6">
                <h1 className="text-xl font-semibold">Zeit Docs hit an unexpected error</h1>
                <p className="mt-2 text-sm text-[var(--text-secondary)]">{error.message}</p>
                <button className="btn btn-primary mt-4" onClick={() => window.location.reload()}>Reload application</button>
            </div>
        </div>
    )
}

function Shell() {
    const shellRef = useRef<HTMLDivElement>(null)
    const searchParams = useSearchParams()
    const requested = searchParams?.get("view")
    const [view, setView] = useState<AppView>(isAppView(requested) ? requested : "realtime")
    const [adminView, setAdminView] = useState<AdminView>(isAdminView(requested) ? requested : "dashboard")

    useEffect(() => {
        const viewport = window.visualViewport
        const resize = () => {
            // iOS keyboards resize the visual viewport without changing dvh.
            // Leave pinch zoom alone so magnification does not reflow the app.
            if (!viewport || viewport.scale === 1) {
                shellRef.current?.style.setProperty("--app-height", `${viewport?.height ?? window.innerHeight}px`)
            }
        }
        resize()
        viewport?.addEventListener("resize", resize)
        window.addEventListener("resize", resize)
        return () => {
            viewport?.removeEventListener("resize", resize)
            window.removeEventListener("resize", resize)
        }
    }, [])

    function changeView(next: AppView) {
        setView(next)
        if (isAdminView(next)) setAdminView(next)
        const url = new URL(window.location.href)
        if (next === "realtime") url.searchParams.delete("view")
        else url.searchParams.set("view", next)
        window.history.replaceState(window.history.state, "", url)
    }

    return (
        <div ref={shellRef} className="app-shell">
            <Header view={view} onViewChange={changeView} adminView={adminView} />
            {/* Chat and Compare stay mounted so switching tabs keeps their results. */}
            <div id="view-chat" role="tabpanel" aria-labelledby="tab-chat" className="view" hidden={view !== "chat"}>
                <ChatView />
            </div>
            <div id="view-realtime" role="tabpanel" aria-labelledby="tab-realtime" className="view" hidden={view !== "realtime"}>
                {view === "realtime" && <RealtimeView onUseTextChat={() => changeView("chat")} />}
            </div>
            <div id="view-admin" role="tabpanel" aria-labelledby="tab-admin" className="view" hidden={!isAdminView(view)}>
                <AdminNav view={adminView} onViewChange={changeView} />
                <div id="view-dashboard" role="tabpanel" aria-labelledby="tab-dashboard" className="view" hidden={view !== "dashboard"}>
                    {view === "dashboard" && <DashboardView />}
                </div>
                <div id="view-results" role="tabpanel" aria-labelledby="tab-results" className="view" hidden={view !== "results"}>
                    {view === "results" && <ResultsView />}
                </div>
                <div id="view-compare" role="tabpanel" aria-labelledby="tab-compare" className="view" hidden={view !== "compare"}>
                    <CompareView />
                </div>
                <div id="view-evals" role="tabpanel" aria-labelledby="tab-evals" className="view" hidden={view !== "evals"}>
                    {view === "evals" && <EvalsView />}
                </div>
                <div id="view-task-outcomes" role="tabpanel" aria-labelledby="tab-task-outcomes" className="view" hidden={view !== "task-outcomes"}>
                    {view === "task-outcomes" && <TaskOutcomesView />}
                </div>
            </div>
        </div>
    )
}

export default function App() {
    return (
        <ErrorBoundary FallbackComponent={ErrorFallback}>
            <Suspense fallback={<Loading />}>
                <Shell />
            </Suspense>
        </ErrorBoundary>
    )
}
