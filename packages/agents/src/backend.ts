import type {
  ReviewBackend,
  ReviewConversation,
  ReviewConversationOptions,
  ReviewerToolDefinition,
  SalvageAttempt,
  SalvageHooks,
  SinglePassSuccess,
  SinglePassUsage,
  TurnOutcome,
} from "./types";

export type {
  ReviewBackend,
  ReviewConversation,
  ReviewConversationOptions,
  ReviewerToolDefinition,
  SalvageAttempt,
  SalvageHooks,
  SinglePassSuccess,
  SinglePassUsage,
  TurnOutcome,
};

export const ZERO_USAGE: SinglePassUsage = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
};

export function toUsage(raw: unknown): SinglePassUsage {
  if (typeof raw !== "object" || raw === null) return { ...ZERO_USAGE };

  const record = raw as Record<string, unknown>;
  const pick = (key: string): number => {
    const value = record[key];
    return typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : 0;
  };
  const inputTokens = pick("inputTokens");
  const outputTokens = pick("outputTokens");
  const totalTokens =
    record["totalTokens"] === undefined ? inputTokens + outputTokens : pick("totalTokens");
  return { inputTokens, outputTokens, totalTokens };
}

export function addUsage(left: SinglePassUsage, right: SinglePassUsage): SinglePassUsage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  };
}
