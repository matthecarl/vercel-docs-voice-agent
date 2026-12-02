import { AllAgentConfigsType } from "@/app/types"
import zeitDocsAgents from "./zeitDocs"
import { instrumentAllAgentSets } from "@/app/lib/instrumentAgentConfigs"

// Apply instrumentation to all agent sets
const instrumentedAgentSets = instrumentAllAgentSets({
    zeitDocs: zeitDocsAgents,
})

export const allAgentSets: AllAgentConfigsType = instrumentedAgentSets

export const defaultAgentSetKey = "zeitDocs"
