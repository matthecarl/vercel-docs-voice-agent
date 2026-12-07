import React from "react"
import Link from "next/link"
import { VercelMark } from "./zeit/ModelUi"

export type AppView = "chat" | "realtime" | "dashboard" | "results" | "compare" | "evals" | "task-outcomes"
export type AdminView = Extract<AppView, "dashboard" | "results" | "compare" | "evals" | "task-outcomes">

/** Tools for evaluating models, grouped under Admin. Their ?view= links keep working. */
export const ADMIN_VIEWS: { id: AdminView; label: string }[] = [
    { id: "dashboard", label: "Dashboard" },
    { id: "results", label: "Results" },
    { id: "compare", label: "Compare" },
    { id: "evals", label: "Evals" },
    { id: "task-outcomes", label: "Task outcomes" },
]

const PRIMARY_VIEWS: { id: Exclude<AppView, AdminView>; label: string }[] = [
    { id: "chat", label: "Chat" },
    { id: "realtime", label: "Realtime voice" },
]

export function isAdminView(value: unknown): value is AdminView {
    return ADMIN_VIEWS.some((view) => view.id === value)
}

export function isAppView(value: unknown): value is AppView {
    return isAdminView(value) || PRIMARY_VIEWS.some((view) => view.id === value)
}

interface HeaderProps {
    view: AppView
    onViewChange: (view: AppView) => void
    /** Where the Admin tab opens: the admin view used last. */
    adminView: AdminView
}

export function Header({ view, onViewChange, adminView }: HeaderProps) {
    const admin = isAdminView(view)
    return (
        <header className="app-header">
            <div className="app-container header-inner">
                <Link href="/" className="brand" aria-label="Zeit Docs home" onClick={() => onViewChange("chat")}>
                    <span className="brand-mark">
                        <VercelMark size={20} />
                    </span>
                    <span className="brand-slash" aria-hidden="true">/</span>
                    <span className="brand-name">Zeit Docs</span>
                </Link>
                <nav className="tabs" role="tablist" aria-label="Views">
                    {PRIMARY_VIEWS.map((tab) => (
                        <button
                            key={tab.id}
                            type="button"
                            role="tab"
                            id={`tab-${tab.id}`}
                            aria-controls={`view-${tab.id}`}
                            aria-selected={view === tab.id}
                            className="tab"
                            onClick={() => onViewChange(tab.id)}
                        >
                            {tab.label}
                        </button>
                    ))}
                    <button
                        type="button"
                        role="tab"
                        id="tab-admin"
                        aria-controls="view-admin"
                        aria-selected={admin}
                        className="tab"
                        onClick={() => onViewChange(admin ? view : adminView)}
                    >
                        Admin
                    </button>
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
export function AdminNav({ view, onViewChange }: { view: AdminView; onViewChange: (view: AdminView) => void }) {
    return (
        <div className="subnav">
            <nav className="app-container tabs" role="tablist" aria-label="Admin views">
                {ADMIN_VIEWS.map((tab) => (
                    <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        id={`tab-${tab.id}`}
                        aria-controls={`view-${tab.id}`}
                        aria-selected={view === tab.id}
                        className="tab"
                        onClick={() => onViewChange(tab.id)}
                    >
                        {tab.label}
                    </button>
                ))}
            </nav>
        </div>
    )
}
