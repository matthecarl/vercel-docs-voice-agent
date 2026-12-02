import type { Metadata, Viewport } from "next"
import Script from "next/script"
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
    const rumServerUrl = process.env.NEXT_PUBLIC_ELASTIC_APM_SERVER_URL
    const rumServiceName = process.env.NEXT_PUBLIC_ELASTIC_APM_SERVICE_NAME
    const rumEnvironment = process.env.NEXT_PUBLIC_ELASTIC_APM_ENVIRONMENT || process.env.NODE_ENV || "development"
    const rumServiceVersion = process.env.NEXT_PUBLIC_ELASTIC_APM_SERVICE_VERSION || process.env.APP_VERSION || "0.13.3"
    const shouldInitRum = Boolean(rumServerUrl && rumServiceName)

    const rumInitConfig = shouldInitRum
        ? JSON.stringify({
              serviceName: rumServiceName,
              serverUrl: rumServerUrl,
              environment: rumEnvironment,
              breakdownMetrics: true,
              serviceVersion: rumServiceVersion,
          })
        : ""

    return (
        <html lang="en" className={`${geistSans.variable} ${geistMono.variable}`}>
            <head>
                {shouldInitRum ? (
                    <>
                        <Script
                            src="https://unpkg.com/@elastic/apm-rum@5.17.5/dist/bundles/elastic-apm-rum.umd.min.js"
                            integrity="sha384-YyLo165QDwDAAsqHcaHVbbhfXN8ipGVGEtf5FhN8SMTyUI1KGtpN/u0js8if451z"
                            strategy="beforeInteractive"
                            crossOrigin="anonymous"
                        />
                        <Script id="elastic-apm-init" strategy="beforeInteractive">
                            {`window.elasticApm && window.elasticApm.init(${rumInitConfig});`}
                        </Script>
                    </>
                ) : null}
                <FullStoryScript />
            </head>
            <body className={`antialiased`}>{children}</body>
        </html>
    )
}
