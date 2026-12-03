import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";

import { toolText, type ReviewerToolDefinition } from "@anvia/hammer-agents";
import { HAMMER_MCP_SERVER, MCP_TOOL_PREFIX } from "./options";

export { toolText };

export function mcpToolName(name: string): string {
  return `${MCP_TOOL_PREFIX}${name}`;
}

export function buildSdkMcpServer(definitions: ReviewerToolDefinition[]) {
  return createSdkMcpServer({
    name: HAMMER_MCP_SERVER,
    version: "0.0.0",
    tools: definitions.map((definition) =>
      tool(definition.name, definition.description, definition.inputSchema.shape, async (args) => ({
        content: [
          {
            type: "text" as const,
            text: toolText(await definition.execute(args as Record<string, unknown>)),
          },
        ],
      })),
    ),
  });
}

export function sdkToolNames(definitions: ReviewerToolDefinition[]): string[] {
  return definitions.map((definition) => mcpToolName(definition.name));
}
