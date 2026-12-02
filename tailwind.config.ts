import type { Config } from "tailwindcss"

// Geist-inspired palette (https://vercel.com/geist): neutral grays, black
// primary actions, and Vercel blue for links and focus.
export default {
    content: [
        "./src/pages/**/*.{js,ts,jsx,tsx,mdx}",
        "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
        "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
    ],
    theme: {
        extend: {
            colors: {
                background: "var(--background)",
                foreground: "var(--foreground)",
                primary: "#000000",
                secondary: "#50E3C2",
                accent: "#F5A623",
                light: "#FAFAFA",
                dark: "#0A0A0A",
                pink: "#E5484D",
                coral: "#FF6166",
                blue: "#0070F3",
            },
            fontFamily: {
                sans: ["var(--font-geist-sans)", "system-ui", "sans-serif"],
                inter: ["var(--font-geist-sans)", "system-ui", "sans-serif"],
                mono: ["var(--font-geist-mono)", "ui-monospace", "monospace"],
                mierb: ["var(--font-geist-sans)", "system-ui", "sans-serif"],
            },
        },
    },
    plugins: [],
} satisfies Config
