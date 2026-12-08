import { useState, useCallback } from "react"
import zeitDocsAgents from "@/app/agentConfigs/zeitDocs"
import { DEFAULT_VOICE_PROFILE } from "@/app/lib/voice-routes"

export function useAgentSelection() {
    const [selectedAgentName, setSelectedAgentNameInternal] = useState<string>(DEFAULT_VOICE_PROFILE)
    const setSelectedAgentName = useCallback((newAgentName: string) => {
        if (!zeitDocsAgents.some((agent) => agent.name === newAgentName)) {
            console.error(`[AGENT-SELECTION] Unknown agent "${newAgentName}"`)
            return
        }
        setSelectedAgentNameInternal(newAgentName)
    }, [])

    return { selectedAgentName, setSelectedAgentName, selectedAgentConfigSet: zeitDocsAgents }
}
