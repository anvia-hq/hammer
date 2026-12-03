import type { ReviewBackend, ReviewPipelineInput } from "@anvia/hammer-agents";
import type { ClaudeQueryFn } from "@anvia/hammer-claude";
import type { CodexExecFn } from "@anvia/hammer-codex";
import type { PriceCatalog } from "@anvia/hammer-core";

import type { checkoutHead } from "./checkout";
import type { GitHubPort } from "./github";
import type { requestPlatformToken } from "./platform";

export interface PublishTarget {
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  serverUrl?: string;
  repoUrl?: string;
  runUrl?: string;
}

export interface RunComment {
  write(body: string): Promise<void>;
}

export interface ActionRuntime {
  getInput(name: string): string;
  setSecret(value: string): void;
  setOutput(name: string, value: string): void;
  saveState(name: string, value: string): void;
  info(message: string): void;
  notice(message: string): void;
  warning(message: string): void;
  setFailed(message: string): void;
  summary(markdown: string): Promise<void>;
}

export interface ActionDependencies {
  github?: GitHubPort;
  model?: ReviewPipelineInput["model"];
  backend?: ReviewBackend;
  claudeQuery?: ClaudeQueryFn;
  codexExec?: CodexExecFn;
  checkout?: typeof checkoutHead;
  skillsDirectory?: string;
  platformToken?: typeof requestPlatformToken;
  fetchPricing?: (baseUrl: string, apiKey: string) => Promise<PriceCatalog>;
}
