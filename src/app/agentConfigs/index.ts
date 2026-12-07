import { AllAgentConfigsType } from "@/app/types"
import zeitDocsAgents from "./zeitDocs"

// Tool calls are recorded once, in useHandleServerEvent's executeAgentTool.
export const allAgentSets: AllAgentConfigsType = {
    zeitDocs: zeitDocsAgents,
}

export const defaultAgentSetKey = "zeitDocs"
