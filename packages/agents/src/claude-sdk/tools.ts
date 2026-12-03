import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import type { ReviewerToolDefinition } from "../backend";
import { toolText } from "../reviewer-tools";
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

export const SKILL_INSTRUCTIONS_TOOL = "get_skill_instructions";
export const SKILL_REFERENCE_TOOL = "get_skill_reference";

export interface AnviaSkillTool {
  name: string;
  call(input: unknown): unknown;
}

export function skillToolDefinitions(tools: AnviaSkillTool[]): ReviewerToolDefinition[] {
  const instructions = tools.find((entry) => entry.name === SKILL_INSTRUCTIONS_TOOL);
  const reference = tools.find((entry) => entry.name === SKILL_REFERENCE_TOOL);
  const definitions: ReviewerToolDefinition[] = [];

  if (instructions !== undefined) {
    const schema = z.object({ skillName: z.string() });
    definitions.push({
      name: SKILL_INSTRUCTIONS_TOOL,
      description: "Load the instructions of an available skill.",
      inputSchema: schema,
      execute: async (input) => instructions.call(schema.parse(input)),
    });
  }

  if (reference !== undefined) {
    const schema = z.object({ skillName: z.string(), referencePath: z.string() });
    definitions.push({
      name: SKILL_REFERENCE_TOOL,
      description: "Load one reference file of an available skill.",
      inputSchema: schema,
      execute: async (input) => reference.call(schema.parse(input)),
    });
  }

  return definitions;
}
