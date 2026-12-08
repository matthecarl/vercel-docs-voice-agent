import type { Metadata, Viewport } from "next"
import { Geist, Geist_Mono } from "next/font/google"
import "./globals.css"
import { FullStoryScript } from "./components/fullstory-script"

export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover", interactiveWidget: "resizes-content" }

const geistSans = Geist({ subsets: ["latin"], variable: "--font-geist-sans" })
const geistMono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono" })

export const metadata: Metadata = {
    title: "Zeit Docs — compare AI models on the Vercel docs",
    description:
        "Test and compare reasoning and voice models from OpenAI, Gemini, Grok, and ElevenLabs, all grounded in the same Vercel documentation.",
    applicationName: "Zeit Docs",
    openGraph: {
        title: "Zeit Docs",
        description: "One Vercel documentation corpus, many models. Compare answers, citations, latency, and voice side by side.",
    },
}

export default function RootLayout({
    children,
}: Readonly<{
    children: React.ReactNode
}>) {
    return (
        <html lang="en" className={`${geistSans.variable} ${geistMono.variable}`}>
            <head>
                <FullStoryScript />
            </head>
            <body className={`antialiased`}>{children}</body>
        </html>
    )
}
