import React from "react"
import { TranscriptProvider } from "@/app/contexts/TranscriptContext"
import { EventProvider } from "@/app/contexts/EventContext"
import App from "../App"

// Shared by /chat, /realtime and /admin. A layout stays mounted across
// navigation, so switching views keeps Chat and Compare results.
export default function ViewsLayout({ children }: { children: React.ReactNode }) {
    return (
        <TranscriptProvider>
            <EventProvider>
                <App />
                {children}
            </EventProvider>
        </TranscriptProvider>
    )
}
