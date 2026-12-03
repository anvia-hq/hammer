import type { ReviewBatch } from "@anvia/hammer-core";
import type { z } from "zod";

import type { SkillSet } from "./skills";
import type { StreamedTextSink } from "./stream";

export type SinglePassErrorCode =
  | "invalid_model"
  | "unsupported_provider"
  | "missing_base_url"
  | "schema_violation"
  | "generate_failed"
  | "unexpected_outcome";

export interface SinglePassUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface SinglePassFailure {
  ok: false;
  error: SinglePassErrorCode;
  issues: Array<{ path: string; message: string }>;
  finishReason?: string;
  outputChars?: number;
  repairAttempted?: boolean;
}

export interface SinglePassSuccess {
  ok: true;
  batch: ReviewBatch;
  usage: SinglePassUsage;
  partial?: boolean;
  note?: string;
  finishReason?: string;
  outputChars?: number;
}

export type SinglePassResult = SinglePassSuccess | SinglePassFailure;

export interface ReviewerToolDefinition {
  name: string;
  description: string;
  inputSchema: z.ZodObject<z.ZodRawShape>;
  execute(input: Record<string, unknown>): Promise<unknown>;
}

export interface ReviewConversationOptions {
  instructions: string;
  tools: ReviewerToolDefinition[];
  maxTurns: number;
  maxTokens?: number | undefined;
  reasoningEffort?: string | undefined;
  outputSchema?: z.ZodType<unknown> | undefined;
  onText?: StreamedTextSink | undefined;
  beginFinalize?: (() => void) | undefined;
  startGuard?: (() => void) | undefined;
  onUsage?: ((usage: SinglePassUsage) => void) | undefined;
  skills?: SkillSet | undefined;
}

export interface TurnOutcome {
  text: string;
  usage: SinglePassUsage;
  finishReason?: string;
}

export interface SalvageAttempt {
  text: string;
  usage: SinglePassUsage;
  stop: string;
}

export interface SalvageHooks {
  begin?: () => void;
  accept: (attempt: SalvageAttempt) => SinglePassSuccess | null;
}

export interface ReviewConversation {
  turn(prompt: string): Promise<TurnOutcome | null>;
  salvage(error: unknown, hooks: SalvageHooks): Promise<SinglePassSuccess | null>;
}

export interface ReviewBackend {
  readonly id: string;
  createConversation(options: ReviewConversationOptions): ReviewConversation;
}
