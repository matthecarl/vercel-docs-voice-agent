import { asSchema, type Experimental_RealtimeToolDefinition, type JSONSchema7, type Tool, type ToolSet } from "ai"

// Voice tools are AI SDK tools: tool({ description, inputSchema, execute }) from "ai".
// These two functions put them on a realtime session and run the calls a model makes.

/**
 * The function definitions a realtime session.update carries, as the AI SDK's
 * experimental_getRealtimeToolDefinitions builds them, but synchronous: the direct WebRTC
 * route builds its session.update synchronously, and zod schemas convert synchronously.
 */
export function realtimeToolDefinitions(tools: ToolSet): Experimental_RealtimeToolDefinition[] {
    return Object.entries(tools).map(([name, tool]) => {
        const schema = asSchema(tool.inputSchema).jsonSchema
        if (typeof (schema as PromiseLike<JSONSchema7>).then === "function") throw new Error(`${name}: a realtime tool needs a schema that converts synchronously, such as zod`)
        const parameters = { ...(schema as JSONSchema7) }
        delete parameters.$schema
        return { type: "function", name, description: typeof tool.description === "string" ? tool.description : undefined, parameters }
    })
}

/** Validate a model's arguments against the tool's inputSchema, then run its execute. */
export async function runRealtimeTool(name: string, tool: Tool, args: unknown, toolCallId: string): Promise<Record<string, unknown> | undefined> {
    const input = await asSchema(tool.inputSchema).validate?.(args)
    if (input && !input.success) return { error: `Invalid arguments for ${name}`, details: input.error.message }
    return tool.execute?.(input ? input.value : args, { toolCallId, messages: [], context: {} })
}
