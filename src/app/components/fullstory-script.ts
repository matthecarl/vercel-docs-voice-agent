"use client"

import { useEffect } from "react"

/** Loads FullStory when it is enabled and an organization id is set. */
export function FullStoryScript() {
    useEffect(() => {
        const organizationId = process.env.NEXT_PUBLIC_FULLSTORY_ORG_ID
        if (process.env.NEXT_PUBLIC_ENABLE_FULLSTORY !== "true" || !organizationId) return

        // Initialize FullStory
        window._fs_host = window._fs_host || "fullstory.com"
        const _fs_script = "https://edge.fullstory.com/s/fs.js"
        window._fs_script = _fs_script
        window._fs_org = organizationId
        window._fs_namespace = "FS"

        // Load FullStory snippet
        require("./raw-snippet")
    }, [])

    return null
}
