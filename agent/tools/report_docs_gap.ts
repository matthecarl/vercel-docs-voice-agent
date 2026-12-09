import { defineTool } from "eve/tools"
import { DOCS_GAP_TOOL_DESCRIPTION, docsGapInput } from "../../src/app/lib/outcomes"

// Reports a fact, not an action: the Chat UI reads this call from the session
// (turnAnswer in src/app/lib/client/eve-chat.ts) and its handoff rules decide
// whether to offer a person. Hidden from activity, since it does nothing visible.
export default defineTool({
    description: DOCS_GAP_TOOL_DESCRIPTION,
    inputSchema: docsGapInput,
    label: false,
    execute: ({ reason }) => ({ recorded: true, reason }),
    toModelOutput: () => ({
        type: "text",
        value: "Recorded. Now reply to the person as usual. Do not say you contacted anyone; the app offers them a person.",
    }),
})
