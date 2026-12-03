import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { z } from "zod";
import {
  buildActionOutputs,
  buildReviewPlan,
  decideEvent,
  decideExitCode,
  cancelsInProgress,
  decideSkip,
  extractLastSha,
  isProgressBody,
  renderInterruptedBody,
  renderSummaryBody,
  selectThreadsToResolve,
  type PriceCatalog,
  fetchGatewayCatalog,
  fetchPullFiles,
  formatReviewEvent,
  initialProgress,
  loadConfig,
  parsePriorFingerprints,
  sanitizeForPosting,
  redactSecrets,
  renderJobSummaryMarkdown,
  resolveConfig,
  resolvePricing,
  SUMMARY_MARKER,
} from "@anvia/hammer-core";
import {
  createCompletionModel,
  loadReviewSkills,
  parseModelRefWithBase,
  readFile as readCheckoutFile,
  fitDiff,
  runReviewPipeline,
  type ReviewBackend,
  type PromptGuidelines,
  type ReviewPipelineInput,
} from "@anvia/hammer-agents";
import { createClaudeSdkBackend, type ClaudeQueryFn } from "@anvia/hammer-claude";
import { createCodexBackend, type CodexExecFn } from "@anvia/hammer-codex";
import { checkoutHead } from "./checkout";
import { provisionClaudeBinary } from "./claude-binary";
import { codexTokenValues, parseCodexAuth, seedCodexHome } from "./codex-auth";
import { provisionCodexBinary } from "./codex-binary";
import { startCodexToolHost, type CodexToolHost } from "./codex-tool-host";
import { stageRepoSkills } from "./repo-skills";
import { GitHub, proxiedFetch, type GitHubPort, type IssueComment } from "./github";
import { configOverrides, readInputs, type ActionInputs } from "./inputs";
import { requestPlatformToken } from "./platform";
import { createProgressReporter, type ProgressReporter } from "./progress";
import { createCommentStatus, type CommentStatus } from "./status";
import { createRunComment, publishReview, type PublishTarget, type RunComment } from "./publish";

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
const DEFAULT_SKILLS_DIRECTORY = fileURLToPath(new URL("../../../skills", import.meta.url));

const CLAUDE_CHILD_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "TZ",
  "TERM",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
] as const;

const CODEX_CHILD_ENV = [
  "PATH",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "TZ",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
] as const;

export function codexEnv(
  env: NodeJS.ProcessEnv,
  codexHome: string,
): Record<string, string | undefined> {
  const child: Record<string, string | undefined> = {};
  for (const name of CODEX_CHILD_ENV) {
    const value = env[name];

    if (value !== undefined) child[name] = value;
  }
  child["CODEX_HOME"] = codexHome;
  child["HOME"] = codexHome;
  return child;
}

export function codexMcpEntry(): string {
  return fileURLToPath(new URL("./codex-mcp.js", import.meta.url));
}

export function codexSecrets(raw: string): string[] {
  try {
    return codexTokenValues(parseCodexAuth(raw));
  } catch {
    return [];
  }
}

export function claudeSdkEnv(
  env: NodeJS.ProcessEnv,
  oauthToken: string,
): Record<string, string | undefined> {
  const child: Record<string, string | undefined> = {};
  for (const name of CLAUDE_CHILD_ENV) {
    const value = env[name];

    if (value !== undefined) child[name] = value;
  }
  child["CLAUDE_CODE_OAUTH_TOKEN"] = oauthToken;
  return child;
}
const eventSchema = z
  .object({
    sender: z.object({ login: z.string(), type: z.string() }).optional(),
    comment: z.object({ id: z.number().int().positive() }).passthrough().optional(),
  })
  .passthrough();

export async function runAction(
  runtime: ActionRuntime,
  env: NodeJS.ProcessEnv,
  dependencies: ActionDependencies = {},
): Promise<void> {
  let inputs: ActionInputs | undefined;
  let github: GitHubPort | undefined;
  let target: PublishTarget | undefined;
  let comments: IssueComment[] = [];
  let identity = "";
  let trustedLogins = new Set<string>();
  let githubToken = "";
  let progress: ProgressReporter | undefined;
  let runComment: RunComment | undefined;
  let commentStatus: CommentStatus | undefined;
  let toolHost: CodexToolHost | undefined;
  const isHammerAuthor = (login?: string | null): boolean =>
    login != null && trustedLogins.has(login.toLowerCase());
  const modelSecrets = (): string[] => [
    runtime.getInput("api-key"),
    runtime.getInput("oauth-token"),
    runtime.getInput("codex-auth-json"),
    env.CLAUDE_CODE_OAUTH_TOKEN ?? "",
    ...codexSecrets(runtime.getInput("codex-auth-json")),
  ];
  const secretValues = (): string[] => [
    ...modelSecrets(),
    runtime.getInput("hammer-api-key"),
    runtime.getInput("github-token"),
    githubToken,
  ];
  const cleanError = (error: unknown): string => {
    let message: string;

    if (error instanceof z.ZodError) {
      message = error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
    } else if (error instanceof Error) {
      message = error.message;
    } else {
      message = String(error);
    }

    for (const value of secretValues()) {
      if (value) message = message.split(value).join("[redacted]");
    }
    return redactSecrets(message);
  };
  const clearStaleProgress = async (reason: string): Promise<void> => {
    if (!github || !target || !identity || progress) return;

    const stale = comments.filter(
      (comment) =>
        isHammerAuthor(comment.user?.login) &&
        comment.body?.includes(SUMMARY_MARKER) &&
        isProgressBody(comment.body),
    );
    for (const comment of stale) {
      const body = renderInterruptedBody({
        reason,
        lastSha: extractLastSha(comment.body ?? ""),
      });
      try {
        await createRunComment(github, target, secretValues(), comment.id).write(body);
        comment.body = body;
      } catch (error) {
        runtime.warning(`Could not clear the stale progress comment: ${cleanError(error)}`);
      }
    }
  };
  const warnWithoutCancel = async (owner: string, repo: string): Promise<void> => {
    const path = env.GITHUB_WORKFLOW_REF?.split("@", 1)[0]?.split("/").slice(2).join("/");
    const sha = env.GITHUB_WORKFLOW_SHA;

    if (
      !github ||
      !path ||
      !sha ||
      env.GITHUB_WORKFLOW_REF?.startsWith(`${owner}/${repo}/`) !== true
    )
      return;

    try {
      const workflow = await github.content(owner, repo, path, sha);

      if (workflow !== undefined && cancelsInProgress(workflow) === false)
        runtime.warning(
          "[hammer] The workflow has no concurrency group with cancel-in-progress: true. Overlapping pushes run in parallel and spend tokens on reviews that are discarded.",
        );
    } catch {}
  };
  const skip = async (reason: string): Promise<void> => {
    await clearStaleProgress(reason);
    runtime.notice(`[hammer] ${reason}`);
    await runtime.summary(renderJobSummaryMarkdown({ skipped: { reason } }));
    for (const [key, value] of Object.entries(buildActionOutputs({ findings: [] })))
      runtime.setOutput(key, value);
  };
  try {
    if (
      env.GITHUB_EVENT_NAME !== "pull_request" &&
      env.GITHUB_EVENT_NAME !== "pull_request_target" &&
      env.GITHUB_EVENT_NAME !== "issue_comment"
    ) {
      await skip(`event ${env.GITHUB_EVENT_NAME ?? "unknown"} is not a review trigger`);
      return;
    }

    for (const name of [
      "api-key",
      "oauth-token",
      "github-token",
      "hammer-api-key",
      "codex-auth-json",
    ]) {
      const secret = runtime.getInput(name);

      if (secret) runtime.setSecret(secret);
    }

    if (env.CLAUDE_CODE_OAUTH_TOKEN) runtime.setSecret(env.CLAUDE_CODE_OAUTH_TOKEN);

    for (const value of codexSecrets(runtime.getInput("codex-auth-json"))) runtime.setSecret(value);
    inputs = readInputs(runtime.getInput);
    githubToken = inputs["github-token"];
    let botLogin = inputs["bot-login"].trim();
    let platformTokenUsed = false;

    if (!botLogin && inputs["platform-url"]) {
      const platform = await (dependencies.platformToken ?? requestPlatformToken)({
        platformUrl: inputs["platform-url"],
        apiKey: inputs["hammer-api-key"] || undefined,
        env,
        request: proxiedFetch,
        setSecret: runtime.setSecret,
      });

      if (platform.ok) {
        githubToken = platform.value.token;
        botLogin = platform.value.login.trim();
        platformTokenUsed = true;
        runtime.info(`[hammer] posting as ${botLogin}`);
      } else {
        runtime.info(`[hammer] posting as the workflow token: ${platform.reason}`);
      }
    }

    const eventPath = z.string().min(1).parse(env.GITHUB_EVENT_PATH);
    const payload = eventSchema.parse(JSON.parse(await readFile(eventPath, "utf8")));
    github = dependencies.github ?? new GitHub(githubToken, z.url().parse(env.GITHUB_API_URL));
    const decision = await decideEvent({
      eventName: env.GITHUB_EVENT_NAME,
      payload,
      reviewDrafts: true,
      getPermission: ({ owner, repo, username }) => github!.permission(owner, repo, username),
    });
    runtime.info(decision.log);

    if (!decision.run) {
      if (decision.reason === "insufficient_permission" && payload.comment)
        await github.react(
          z.string().parse((payload.repository as { owner?: { login?: string } })?.owner?.login),
          z.string().parse((payload.repository as { name?: string })?.name),
          payload.comment.id,
        );

      await skip(decision.message);
      return;
    }

    const { owner, repo, prNumber } = decision;
    await warnWithoutCancel(owner, repo);
    const pr = await github.pull(owner, repo, prNumber);

    if (pr.state !== "open") {
      await skip("pull request is closed");
      return;
    }

    const fork = pr.head.repo?.full_name !== pr.base.repo.full_name;
    const viaTarget = decision.kind === "pull_request" && decision.source === "pull_request_target";

    if (decision.kind === "pull_request" && fork && !viaTarget) {
      await skip(
        "Fork PRs are reviewed on a maintainer's /hammer review command; no automatic review is run.",
      );
      return;
    }

    if (decision.kind === "pull_request" && decision.headSha && decision.headSha !== pr.head.sha) {
      await skip("A newer head commit has superseded this event.");
      return;
    }

    target = {
      owner,
      repo,
      number: prNumber,
      headSha: pr.head.sha,
      repoUrl: `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${owner}/${repo}`,
    };

    if (env.GITHUB_SERVER_URL) target.serverUrl = env.GITHUB_SERVER_URL;

    identity = botLogin || (await github.identity());
    trustedLogins = new Set([identity.toLowerCase()]);

    if (platformTokenUsed) trustedLogins.add("github-actions[bot]");

    runComment = createRunComment(github, target, secretValues());
    comments = await github.comments(owner, repo, prNumber);

    if (
      decision.kind === "comment" &&
      decision.command.toLowerCase().split(/\s/, 1)[0] === "help"
    ) {
      await github.createComment(
        owner,
        repo,
        prNumber,
        "Hammer commands: /hammer review — review the whole PR; /hammer review <instruction> — focus the review; /hammer help — show this help. Commands require write access.",
      );
      return;
    }

    const rawConfig = await github.content(owner, repo, inputs["config-path"], pr.base.sha);
    const config = resolveConfig(
      loadConfig(rawConfig, { source: inputs["config-path"], onWarning: runtime.warning }),
      configOverrides(inputs),
    );

    if (pr.draft && !config.review_drafts) {
      await skip("pull request is a draft and review_drafts is off");
      return;
    }

    const mergeFromBase =
      decision.kind === "pull_request" &&
      decision.action === "synchronize" &&
      (await github.parents(owner, repo, pr.head.sha)).slice(1).includes(pr.base.sha);
    const skipped = decideSkip({
      labels: pr.labels.map((label) => label.name),
      title: pr.title,
      authorLogin: pr.user.login,
      sender: payload.sender ?? { login: "unknown" },
      isMergeFromBase: mergeFromBase,
      remainingFileCount: 1,
      ignoreAuthors: config.ignore_authors,
      reviewBotPushes: config.review_bot_pushes,
    });

    if (skipped.skip) {
      await skip(skipped.reason ?? "review skipped");
      return;
    }

    const claudeSdk = inputs.client === "claude-agent-sdk";
    const codex = inputs.client === "codex";
    const subscription = claudeSdk || codex;
    const oauthToken = (inputs["oauth-token"] || env.CLAUDE_CODE_OAUTH_TOKEN || "").trim();

    if (claudeSdk) {
      if (oauthToken === "")
        throw new Error(
          'Claude subscription token missing: run "claude setup-token" and pass the output as the oauth-token input (or the CLAUDE_CODE_OAUTH_TOKEN secret), or use client: anthropic/openai/gemini with an api-key.',
        );
    }

    if (codex) {
      if (inputs.model.trim() === "")
        throw new Error(
          'Model missing: client codex has no default model. Set model to the Codex model id you want the review to run on (such as gpt-5.1-codex), and pass the session from "codex login --device-auth" as codex-auth-json.',
        );

      if (inputs["codex-auth-json"].trim() === "")
        throw new Error(
          'Codex ChatGPT login missing: run "codex login --device-auth" on your own machine, store the ~/.codex/auth.json it writes as the repository secret behind the codex-auth-json input, and update the secret when the session expires.',
        );
    }

    if (!subscription && !inputs["api-key"]) throw new Error("API key missing or rejected.");

    const modelRef = `${inputs.client}/${inputs.model}`;
    const ref = subscription ? undefined : parseModelRefWithBase(modelRef, inputs["base-url"]);

    if (ref !== undefined && !ref.ok)
      throw new Error(ref.issues.map((issue) => issue.message).join("; "));

    if (inputs["lens-endpoint"] || inputs["otel-endpoint"])
      throw new Error("Tracing endpoints are not wired yet; omit them for this preview.");

    let files = await fetchPullFiles((page, perPage) =>
      github!.files(owner, repo, prNumber, page, perPage),
    );
    const anchorFiles = files;
    const lastSha = comments
      .flatMap((comment) => {
        if (!isHammerAuthor(comment.user?.login) || !comment.body?.includes(SUMMARY_MARKER))
          return [];

        const sha = extractLastSha(comment.body);
        return sha !== undefined ? [sha] : [];
      })
      .at(-1);

    if (decision.kind === "pull_request" && decision.action === "synchronize" && lastSha) {
      const sha = lastSha;

      if (sha === pr.head.sha) {
        await skip("this head commit was already reviewed");
        return;
      }

      try {
        const comparison = await github.compare(owner, repo, sha, pr.head.sha);

        if (comparison.ancestor && comparison.files.length < 300) files = comparison.files;
      } catch {
        runtime.warning("Incremental comparison failed; reviewing the full PR.");
      }
    }

    const plan = buildReviewPlan(files, {
      ignore: config.ignore,
      include: config.include,
      maxFiles: config.max_files,
      maxDiffLines: config.max_diff_lines,
    });

    if (pr.changed_files > 3000) {
      plan.partial = true;
      plan.notReviewed.push({
        path: `(${pr.changed_files - 3000} more files)`,
        reason:
          "GitHub's API lists at most 3,000 files per PR, so these cannot be named or reviewed",
      });
    }

    if (!plan.reviewFiles.length && !plan.notReviewed.length) {
      await skip("no files remain after filtering");
      return;
    }

    const temp = z.string().min(1).parse(env.RUNNER_TEMP);
    await mkdir(temp, { recursive: true });
    const directory = await mkdtemp(join(temp, "hammer-review-"));
    runtime.saveState("review-directory", directory);
    const runUrl =
      env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
        ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
        : undefined;
    const progressComment = runComment;
    await clearStaleProgress("superseded by a newer run");
    progress = createProgressReporter({
      state: initialProgress({
        files: plan.reviewFiles.length,
        verify: config.verify,
        runUrl,
      }),
      write: (body) => progressComment.write(body),
      warn: runtime.warning,
    });
    await progress.start();

    if (decision.kind === "comment") {
      const commentStatusOptions: Parameters<typeof createCommentStatus>[0] = {
        github,
        owner,
        repo,
        sha: pr.head.sha,
        warn: runtime.warning,
      };

      if (runUrl) commentStatusOptions.runUrl = runUrl;

      commentStatus = createCommentStatus(commentStatusOptions);
      await commentStatus.set("pending", "Review in progress");
    }

    const checkout = join(directory, "head");
    await (dependencies.checkout ?? checkoutHead)(
      {
        directory: checkout,
        repositoryUrl: pr.base.repo.clone_url,
        headSha: pr.head.sha,
        token: githubToken,
      },
      () => github!.archive(owner, repo, pr.head.sha),
      env,
    );
    const guidelines: PromptGuidelines = {};

    if (config.use_repo_guidelines)
      for (const [path, key] of [
        ["AGENTS.md", "agentsMd"],
        ["CLAUDE.md", "claudeMd"],
        ["CONTRIBUTING.md", "contributingMd"],
      ] as const) {
        const value = await github.content(owner, repo, path, pr.base.sha);

        if (value !== undefined) guidelines[key] = value;
      }

    let fileContents: Record<string, string> = {};
    for (const file of plan.reviewFiles) {
      const content = await readCheckoutFile(checkout, file.filename);

      if (content.ok) fileContents[file.filename] = content.text.replace(/^\d+: /gm, "");
    }
    const fitted = fitDiff(plan.reviewFiles, fileContents, config.max_diff_tokens);

    if (fitted.stage !== "full") {
      runtime.info(
        `[hammer] diff fitted to ${config.max_diff_tokens} tokens (${fitted.stage}): ${fitted.files.length} of ${plan.reviewFiles.length} files, ~${fitted.tokens} tokens`,
      );
      plan.reviewFiles = fitted.files;
      fileContents = fitted.contents;

      if (fitted.omitted.length > 0) {
        plan.notReviewed.push(...fitted.omitted);
        plan.partial = true;
      }
    }

    const hammerComments = (await github.reviewComments(owner, repo, prNumber)).filter(
      (comment) => isHammerAuthor(comment.user?.login) && comment.body?.includes("<!-- hammer:fp="),
    );
    const threads = await github
      .reviewThreads(owner, repo, prNumber, runtime.warning)
      .catch((error: unknown) => {
        runtime.warning(
          `Resolved threads unavailable; continuing without them: ${cleanError(error)}`,
        );
        return [];
      });
    const resolvedIds = new Set(
      threads.filter((thread) => thread.resolved).flatMap((thread) => thread.commentIds),
    );
    const prior = hammerComments.filter((comment) => !resolvedIds.has(comment.id));
    const resolved = hammerComments.filter((comment) => resolvedIds.has(comment.id));
    const toFinding = (comment: (typeof hammerComments)[number]) => ({
      path: comment.path,
      line: comment.line ?? comment.original_line ?? 1,
      title: "Previous finding",
      body: comment.body ?? "",
    });
    const commentById = new Map(hammerComments.map((comment) => [comment.id, comment]));
    const openThreads = threads.flatMap((thread) => {
      const first = thread.commentIds[0];
      const comment = first === undefined ? undefined : commentById.get(first);
      const outdatedHere =
        thread.outdated && plan.reviewFiles.some((file) => file.filename === thread.path);
      return thread.resolved || outdatedHere || comment === undefined
        ? []
        : [
            {
              id: thread.id,
              path: thread.path,
              line: comment.line ?? comment.original_line ?? 1,
              body: comment.body ?? "",
            },
          ];
    });
    const instruction =
      decision.kind === "comment" ? decision.command.replace(/^review\s*/i, "") : "";
    const gatewayCatalog =
      ref?.value.provider === "openai-compatible" && inputs["base-url"]
        ? await (
            dependencies.fetchPricing ??
            ((baseUrl, apiKey) => fetchGatewayCatalog(baseUrl, apiKey, proxiedFetch))
          )(inputs["base-url"], inputs["api-key"])
        : undefined;
    const pricing = subscription
      ? (): number => 0
      : resolvePricing(modelRef, inputs.pricing || undefined, gatewayCatalog);
    const bundledSkills = dependencies.skillsDirectory ?? DEFAULT_SKILLS_DIRECTORY;
    const skillsWarning = (error: unknown): undefined => {
      runtime.warning(`Review skills unavailable; continuing without them: ${cleanError(error)}`);
      return undefined;
    };
    let skills = await loadReviewSkills(bundledSkills).catch(skillsWarning);

    if (skills !== undefined && config.use_repo_skills) {
      try {
        const staged = await stageRepoSkills(
          {
            directory: (path) => github!.directory(owner, repo, path, pr.base.sha),
            content: (path) => github!.content(owner, repo, path, pr.base.sha),
          },
          bundledSkills,
          join(directory, "skills"),
          runtime.warning,
        );

        if (staged.names.length > 0) {
          skills = await loadReviewSkills(staged.directory, {
            repoSkillNames: staged.names,
          });
        }
      } catch (error) {
        runtime.warning(
          `Repository skills unavailable; continuing with bundled skills: ${cleanError(error)}`,
        );
      }
    }

    if (skills?.skills.length)
      runtime.info(`[hammer] skills: ${skills.skills.map((entry) => entry.name).join(", ")}`);

    let backend: ReviewBackend | undefined = dependencies.backend;

    if (claudeSdk && backend === undefined) {
      const configuredPath = (inputs["claude-path"] || env.CLAUDE_CODE_PATH || "").trim();
      const executablePath =
        configuredPath !== ""
          ? configuredPath
          : await provisionClaudeBinary({ temp, log: (message) => runtime.info(message) });
      const configDir = join(directory, "claude-config");
      await mkdir(configDir, { recursive: true });
      runtime.info(`[hammer] claude-agent-sdk: model ${inputs.model}, binary ${executablePath}`);
      const claudeOptions: Parameters<typeof createClaudeSdkBackend>[0] = {
        model: inputs.model,
        executablePath,
        cwd: checkout,
        configDir,
        env: claudeSdkEnv(env, oauthToken),
      };

      if (dependencies.claudeQuery !== undefined) claudeOptions.query = dependencies.claudeQuery;

      backend = createClaudeSdkBackend(claudeOptions);
    }

    if (codex && backend === undefined) {
      const credentials = parseCodexAuth(inputs["codex-auth-json"]);
      const configuredPath = (inputs["codex-path"] || env.CODEX_PATH || "").trim();
      const executablePath =
        configuredPath !== ""
          ? configuredPath
          : await provisionCodexBinary({ temp, log: (message) => runtime.info(message) });
      const codexHome = await seedCodexHome(directory, credentials);
      const workDirectory = join(directory, "codex");
      const host = await startCodexToolHost();
      toolHost = host;
      runtime.info(`[hammer] codex: model ${inputs.model}, binary ${executablePath}`);
      const codexOptions: Parameters<typeof createCodexBackend>[0] = {
        model: inputs.model,
        executablePath,
        cwd: checkout,
        workDirectory,
        env: codexEnv(env, codexHome.directory),
        mcpServer: {
          command: process.execPath,
          args: [codexMcpEntry()],
          env: {},
        },
        toolSession: (tools) => host.session(tools),
      };

      if (dependencies.codexExec !== undefined) codexOptions.exec = dependencies.codexExec;

      backend = createCodexBackend(codexOptions);
    }

    let result: Awaited<ReturnType<typeof runReviewPipeline>>;
    try {
      const pipelineInput: Parameters<typeof runReviewPipeline>[0] = {
        title: pr.title,
        body: pr.body,
        files: plan.reviewFiles,
        anchorFiles,
        config,
        guidelines,
        fileContents,
        instruction,
        checkoutRoot: checkout,
        discussion: {
          title: pr.title,
          body: pr.body,
          comments: comments
            .slice(-20)
            .map((comment) => ({ author: comment.user?.login ?? "unknown", body: comment.body })),
        },
        modelRef,
        onEvent: (event) => {
          runtime.info(formatReviewEvent(event));
          progress?.onEvent(event);
        },
        priorFingerprints: parsePriorFingerprints(
          hammerComments.map((comment) => comment.body ?? ""),
        ),
        prior: prior.map(toFinding),
        resolved: resolved.map(toFinding),
        openThreads: instruction === "" && !plan.partial ? openThreads : [],
      };

      if (pricing) pipelineInput.pricing = pricing;

      if (skills) pipelineInput.skills = skills;

      if (inputs["base-url"]) pipelineInput.baseUrl = inputs["base-url"];

      if (inputs["reasoning-effort"]) pipelineInput.reasoningEffort = inputs["reasoning-effort"];

      if (backend !== undefined) {
        pipelineInput.backend = backend;
      } else if (dependencies.model !== undefined) {
        pipelineInput.model = dependencies.model;
      } else {
        pipelineInput.model = createCompletionModel(ref!.value, {
          apiKey: inputs["api-key"],
          nativeJsonSchema: inputs["native-json-schema"],
        });
      }

      result = await runReviewPipeline(pipelineInput);
    } finally {
      await toolHost?.close();
      toolHost = undefined;
    }

    if (result.judgementNote !== undefined) {
      runtime.warning(
        `Thread judging did not finish (${cleanError(result.judgementNote)}); open threads without outdated lines were left open.`,
      );
    }

    await progress.settle();

    if (result.notReviewed !== undefined) {
      plan.notReviewed.push(...result.notReviewed);
      plan.partial = true;
    }

    const current = await github.pull(owner, repo, prNumber);

    if (
      current.head.sha !== target.headSha ||
      current.base.sha !== pr.base.sha ||
      current.state !== "open"
    ) {
      await commentStatus?.set("error", "Discarded: the pull request changed during the review");
      await skip("pull request changed while reviewing; discarding stale results");
      return;
    }

    const resolveFixed = async (): Promise<number> => {
      const opening = new Map(hammerComments.map((comment) => [comment.id, comment.body ?? ""]));
      const candidates = threads.flatMap((thread) => {
        const first = thread.commentIds[0];
        const body = first === undefined ? undefined : opening.get(first);
        return thread.resolved || body === undefined
          ? []
          : [{ id: thread.id, path: thread.path, outdated: thread.outdated, body }];
      });
      const reviewedPaths = new Set(
        plan.reviewFiles.flatMap((file) =>
          file.previous_filename ? [file.filename, file.previous_filename] : [file.filename],
        ),
      );
      const ids = selectThreadsToResolve({
        threads: candidates,
        reviewedPaths,
        judgedFixed: new Set(result.judgements.flatMap((entry) => (entry.fixed ? [entry.id] : []))),
        reported: [...result.findings, ...result.dropped.map((entry) => entry.finding)],
        complete:
          instruction === "" &&
          !result.partial &&
          !plan.partial &&
          result.reviewError === undefined &&
          !result.failed,
      });
      let resolvedCount = 0;
      for (const id of ids) {
        try {
          await github!.resolveThread(id);
          resolvedCount += 1;
        } catch (error) {
          runtime.warning(`Could not resolve a fixed thread: ${cleanError(error)}`);
          break;
        }
      }
      return resolvedCount;
    };
    const publishTarget = { ...target };

    if (runUrl) publishTarget.runUrl = runUrl;

    const published = await publishReview(
      github,
      publishTarget,
      runComment!,
      plan,
      result,
      modelRef,
      secretValues(),
      resolveFixed,
    );
    const resultPath = join(directory, "result.json");
    await writeFile(
      resultPath,
      `${JSON.stringify({ ...result, findings: published.findings, headSha: target.headSha }, null, 2)}\n`,
      { mode: 0o600 },
    );
    const outputs = buildActionOutputs({
      findings: published.findings,
      tokens: result.usage.tokens,
      costUsd: result.usage.costUsd,
      resultPath,
      reviewUrl: published.reviewUrl,
    });
    for (const [key, value] of Object.entries(outputs)) runtime.setOutput(key, value);
    const sanitizeOptions: NonNullable<Parameters<typeof sanitizeForPosting>[1]> = {
      secrets: secretValues(),
    };

    if (env.GITHUB_SERVER_URL) sanitizeOptions.serverUrl = env.GITHUB_SERVER_URL;

    const jobSummaryInput: Parameters<typeof renderJobSummaryMarkdown>[0] = {
      postedInline: published.postedInline,
      generalNotes: result.generalNotes.length,
      filesReviewed: plan.reviewFiles.map((file) => file.filename),
      filesNotReviewed: plan.notReviewed,
      tokens: result.usage.tokens,
      costUsd: result.usage.costUsd,
      partial: plan.partial || result.partial,
      modelSummary: sanitizeForPosting(result.summary, sanitizeOptions),
    };

    if (
      result.reviewError !== undefined ||
      result.finishReason !== undefined ||
      result.outputChars !== undefined
    ) {
      const parts: string[] = [];

      if (result.finishReason !== undefined) parts.push(`finish ${result.finishReason}`);

      if (result.outputChars !== undefined) parts.push(`${result.outputChars} chars`);

      if (result.reviewNote !== undefined) {
        parts.push(result.reviewNote);
      } else if (result.reviewError !== undefined && result.repairAttempted === true) {
        parts.push("repair attempted");
      }

      jobSummaryInput.partialReason = parts.join(" · ");
    }

    await runtime.summary(renderJobSummaryMarkdown(jobSummaryInput));
    const gate = decideExitCode({
      failOn: config.fail_on,
      findings: published.findings,
      failOnError: inputs.fail_on_error,
      errored: result.failed,
    });
    const failure = gate.ok && gate.exitCode ? gate.reason : undefined;
    await commentStatus?.set(
      failure ? "failure" : "success",
      failure ?? `${published.findings.length} findings`,
    );

    if (failure) runtime.setFailed(failure);
  } catch (error) {
    await progress?.settle();
    await commentStatus?.set("failure", "Review failed; see the run log");
    const message = cleanError(error);
    runtime.warning(`[hammer] ${message}`);
    await runtime.summary(renderJobSummaryMarkdown({ error: message }));

    if (runComment) {
      const runUrl =
        env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
          ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
          : undefined;
      try {
        const errorSummaryInput: Parameters<typeof renderSummaryBody>[0] = {
          files: [],
          error: message,
        };

        if (runUrl) errorSummaryInput.runUrl = runUrl;

        await runComment.write(renderSummaryBody(errorSummaryInput));
      } catch (postError) {
        runtime.warning(`Could not publish error summary: ${cleanError(postError)}`);
      }
    }

    for (const [key, value] of Object.entries(buildActionOutputs({ findings: [] })))
      runtime.setOutput(key, value);

    if (inputs?.fail_on_error ?? runtime.getInput("fail_on_error") === "true")
      runtime.setFailed(message);
  }
}
