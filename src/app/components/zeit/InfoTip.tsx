"use client"

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"

const GAP = 8
const MARGIN = 8

/** A small "i" button that explains how a metric or panel is produced. Opens on hover, focus, or tap. */
export function InfoTip({ label, children }: { label: string; children: ReactNode }) {
    const id = useId()
    const button = useRef<HTMLButtonElement>(null)
    const bubble = useRef<HTMLDivElement>(null)
    const [open, setOpen] = useState(false)
    const [pinned, setPinned] = useState(false)
    const [position, setPosition] = useState<{ top: number; left: number } | null>(null)

    const close = useCallback(() => { setOpen(false); setPinned(false) }, [])

    const place = useCallback(() => {
        if (!button.current || !bubble.current) return
        const anchor = button.current.getBoundingClientRect()
        const { width, height } = bubble.current.getBoundingClientRect()
        const left = Math.min(Math.max(anchor.left + anchor.width / 2 - width / 2, MARGIN), window.innerWidth - width - MARGIN)
        const below = anchor.bottom + GAP
        const top = below + height > window.innerHeight - MARGIN && anchor.top - GAP - height > MARGIN ? anchor.top - GAP - height : below
        setPosition({ top, left })
    }, [])

    useLayoutEffect(() => { if (open) place() }, [open, place])

    useEffect(() => {
        if (!open) return
        const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close() }
        const onPointer = (event: PointerEvent) => {
            const target = event.target as Node
            if (!button.current?.contains(target) && !bubble.current?.contains(target)) close()
        }
        window.addEventListener("keydown", onKey)
        window.addEventListener("pointerdown", onPointer)
        window.addEventListener("scroll", place, true)
        window.addEventListener("resize", place)
        return () => {
            window.removeEventListener("keydown", onKey)
            window.removeEventListener("pointerdown", onPointer)
            window.removeEventListener("scroll", place, true)
            window.removeEventListener("resize", place)
        }
    }, [open, close, place])

    return (
        <>
            <button
                ref={button}
                type="button"
                className="info-tip"
                aria-label={`About ${label}`}
                aria-describedby={open ? id : undefined}
                aria-expanded={open}
                onMouseEnter={() => setOpen(true)}
                onMouseLeave={() => { if (!pinned) setOpen(false) }}
                onFocus={() => setOpen(true)}
                onBlur={() => { if (!pinned) setOpen(false) }}
                onClick={(event) => { event.stopPropagation(); if (pinned) close(); else { setPinned(true); setOpen(true) } }}
            >
                <span aria-hidden="true">i</span>
            </button>
            {open && typeof document !== "undefined" && createPortal(
                <div
                    ref={bubble}
                    id={id}
                    role="tooltip"
                    className="info-tip-bubble"
                    style={position ? { top: position.top, left: position.left } : { top: 0, left: 0, visibility: "hidden" }}
                >
                    {children}
                </div>,
                document.body,
            )}
        </>
    )
}
