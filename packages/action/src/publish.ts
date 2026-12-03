import {
  fingerprints,
  formatInlineBody,
  postPullReview,
  renderReviewBody,
  renderSummaryBody,
  upsertSummaryComment,
  type Finding,
  type ReviewPlan,
} from "@anvia/hammer-core";
import type { ReviewPipelineResult } from "@anvia/hammer-agents";
import type { GitHubPort } from "./github";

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

export function createRunComment(
  github: GitHubPort,
  target: PublishTarget,
  secrets: readonly string[] = [],
  existingId?: number,
): RunComment {
  let id = existingId;
  return {
    async write(body) {
      const sanitizeOptions: NonNullable<
        NonNullable<Parameters<typeof upsertSummaryComment>[4]>["sanitizeOptions"]
      > = {
        owner: target.owner,
        repo: target.repo,
        secrets,
      };

      if (target.serverUrl !== undefined) sanitizeOptions.serverUrl = target.serverUrl;

      const written = await upsertSummaryComment(
        id,
        (text) => github.createSummary(target.owner, target.repo, target.number, text),
        (commentId, text) => github.updateSummary(target.owner, target.repo, commentId, text),
        body,
        { sanitizeOptions },
      );
      id = written.id;
    },
  };
}

export async function publishReview(
  github: GitHubPort,
  target: PublishTarget,
  runComment: RunComment,
  plan: ReviewPlan,
  result: ReviewPipelineResult,
  model: string,
  secrets: readonly string[] = [],
  resolveFixed: () => Promise<number> = async () => 0,
): Promise<{ findings: Finding[]; reviewUrl: string; postedInline: number }> {
  const placed = [...result.inline, ...result.single];
  const notes = [...result.generalNotes];
  let reviewUrl = "";
  let postedInline = placed.length;

  if (placed.length) {
    const sanitizeOptions: NonNullable<Parameters<typeof postPullReview>[1]["sanitizeOptions"]> = {
      owner: target.owner,
      repo: target.repo,
      secrets,
    };

    if (target.serverUrl !== undefined) sanitizeOptions.serverUrl = target.serverUrl;

    const posted = await postPullReview(
      {
        owner: target.owner,
        repo: target.repo,
        pullNumber: target.number,
        commitId: target.headSha,
        body: renderReviewBody({
          findings: placed.map((entry) => entry.finding),
          changes: result.changes,
          summary: result.summary,
          model,
          runUrl: target.runUrl,
        }),
        inline: placed.map((entry) => {
          const finding = entry.finding;
          const suggestion = entry.suggestionKept ? finding.suggestion : undefined;
          const comment: Parameters<typeof postPullReview>[0]["inline"][number] = {
            path: finding.path,
            line: entry.line,
            body: formatInlineBody(finding, suggestion),
            fingerprints: fingerprints(finding.path, finding.body, finding.suggestion),
          };

          if (entry.startLine < entry.line) comment.start_line = entry.startLine;

          return comment;
        }),
      },
      {
        sanitizeOptions,
        createReview: async (payload) => {
          reviewUrl = (await github.review(payload)).html_url;
        },
      },
    );

    if (!posted.ok) throw new Error(posted.message);

    postedInline -= posted.movedToSummary.length;
    for (const entry of posted.movedToSummary) {
      notes.push(`${entry.path}:${entry.line}: ${entry.body}`);
    }
  }

  const findings = result.findings;
  const resolvedThreads = await resolveFixed();
  const summaryInput: Parameters<typeof renderSummaryBody>[0] = {
    files: plan.reviewFiles.map((file) => ({
      path: file.filename,
      status: file.status,
      previousPath: file.previous_filename,
    })),
    skipped: plan.skippedFiles,
    notReviewed: plan.notReviewed,
    findings,
    summary: result.summary,
    generalNotes: notes,
    model,
    tokens: result.usage.tokens,
    costUsd: result.usage.costUsd,
    partial: result.partial || plan.partial,
    unverified: result.unverified,
  };

  if (result.dropped.length > 0) {
    summaryInput.filtered = result.dropped.flatMap((entry) => {
      if (entry.reason !== "below_min_severity" && entry.reason !== "low_confidence") return [];

      const label = entry.reason === "below_min_severity" ? "below min severity" : "low confidence";
      return [
        {
          path: `${entry.finding.path}:${entry.finding.line}`,
          reason: `${label}: ${entry.finding.title}`,
        },
      ];
    });
  }

  if (result.duplicates > 0) summaryInput.duplicates = result.duplicates;

  if (resolvedThreads > 0) summaryInput.resolvedThreads = resolvedThreads;

  if (!result.partial && !plan.partial) summaryInput.headSha = target.headSha;

  if (target.repoUrl !== undefined) summaryInput.repoUrl = target.repoUrl;

  if (result.finishReason !== undefined) summaryInput.finishReason = result.finishReason;

  if (result.outputChars !== undefined) summaryInput.outputChars = result.outputChars;

  if (result.reviewError !== undefined) {
    summaryInput.reviewError = result.reviewError;

    if (result.repairAttempted === true) summaryInput.repairOutcome = "repair attempted";
  } else if (result.reviewNote !== undefined) {
    summaryInput.repairOutcome = result.reviewNote;
  }

  await runComment.write(renderSummaryBody(summaryInput));
  return { findings, reviewUrl, postedInline };
}
