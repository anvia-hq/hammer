import type { CompletionModel, Message, StreamingCompletionModel } from "@anvia/core/completion";
import {
  buildPriorFindingsContext,
  buildResolvedFindingsContext,
  createBudget,
  filterDuplicates,
  validateFindings,
  type EffectiveConfig,
  type ReviewBatch,
  type PriorFinding,
  type PullFileEntry,
  type PricingFn,
  type ReviewEventSink,
} from "@anvia/hammer-core";
import { COMPLETION_TIMEOUT_MS, createIdleSignal, STREAM_IDLE_MS } from "./idle-signal";
import { createAnviaBackend } from "./anvia-backend";
import type { ReviewBackend } from "./backend";
import { buildPrDiff, DIFF_PAGE_LINES, type PrMeta } from "./diff";
import type { BuildReviewPromptInput } from "./prompt";
import { buildReviewerToolDefinitions } from "./reviewer-tools";
import { runSinglePassReview, type SinglePassRunOptions } from "./run";
import type { SkillSet } from "./skills";
import { findChangeLeads } from "./leads";
import { shardFiles } from "./shard";
import { applyJudgement, JUDGE_INSTRUCTIONS, JudgeResultSchema, type OpenThread } from "./judge";
import { applyVerification, VERIFICATION_INSTRUCTIONS, VerificationResultSchema } from "./verify";

const VERIFY_MAX_TURNS = 15;
const VERIFY_TIME_LIMIT_MS = 240_000;

export interface ReviewPipelineInput extends BuildReviewPromptInput {
  modelRef: string;
  anchorFiles?: BuildReviewPromptInput["files"];
  baseUrl?: string;
  pr?: Omit<PrMeta, "title">;
  config: EffectiveConfig;
  checkoutRoot: string;
  discussion: SinglePassRunOptions["discussion"];
  model?: CompletionModel;
  backend?: ReviewBackend;
  prior?: PriorFinding[];
  resolved?: PriorFinding[];
  openThreads?: OpenThread[];
  priorFingerprints?: Set<string>;
  pricing?: PricingFn;
  reasoningEffort?: string;
  onEvent?: ReviewEventSink;
  skills?: SkillSet;
}

const MAX_VERIFY_DIFF_CHARS = 16_000;
type ShardReview =
  | {
      ok: true;
      batch: ReviewBatch;
      partial?: boolean;
      note?: string;
      finishReason?: string;
      outputChars?: number;
    }
  | {
      ok: false;
      error: string;
      finishReason?: string;
      outputChars?: number;
      repairAttempted?: boolean;
    };

const WIND_DOWN_RATIO = 0.85;
const SOFT_TURNS = 12;
const TURN_MARGIN = 3;

function buildDiffContext(findings: Array<{ path: string }>, files: PullFileEntry[]): string {
  const paths = new Set(findings.map((finding) => finding.path));
  const text = files
    .flatMap((file) =>
      paths.has(file.filename) && file.patch ? [`### ${file.filename}\n${file.patch}`] : [],
    )
    .join("\n\n");
  return text.slice(0, MAX_VERIFY_DIFF_CHARS);
}

export async function runReviewPipeline(input: ReviewPipelineInput) {
  const emit: ReviewEventSink = (event) => {
    try {
      input.onEvent?.(event);
    } catch {}
  };
  const budgetOptions: Parameters<typeof createBudget>[0] = {
    maxTurns: input.config.max_turns,
  };

  if (input.config.max_tokens !== undefined) {
    budgetOptions.maxTokens = input.config.max_tokens;
  }

  if (input.config.max_cost_usd !== undefined) {
    budgetOptions.maxCostUsd = input.config.max_cost_usd;
  }

  if (input.pricing) {
    budgetOptions.pricing = input.pricing;
  }

  const budget = createBudget(budgetOptions);
  let verifyDeadline: number | undefined;
  const upstream = input.model as Partial<StreamingCompletionModel> | undefined;
  const record = (usage: { inputTokens: number; outputTokens: number }): void => {
    budget.recordUsage({
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.inputTokens + usage.outputTokens,
      model: input.modelRef,
    });
    const { tokens, costUsd } = budget.summary();
    emit({ type: "turn", tokens, costUsd });
  };
  const createRunner = (softTurns: number, reviewing: boolean) => {
    let finalizing = false;
    let lastHistory: Message[] = [];
    let calls = 0;
    let near = false;
    const turnMargin = Math.min(TURN_MARGIN, Math.floor(budget.maxTurns / 4));
    const startGuard = (): void => {
      if (!finalizing && !budget.canStartBatch().ok) throw new Error("Review budget reached.");

      if (verifyDeadline !== undefined && Date.now() > verifyDeadline)
        throw new Error("Verification time limit reached.");
    };
    const guarded = <T extends { abortSignal?: AbortSignal | undefined }>(
      options: T | undefined,
    ) => {
      startGuard();
      const timeout = AbortSignal.timeout(COMPLETION_TIMEOUT_MS);
      return {
        ...options,
        abortSignal: options?.abortSignal
          ? AbortSignal.any([timeout, options.abortSignal])
          : timeout,
      };
    };
    const trackWindDown = (): void => {
      const { tokens, costUsd } = budget.summary();
      calls += 1;
      near =
        tokens >= budget.maxTokens * WIND_DOWN_RATIO ||
        (costUsd !== null && costUsd >= budget.maxCostUsd * WIND_DOWN_RATIO) ||
        (reviewing && calls > softTurns) ||
        (reviewing && calls >= budget.maxTurns - turnMargin);
    };
    const source = input.model;
    let model: CompletionModel | undefined;

    if (source) {
      const wrapped: { -readonly [K in keyof CompletionModel]: CompletionModel[K] } & {
        streamCompletion?: StreamingCompletionModel["streamCompletion"];
      } = {
        provider: source.provider,
        modelId: source.modelId,
        capabilities: source.capabilities,
        async completion(request, options) {
          lastHistory = request.chatHistory;
          trackWindDown();
          const response = await source.completion(request, guarded(options));
          record(response.usage);
          return response;
        },
      };

      if (source.controls) {
        wrapped.controls = source.controls;
      }

      if (upstream?.streamCompletion) {
        wrapped.streamCompletion = async function* (
          request: Parameters<CompletionModel["completion"]>[0],
          options?: Parameters<CompletionModel["completion"]>[1],
        ) {
          lastHistory = request.chatHistory;
          startGuard();
          trackWindDown();
          const idle = createIdleSignal(STREAM_IDLE_MS, options?.abortSignal);
          try {
            for await (const event of upstream.streamCompletion!(request, {
              ...options,
              abortSignal: idle.signal,
            })) {
              idle.touch();

              if (event.type === "final") record(event.response.usage);

              yield event;
            }
          } finally {
            idle.clear();
          }
        };
      }

      model = wrapped;
    }

    const backend: ReviewBackend | undefined =
      input.backend ??
      (model === undefined
        ? undefined
        : createAnviaBackend({ model, getHistory: () => lastHistory }));
    return {
      model,
      backend,
      startGuard,
      recordTurn: (usage: { inputTokens: number; outputTokens: number }): void => {
        record(usage);
        trackWindDown();
      },
      isNearBudget: (): boolean => near,
      getHistory: (): Message[] => lastHistory,
      beginFinalize: (): void => {
        finalizing = true;
      },
      endFinalize: (): void => {
        finalizing = false;
      },
    };
  };
  const focusPaths = new Set(input.files.map((file) => file.filename));
  const context = input.prior?.length
    ? buildPriorFindingsContext(input.prior, undefined, focusPaths)
    : "";
  const resolvedContext = input.resolved?.length
    ? buildResolvedFindingsContext(input.resolved, undefined, focusPaths)
    : "";
  const sharding = shardFiles(
    input.files,
    input.fileContents ?? {},
    input.config.shard_tokens,
    input.config.max_shards,
  );
  emit({ type: "plan", files: input.files.length });
  const reviewShard = async (
    shardFilesList: PullFileEntry[],
    shardNote: string | undefined,
  ): Promise<ShardReview> => {
    if (!budget.canStartBatch().ok) return { ok: false, error: "Review budget reached." };

    const diff = buildPrDiff(shardFilesList, input.fileContents);
    const runner = createRunner(
      SOFT_TURNS + 2 * Math.ceil(diff.totalLines / DIFF_PAGE_LINES),
      true,
    );
    const changeLeads = await findChangeLeads(shardFilesList, input.checkoutRoot);
    const passInput: Parameters<typeof runSinglePassReview>[0] = {
      ...input,
      files: shardFilesList,
      priorFindings: context,
      resolvedFindings: resolvedContext,
      model: input.modelRef,
    };

    if (changeLeads !== "") {
      passInput.changeLeads = changeLeads;
    }

    if (shardNote) {
      passInput.shardNote = shardNote;
    }

    if (input.baseUrl) {
      passInput.baseUrl = input.baseUrl;
    }

    const passOptions: Parameters<typeof runSinglePassReview>[1] = {
      checkoutRoot: input.checkoutRoot,
      files: shardFilesList,
      diff,
      discussion: input.discussion ?? {},
      maxTurns: budget.maxTurns,
      startGuard: runner.startGuard,
      onUsage: runner.recordTurn,
      onToolCall: (name, detail) => emit({ type: "tool", name, detail }),
      onText: (kind, text) => emit({ type: "text", kind, text }),
      isNearBudget: runner.isNearBudget,
      getHistory: runner.getHistory,
      beginFinalize: runner.beginFinalize,
    };

    if (runner.backend) {
      passOptions.backend = runner.backend;
    }

    if (runner.model) {
      passOptions.model = runner.model;
    }

    if (input.pr) {
      passOptions.pr = input.pr;
    }

    if (input.reasoningEffort) {
      passOptions.reasoningEffort = input.reasoningEffort;
    }

    if (input.skills) {
      passOptions.skills = input.skills;
    }

    const outcome = await runSinglePassReview(passInput, passOptions);
    runner.endFinalize();

    if (outcome.ok) {
      const succeeding: ShardReview = { ok: true, batch: outcome.batch };

      if (outcome.partial === true) succeeding.partial = true;

      if (outcome.note !== undefined) succeeding.note = outcome.note;

      if (outcome.finishReason !== undefined) succeeding.finishReason = outcome.finishReason;

      if (outcome.outputChars !== undefined) succeeding.outputChars = outcome.outputChars;

      return succeeding;
    }

    const failing: ShardReview = {
      ok: false,
      error: outcome.issues.map((issue) => issue.message).join("; "),
    };

    if (outcome.finishReason !== undefined) failing.finishReason = outcome.finishReason;

    if (outcome.outputChars !== undefined) failing.outputChars = outcome.outputChars;

    if (outcome.repairAttempted === true) failing.repairAttempted = true;

    return failing;
  };
  let review: ShardReview;
  const failedShardFiles: Array<{ path: string; reason: string }> = [];

  if (sharding.shards.length <= 1) {
    review = await reviewShard(input.files, undefined);
  } else {
    const total = sharding.shards.length;
    const results = await Promise.all(
      sharding.shards.map((shard, index) =>
        reviewShard(
          shard,
          `This is shard ${index + 1} of ${total} of a large pull request. Review only the files listed below; other agents review the rest in parallel. Do not report findings for files outside this shard.`,
        ).catch((error: unknown): ShardReview => ({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })),
      ),
    );
    const good = results.flatMap((result) => (result.ok ? [result] : []));
    results.forEach((result, index) => {
      if (result.ok) return;

      for (const file of sharding.shards[index] ?? [])
        failedShardFiles.push({
          path: file.filename,
          reason: `review shard ${index + 1} of ${total} failed: ${result.error.slice(0, 200)}`,
        });
    });
    const firstFailure = results.find((result) => !result.ok);

    if (good.length === 0 && firstFailure !== undefined) {
      review = firstFailure;
    } else {
      const notes: string[] = [];

      if (failedShardFiles.length > 0) {
        notes.push(`${results.length - good.length} of ${total} review shards failed`);
      }

      for (const result of good) {
        if (result.note !== undefined) {
          notes.push(result.note);
        }
      }

      const mergedReview: ShardReview = {
        ok: true,
        batch: {
          summary: good
            .map((result) => result.batch.summary)
            .join(" ")
            .slice(0, 600),
          changes: good.flatMap((result) => result.batch.changes ?? []).slice(0, 6),
          findings: good.flatMap((result) => result.batch.findings),
          generalNotes: good.flatMap((result) => result.batch.generalNotes).slice(0, 5),
        },
      };

      if (failedShardFiles.length > 0 || good.some((result) => result.partial === true)) {
        mergedReview.partial = true;
      }

      if (notes.length > 0) {
        mergedReview.note = notes.join("; ");
      }

      review = mergedReview;
    }
  }

  if (review.ok) {
    const event: Extract<Parameters<ReviewEventSink>[0], { type: "review_end" }> = {
      type: "review_end",
      ok: true,
      findings: review.batch.findings.length,
    };

    if (review.partial === true) {
      event.partial = true;
    }

    if (review.finishReason !== undefined) {
      event.finishReason = review.finishReason;
    }

    if (review.outputChars !== undefined) {
      event.outputChars = review.outputChars;
    }

    emit(event);
  } else {
    const event: Extract<Parameters<ReviewEventSink>[0], { type: "review_end" }> = {
      type: "review_end",
      ok: false,
      findings: 0,
      error: review.error,
    };

    if (review.finishReason !== undefined) {
      event.finishReason = review.finishReason;
    }

    if (review.outputChars !== undefined) {
      event.outputChars = review.outputChars;
    }

    emit(event);
  }

  const verifyRunner = createRunner(0, false);
  const isNearBudget = verifyRunner.isNearBudget;
  const merged = {
    summaries: review.ok ? [review.batch.summary] : [],
    changes: review.ok ? (review.batch.changes ?? []) : [],
    findings: review.ok ? review.batch.findings : [],
    generalNotes: review.ok ? review.batch.generalNotes : [],
    partial: !review.ok || (review.ok && review.partial === true),
  };
  const verifying = input.config.verify && merged.findings.length > 0;

  if (verifying) verifyDeadline = Date.now() + VERIFY_TIME_LIMIT_MS;

  if (verifying) emit({ type: "verify_start", findings: merged.findings.length });

  const verification = await applyVerification({
    findings: merged.findings,
    diffContext: buildDiffContext(merged.findings, input.files),
    verify: verifying,
    verifyThreshold: input.config.verify_threshold,
    canContinue: () => budget.canStartBatch().ok,
    runVerifier: async (prompt) => {
      if (verifyRunner.backend === undefined)
        throw new Error("No model adapter is available for verification.");

      const verifierOptions: Parameters<ReviewBackend["createConversation"]>[0] = {
        instructions: VERIFICATION_INSTRUCTIONS,
        tools: buildReviewerToolDefinitions({
          checkoutRoot: input.checkoutRoot,
          files: input.files,
          fileContents: input.fileContents ?? {},
          pr: { title: input.title, ...input.pr },
          discussion: input.discussion,
          onToolCall: (name, detail) => emit({ type: "tool", name: `verify ${name}`, detail }),
          isNearBudget,
        }),
        maxTurns: Math.min(input.config.max_turns, VERIFY_MAX_TURNS),
        maxTokens: 4096,
        outputSchema: VerificationResultSchema,
        startGuard: verifyRunner.startGuard,
        onUsage: verifyRunner.recordTurn,
      };

      if (input.reasoningEffort) {
        verifierOptions.reasoningEffort = input.reasoningEffort;
      }

      const verifier = verifyRunner.backend.createConversation(verifierOptions);
      const outcome = await verifier.turn(prompt);

      if (outcome === null) throw new Error("Verification did not finish.");

      return outcome.text;
    },
  });

  if (verifying) {
    const verifyEndEvent: Extract<Parameters<ReviewEventSink>[0], { type: "verify_end" }> = {
      type: "verify_end",
      kept: verification.findings.length,
      dropped: verification.dropped.length,
    };

    if (verification.status === "unverified") {
      verifyEndEvent.unverified = verification.note ?? "no reason given";
    }

    emit(verifyEndEvent);
  }

  const judgeable = review.ok && review.partial !== true && (input.openThreads ?? []).length > 0;

  if (judgeable) verifyDeadline = Date.now() + VERIFY_TIME_LIMIT_MS;

  const judgement = await applyJudgement({
    threads: judgeable ? (input.openThreads ?? []) : [],
    diffContext: buildDiffContext(input.openThreads ?? [], input.files),
    canContinue: () => budget.canStartBatch().ok,
    runJudge: async (prompt) => {
      if (verifyRunner.backend === undefined)
        throw new Error("No model adapter is available for thread judging.");

      const judgeOptions: Parameters<ReviewBackend["createConversation"]>[0] = {
        instructions: JUDGE_INSTRUCTIONS,
        tools: buildReviewerToolDefinitions({
          checkoutRoot: input.checkoutRoot,
          files: input.files,
          fileContents: input.fileContents ?? {},
          pr: { title: input.title, ...input.pr },
          discussion: input.discussion,
          onToolCall: (name, detail) => emit({ type: "tool", name: `judge ${name}`, detail }),
          isNearBudget,
        }),
        maxTurns: Math.min(input.config.max_turns, VERIFY_MAX_TURNS),
        maxTokens: 4096,
        outputSchema: JudgeResultSchema,
        startGuard: verifyRunner.startGuard,
        onUsage: verifyRunner.recordTurn,
      };

      if (input.reasoningEffort) {
        judgeOptions.reasoningEffort = input.reasoningEffort;
      }

      const judge = verifyRunner.backend.createConversation(judgeOptions);
      const outcome = await judge.turn(prompt);

      if (outcome === null) throw new Error("Thread judging did not finish.");

      return outcome.text;
    },
  });
  const validated = validateFindings(
    verification.findings,
    input.anchorFiles ?? input.files,
    input.config,
  );
  const deduped = filterDuplicates(
    [...validated.inline, ...validated.single].map((entry) => entry.finding),
    input.priorFingerprints ?? new Set(),
  );
  const kept = new Set(deduped.kept);
  const belowSeverity = validated.dropped.filter(
    (entry) => entry.reason === "below_min_severity",
  ).length;
  const lowConfidence = validated.dropped.filter(
    (entry) => entry.reason === "low_confidence",
  ).length;

  if (belowSeverity + lowConfidence + deduped.duplicates.length > 0)
    emit({
      type: "filtered",
      belowSeverity,
      lowConfidence,
      duplicates: deduped.duplicates.length,
    });

  const findings = [...validated.inline, ...validated.single]
    .map((entry) => entry.finding)
    .concat(validated.generalNotes.map((entry) => entry.finding));
  const inlineKept = validated.inline.filter((entry) => kept.has(entry.finding));
  const singleKept = validated.single.filter((entry) => kept.has(entry.finding));
  const generalNotes = [
    ...merged.generalNotes,
    ...validated.generalNotes.map(
      ({ finding }) => `${finding.path}:${finding.line}: ${finding.body}`,
    ),
  ];
  emit({
    type: "done",
    inline: inlineKept.length + singleKept.length,
    notes: generalNotes.length,
  });
  const optionalFields: {
    reviewError?: string;
    repairAttempted?: true;
    reviewNote?: string;
    finishReason?: string;
    outputChars?: number;
    judgementNote?: string;
    notReviewed?: Array<{ path: string; reason: string }>;
  } = {};

  if (!review.ok) {
    optionalFields.reviewError = review.error.slice(0, 1000);

    if (review.repairAttempted === true) {
      optionalFields.repairAttempted = true;
    }
  } else if (review.partial === true && review.note !== undefined) {
    optionalFields.reviewNote = review.note;
  }

  if (review.finishReason !== undefined) {
    optionalFields.finishReason = review.finishReason;
  }

  if (review.outputChars !== undefined) {
    optionalFields.outputChars = review.outputChars;
  }

  if (judgement.note !== undefined) {
    optionalFields.judgementNote = judgement.note;
  }

  if (failedShardFiles.length > 0) {
    optionalFields.notReviewed = failedShardFiles;
  }

  return {
    summary: merged.summaries.join(" "),
    changes: merged.changes,
    ...validated,
    findings,
    inline: inlineKept,
    single: singleKept,
    generalNotes,
    usage: budget.summary(),
    partial: merged.partial || budget.summary().partial,
    failed: !review.ok && review.error !== "Review budget reached.",
    unverified: verification.status === "unverified",
    duplicates: deduped.duplicates.length,
    judgements: judgement.judged,
    shards: sharding.shards.length,
    ...optionalFields,
  };
}
export type ReviewPipelineResult = Awaited<ReturnType<typeof runReviewPipeline>>;
