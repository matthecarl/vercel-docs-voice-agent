import React from "react"
import Link from "next/link"
import { VercelMark } from "./zeit/ModelUi"

export type AppView = "chat" | "realtime" | "dashboard" | "results" | "compare" | "evals" | "task-outcomes"
export type AdminView = Extract<AppView, "dashboard" | "results" | "compare" | "evals" | "task-outcomes">

/** Tools for evaluating models, grouped under Admin at /admin?view=. */
export const ADMIN_VIEWS: { id: AdminView; label: string }[] = [
    { id: "dashboard", label: "Dashboard" },
    { id: "results", label: "Results" },
    { id: "compare", label: "Compare" },
    { id: "evals", label: "Evals" },
    { id: "task-outcomes", label: "Task outcomes" },
]

const PRIMARY_VIEWS: { id: Exclude<AppView, AdminView>; label: string; href: string }[] = [
    { id: "chat", label: "Chat", href: "/chat" },
    { id: "realtime", label: "Realtime voice", href: "/realtime" },
]

export function isAdminView(value: unknown): value is AdminView {
    return ADMIN_VIEWS.some((view) => view.id === value)
}

export function Header({ view }: { view: AppView }) {
    const admin = isAdminView(view)
    return (
        <header className="app-header">
            <div className="app-container header-inner">
                <Link href="/chat" className="brand" aria-label="Zeit Docs home">
                    <span className="brand-mark">
                        <VercelMark size={20} />
                    </span>
                    <span className="brand-slash" aria-hidden="true">/</span>
                    <span className="brand-name">Zeit Docs</span>
                </Link>
                <nav className="tabs" role="tablist" aria-label="Views">
                    {PRIMARY_VIEWS.map((tab) => (
                        <Link
                            key={tab.id}
                            href={tab.href}
                            role="tab"
                            id={`tab-${tab.id}`}
                            aria-controls={`view-${tab.id}`}
                            aria-selected={view === tab.id}
                            className="tab"
                        >
                            {tab.label}
                        </Link>
                    ))}
                    <Link
                        href="/admin"
                        role="tab"
                        id="tab-admin"
                        aria-controls="view-admin"
                        aria-selected={admin}
                        className="tab"
                    >
                        Admin
                    </Link>
                </nav>
                <div className="header-meta">
                    <span className="kb-pill" title="Every model answers from the same Vercel documentation index">
                        <span className="kb-dot" aria-hidden="true" />
                        vercel-docs · shared index
                    </span>
                </div>
            </div>
        </header>
    )
}

/** Second-level tabs inside Admin. */
export function AdminNav({ view }: { view: AdminView }) {
    return (
        <div className="subnav">
            <nav className="app-container tabs" role="tablist" aria-label="Admin views">
                {ADMIN_VIEWS.map((tab) => (
                    <Link
                        key={tab.id}
                        href={`/admin?view=${tab.id}`}
                        role="tab"
                        id={`tab-${tab.id}`}
                        aria-controls={`view-${tab.id}`}
                        aria-selected={view === tab.id}
                        className="tab"
                    >
                        {tab.label}
                    </Link>
                ))}
            </nav>
        </div>
    )
}
