import React from "react"
import Link from "next/link"
import { VercelMark } from "./zeit/ModelUi"

export type AppView = "chat" | "compare" | "realtime" | "results"

export const APP_VIEWS: { id: AppView; label: string }[] = [
    { id: "chat", label: "Chat" },
    { id: "compare", label: "Compare" },
    { id: "realtime", label: "Realtime voice" },
    { id: "results", label: "Results" },
]

export function isAppView(value: unknown): value is AppView {
    return APP_VIEWS.some((view) => view.id === value)
}

interface HeaderProps {
    view: AppView
    onViewChange: (view: AppView) => void
}

export function Header({ view, onViewChange }: HeaderProps) {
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
                    {APP_VIEWS.map((tab) => (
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
