import { useState, useCallback } from "react"
import zeitDocsAgents from "@/app/agentConfigs/zeitDocs"

export function useAgentSelection() {
    const [selectedAgentName, setSelectedAgentNameInternal] = useState(zeitDocsAgents[0].name)
    const setSelectedAgentName = useCallback((newAgentName: string) => {
        if (!zeitDocsAgents.some((agent) => agent.name === newAgentName)) {
            console.error(`[AGENT-SELECTION] Unknown agent "${newAgentName}"`)
            return
        }
        setSelectedAgentNameInternal(newAgentName)
    }, [])

    return { selectedAgentName, setSelectedAgentName, selectedAgentConfigSet: zeitDocsAgents }
}
