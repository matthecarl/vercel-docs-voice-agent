import { AllAgentConfigsType } from "@/app/types"
import zeitDocsAgents from "./zeitDocs"

export const allAgentSets: AllAgentConfigsType = {
    zeitDocs: zeitDocsAgents,
}

export const defaultAgentSetKey = "zeitDocs"
