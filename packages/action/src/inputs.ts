import { DEFAULT_CONFIG_PATH, type ConfigInputOverrides } from "@anvia/hammer-core";
import { z } from "zod";

const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema.optional());
const bool = z.enum(["true", "false"]).transform((value) => value === "true");
const count = z.coerce.number().int().positive();
const globs = z.string().transform((value) =>
  value.split(/\r?\n/).flatMap((entry) => {
    const trimmed = entry.trim();
    return trimmed ? [trimmed] : [];
  }),
);
const schema = z.object({
  client: z.string(),
  model: z.string(),
  pricing: z.string(),
  "api-key": z.string(),
  "oauth-token": z.string(),
  "claude-path": z.string(),
  "codex-path": z.string(),
  "codex-auth-json": z.string(),
  "github-token": z.string(),
  "bot-login": z.string(),
  "platform-url": z.string(),
  "hammer-api-key": z.string(),
  "base-url": z.string(),
  "native-json-schema": optional(bool),
  "reasoning-effort": z.string(),
  "config-path": z.string().default(DEFAULT_CONFIG_PATH),
  "lens-endpoint": z.string(),
  "otel-endpoint": z.string(),
  min_severity: optional(z.enum(["high", "medium", "low"])),
  max_comments: optional(z.coerce.number().int().nonnegative()),
  fail_on: optional(z.enum(["none", "high", "medium"])),
  review_drafts: optional(bool),
  ignore: optional(globs),
  include: optional(globs),
  max_files: optional(count),
  max_diff_lines: optional(count),
  max_turns: optional(count),
  max_diff_tokens: optional(z.coerce.number().int().min(1000)),
  shard_tokens: optional(z.coerce.number().int().min(2000)),
  max_shards: optional(z.coerce.number().int().min(1).max(8)),
  max_tokens: optional(count),
  max_cost_usd: optional(z.coerce.number().nonnegative()),
  verify: optional(bool),
  verify_threshold: optional(z.coerce.number().int().min(0).max(10)),
  fail_on_error: bool.default(false),
});

export type ActionInputs = z.infer<typeof schema>;

export function readInputs(getInput: (name: string) => string): ActionInputs {
  const raw = Object.fromEntries(
    Object.keys(schema.shape).map((key) => {
      const value = getInput(key);
      const defaulted = ["config-path", "fail_on_error"].includes(key);
      return [key, value === "" && defaulted ? undefined : value];
    }),
  );
  return schema.parse(raw);
}

export function configOverrides(inputs: ActionInputs): ConfigInputOverrides {
  const keys = [
    "min_severity",
    "max_comments",
    "fail_on",
    "review_drafts",
    "ignore",
    "include",
    "max_files",
    "max_diff_lines",
    "max_turns",
    "max_diff_tokens",
    "shard_tokens",
    "max_shards",
    "max_tokens",
    "max_cost_usd",
    "verify",
    "verify_threshold",
  ] as const;
  return Object.fromEntries(
    keys.flatMap((key) => (inputs[key] !== undefined ? [[key, inputs[key]]] : [])),
  ) as ConfigInputOverrides;
}
