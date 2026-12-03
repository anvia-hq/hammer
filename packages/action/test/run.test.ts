import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fingerprints,
  formatFingerprintComment,
  type CreateReviewPayload,
} from "@anvia/hammer-core";
import type {
  ReviewBackend,
  ReviewConversationOptions,
  ReviewPipelineInput,
} from "@anvia/hammer-agents";
import type { ClaudeQueryFn } from "@anvia/hammer-claude";
import type { CodexExecFn, CodexExecParams } from "@anvia/hammer-codex";
import { claudeSdkEnv, codexEnv, codexMcpEntry, runAction, type ActionRuntime } from "../src/run";
import type { GitHubPort, IssueComment, PullRequest } from "../src/github";
import { cleanup } from "../src/post";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const head = "a".repeat(40);
const base = "b".repeat(40);
const repository = { full_name: "acme/sandbox", clone_url: "https://github.com/acme/sandbox.git" };
const finding = {
  path: "src/a.ts",
  line: 2,
  severity: "high",
  category: "correctness",
  title: "Null dereference",
  body: "When user is null, this throws. Guard before use.",
  details:
    "- `packages/core/src/github/sanitize.ts:2` — reads `user.profile.displayName` before the null check\n\nRequired outcome: the lookup tolerates a missing user.",
  confidence: 0.95,
};

async function fixture(overrides: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "hammer-test-"));
  roots.push(root);
  const eventPath = join(root, "event.json");
  const payload = {
    action: "opened",
    repository: { name: "sandbox", owner: { login: "acme" } },
    sender: { login: "contributor", type: "User" },
    pull_request: { number: 7, head: { sha: head }, draft: false },
  };
  await writeFile(eventPath, JSON.stringify(payload));
  const inputs = {
    client: "openai",
    model: "gpt-4o",
    "api-key": "test-model-key",
    "github-token": "test-github-token",
    verify: "false",
    ...overrides,
  };
  const outputs: Record<string, string> = {};
  const state: Record<string, string> = {};
  const runtime: ActionRuntime = {
    getInput: (key) => inputs[key as keyof typeof inputs] ?? "",
    setSecret: vi.fn(),
    setOutput: (key, value) => {
      outputs[key] = value;
    },
    saveState: (key, value) => {
      state[key] = value;
    },
    info: vi.fn(),
    notice: vi.fn(),
    warning: vi.fn(),
    setFailed: vi.fn(),
    summary: vi.fn(async () => {}),
  };
  const pr: PullRequest = {
    number: 7,
    state: "open",
    title: "Update user lookup",
    body: "PR data",
    draft: false,
    user: { login: "contributor", type: "User" },
    labels: [],
    changed_files: 1,
    head: { sha: head, repo: repository },
    base: { sha: base, repo: repository },
  };
  const posted: CreateReviewPayload[] = [];
  const summaries: string[] = [];
  const comments: IssueComment[] = [];
  const github = {
    permission: vi.fn(async () => "write"),
    identity: vi.fn(async () => "github-actions[bot]"),
    pull: vi.fn(async () => structuredClone(pr)),
    files: vi.fn(async () => [
      {
        filename: "src/a.ts",
        sha: head,
        status: "modified" as const,
        additions: 1,
        deletions: 1,
        changes: 2,
        patch:
          "@@ -1,3 +1,3 @@\n function get(user) {\n-  return user?.name;\n+  return user.name;\n }",
      },
    ]),
    compare: vi.fn(async () => ({ ancestor: true, files: [] })),
    content: vi.fn(
      async (
        _owner: string,
        _repo: string,
        path: string,
        _ref: string,
      ): Promise<string | undefined> => (path === "AGENTS.md" ? "Base branch rule" : undefined),
    ),
    directory: vi.fn(
      async (
        _owner: string,
        _repo: string,
        _path: string,
        _ref: string,
      ): Promise<Array<{ name: string; type: string }> | undefined> => undefined,
    ),
    comments: vi.fn(async () => comments),
    reviewComments: vi.fn<GitHubPort["reviewComments"]>(async () => []),
    reviewThreads: vi.fn<GitHubPort["reviewThreads"]>(async () => []),
    resolveThread: vi.fn(async () => {}),
    parents: vi.fn(async () => [base]),
    review: vi.fn(async (value: CreateReviewPayload) => {
      posted.push(value);
      return { html_url: "https://github.com/acme/sandbox/pull/7#pullrequestreview-1" };
    }),
    createSummary: vi.fn(async (_owner: string, _repo: string, _number: number, body: string) => {
      summaries.push(body);
      return { id: 12 };
    }),
    updateSummary: vi.fn(async (_owner: string, _repo: string, _id: number, body: string) => {
      summaries.push(body);
    }),
    createComment: vi.fn(async () => ({ id: 13 })),
    react: vi.fn(async () => {}),
    archive: vi.fn(async () => Buffer.alloc(0)),
    commitStatus: vi.fn<GitHubPort["commitStatus"]>(async () => {}),
  } satisfies GitHubPort;
  const model: ReviewPipelineInput["model"] = {
    provider: "test",
    modelId: "fake",
    capabilities: {
      streaming: false,
      tools: true,
      toolChoice: true,
      outputSchema: false,
      imageInput: false,
      documentInput: false,
      reasoning: false,
    },
    completion: vi.fn(async () => ({
      choice: [
        {
          type: "text" as const,
          text: JSON.stringify({
            summary: "Changes user lookup",
            changes: ["Reworked the user lookup"],
            findings: [finding],
            generalNotes: [],
          }),
        },
      ],
      usage: {
        inputTokens: 20,
        outputTokens: 10,
        totalTokens: 30,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
      rawResponse: {},
    })),
  };
  const checkout = vi.fn(async (options: { directory: string }) => {
    await mkdir(join(options.directory, "src"), { recursive: true });
    await writeFile(
      join(options.directory, "src/a.ts"),
      "function get(user) {\n  return user.name;\n}\n",
    );
  });
  const env: NodeJS.ProcessEnv = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_API_URL: "https://api.github.com",
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_REPOSITORY: "acme/sandbox",
    GITHUB_RUN_ID: "123",
    RUNNER_TEMP: root,
    CLAUDE_CODE_OAUTH_TOKEN: undefined as string | undefined,
  };
  return {
    root,
    eventPath,
    payload,
    runtime,
    outputs,
    state,
    pr,
    posted,
    summaries,
    comments,
    github,
    model,
    checkout,
    env,
    run: (extra: Partial<Parameters<typeof runAction>[2]> = {}) =>
      runAction(runtime, env, { github, model, checkout, ...extra }),
  };
}

describe("Action review flow", () => {
  it("reviews a PR through the real agent and publishes a pinned COMMENT review, summary, outputs and result", async () => {
    const f = await fixture({ fail_on: "high" });
    await f.run();
    expect(f.posted).toHaveLength(1);
    expect(f.posted[0]).toMatchObject({
      event: "COMMENT",
      commit_id: head,
      comments: [{ path: "src/a.ts", line: 2, side: "RIGHT" }],
    });
    expect(f.posted[0]?.comments[0]?.body).toContain("<!-- hammer:fp=");
    expect(f.posted[0]?.body.startsWith("> [!CAUTION]\n> 1 high-severity finding")).toBe(true);
    expect(f.posted[0]?.body).toContain(
      "**Reviewed changes**\n\nChanges user lookup\n\n- Reworked the user lookup",
    );
    expect(f.posted[0]?.body).toContain(
      "[View workflow run](https://github.com/acme/sandbox/actions/runs/123) | Using `openai/gpt-4o`",
    );
    const inline = f.posted[0]?.comments[0]?.body ?? "";
    expect(inline.startsWith("> [!CAUTION]\n> **High · correctness**")).toBe(true);
    expect(inline).toContain("<details>\n<summary>Technical details</summary>");
    expect(inline).toContain("`packages/core/src/github/sanitize.ts:2`");
    expect(inline).not.toContain("[redacted]");
    expect(f.summaries[0]).toContain("Review in progress");
    expect(f.summaries[0]).toContain("- [ ] ⏳ Check out the PR head");
    expect(f.summaries[0]).not.toContain("Null dereference");
    expect(f.github.createSummary).toHaveBeenCalledTimes(1);
    expect(f.github.updateSummary.mock.calls.every((call) => call[2] === 12)).toBe(true);
    expect(f.summaries.at(-1)).toContain("Null dereference");
    expect(f.summaries.at(-1)).not.toContain("Review in progress");
    expect(f.summaries.at(-1)).toContain(`hammer:last-sha=${head}`);
    expect(f.outputs).toMatchObject({ findings_count: "1", high_count: "1", tokens: "30" });
    expect(JSON.parse(await readFile(f.outputs.result_path!, "utf8"))).toMatchObject({
      headSha: head,
      findings: [{ title: "Null dereference" }],
    });
    expect(f.runtime.setFailed).toHaveBeenCalled();
    expect(f.github.content.mock.calls.every((call) => call[3] === base)).toBe(true);
    expect(f.runtime.setSecret).toHaveBeenCalledWith("test-model-key");
    expect(f.runtime.info).toHaveBeenCalledWith("[hammer] skills: code-review-and-quality");
    expect(f.runtime.warning).not.toHaveBeenCalledWith(
      expect.stringContaining("skills unavailable"),
    );
    await cleanup(f.state["review-directory"]!, f.root);
    await expect(readFile(f.outputs.result_path!, "utf8")).rejects.toThrow();
  });
  describe("repository skills", () => {
    const stub = (f: Awaited<ReturnType<typeof fixture>>) => {
      f.github.directory.mockImplementation(async (_o, _r, path) => {
        if (path === ".hammer/skills") return [{ name: "anything", type: "dir" }];

        if (path === ".hammer/skills/anything/references") return [];

        return undefined;
      });
      const original = f.github.content.getMockImplementation()!;
      f.github.content.mockImplementation(async (owner, repo, path, ref) =>
        path === ".hammer/skills/anything/SKILL.md"
          ? "---\nname: team-review\ndescription: Team review focus\n---\nFocus on billing code."
          : original(owner, repo, path, ref),
      );
    };

    it("loads skills from .hammer/skills on the base branch", async () => {
      const f = await fixture({});
      stub(f);
      await f.run();
      expect(f.runtime.info).toHaveBeenCalledWith(
        "[hammer] skills: code-review-and-quality, team-review",
      );
      expect(f.github.directory.mock.calls.every((call: unknown[]) => call[3] === base)).toBe(true);
      await cleanup(f.state["review-directory"]!, f.root);
    });

    it("ignores them when use_repo_skills is false", async () => {
      const f = await fixture();
      stub(f);
      const original = f.github.content.getMockImplementation()!;
      f.github.content.mockImplementation(async (owner, repo, path, ref) =>
        path === ".github/hammer.yml"
          ? "use_repo_skills: false\n"
          : original(owner, repo, path, ref),
      );
      await f.run();
      expect(f.github.directory).not.toHaveBeenCalled();
      expect(f.runtime.info).toHaveBeenCalledWith("[hammer] skills: code-review-and-quality");
      await cleanup(f.state["review-directory"]!, f.root);
    });
  });
  it("skips fork auto-review before requiring a model key or accessing config", async () => {
    const f = await fixture({ "api-key": "" });
    f.pr.head.repo = { ...repository, full_name: "fork/sandbox" };
    await f.run();
    expect(f.checkout).not.toHaveBeenCalled();
    expect(f.github.content).not.toHaveBeenCalled();
    expect(f.summaries).toHaveLength(0);
    expect(f.runtime.setFailed).not.toHaveBeenCalled();
    expect(f.runtime.notice).toHaveBeenCalledWith(
      expect.stringContaining("maintainer's /hammer review"),
    );
  });
  it("reviews a fork PR end-to-end via pull_request_target with the same read-only path", async () => {
    const f = await fixture();
    f.pr.head.repo = { ...repository, full_name: "fork/sandbox" };
    f.env.GITHUB_EVENT_NAME = "pull_request_target";
    await writeFile(f.eventPath, JSON.stringify(f.payload));
    await f.run();
    expect(f.github.content).toHaveBeenCalled();
    expect(f.checkout).toHaveBeenCalled();
    expect(f.github.content.mock.calls.every((call) => call[3] === base)).toBe(true);
    expect(f.posted).toHaveLength(1);
    expect(f.posted[0]).toMatchObject({ event: "COMMENT", commit_id: head });
    expect(f.runtime.notice).not.toHaveBeenCalledWith(
      expect.stringContaining("maintainer's /hammer review"),
    );
  });
  it("denies an unauthorized command before reading repository data and adds an eyes reaction", async () => {
    const f = await fixture();
    f.env.GITHUB_EVENT_NAME = "issue_comment";
    await writeFile(
      f.eventPath,
      JSON.stringify({
        action: "created",
        repository: f.payload.repository,
        sender: f.payload.sender,
        issue: { number: 7, pull_request: {} },
        comment: { id: 8, body: "/hammer review", user: f.payload.sender },
      }),
    );
    f.github.permission.mockResolvedValue("read");
    await f.run();
    expect(f.github.react).toHaveBeenCalledWith("acme", "sandbox", 8);
    expect(f.github.pull).not.toHaveBeenCalled();
    expect(f.checkout).not.toHaveBeenCalled();
  });
  it("allows an authorized fork review with a maintainer instruction", async () => {
    const f = await fixture();
    f.pr.head.repo = { ...repository, full_name: "fork/sandbox" };
    f.env.GITHUB_EVENT_NAME = "issue_comment";
    await writeFile(
      f.eventPath,
      JSON.stringify({
        action: "created",
        repository: f.payload.repository,
        sender: f.payload.sender,
        issue: { number: 7, pull_request: {} },
        comment: { id: 8, body: "/hammer review focus on null handling", user: f.payload.sender },
      }),
    );
    await f.run();
    expect(f.github.permission).toHaveBeenCalled();
    expect(f.posted).toHaveLength(1);
    expect(f.model.completion).toHaveBeenCalledWith(
      expect.objectContaining({
        chatHistory: expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            content: expect.stringContaining("focus on null handling"),
          }),
        ]),
      }),
      expect.anything(),
    );
  });
  describe("commit status for comment-triggered reviews", () => {
    const commentEvent = async (f: Awaited<ReturnType<typeof fixture>>) => {
      f.env.GITHUB_EVENT_NAME = "issue_comment";
      await writeFile(
        f.eventPath,
        JSON.stringify({
          action: "created",
          repository: f.payload.repository,
          sender: f.payload.sender,
          issue: { number: 7, pull_request: {} },
          comment: { id: 8, body: "/hammer review", user: f.payload.sender },
        }),
      );
    };
    it("shows the review as pending, then its result, on the PR head", async () => {
      const f = await fixture();
      await commentEvent(f);
      await f.run();
      const calls = f.github.commitStatus.mock.calls;
      expect(calls.map((call) => call[3].state)).toEqual(["pending", "success"]);
      expect(calls.every((call) => call[2] === f.pr.head.sha)).toBe(true);
    });
    it("leaves pull_request runs to their own check", async () => {
      const f = await fixture();
      await f.run();
      expect(f.github.commitStatus).not.toHaveBeenCalled();
    });
    it("marks an errored review as failed", async () => {
      const f = await fixture();
      await commentEvent(f);
      f.checkout.mockRejectedValue(new Error("checkout failed"));
      await f.run();
      expect(f.github.commitStatus.mock.calls.map((call) => call[3].state)).toEqual([
        "pending",
        "failure",
      ]);
    });
    it("keeps reviewing and warns once when the token cannot set a status", async () => {
      const f = await fixture();
      await commentEvent(f);
      f.github.commitStatus.mockRejectedValue(new Error("Resource not accessible by integration"));
      await f.run();
      expect(f.posted).toHaveLength(1);
      expect(f.github.commitStatus).toHaveBeenCalledTimes(1);
      expect(f.runtime.warning).toHaveBeenCalledWith(expect.stringContaining("statuses: write"));
    });
  });
  it("discards stale results without publishing", async () => {
    const f = await fixture();
    f.github.pull
      .mockResolvedValueOnce(structuredClone(f.pr))
      .mockResolvedValueOnce({ ...f.pr, head: { ...f.pr.head, sha: "c".repeat(40) } });
    await f.run();
    expect(f.posted).toHaveLength(0);
    expect(f.summaries.every((body) => body.includes("Review in progress"))).toBe(true);
  });
  it("rewrites a stale progress comment when the new push is skipped", async () => {
    const f = await fixture();
    f.pr.title = "Update [skip review]";
    f.github.pull.mockResolvedValue(structuredClone(f.pr));
    f.comments.push({
      id: 12,
      body: `<!-- hammer:summary -->\n### Hammer Review\n\nReview in progress. This comment updates.\n\n<!-- hammer:last-sha=${base} -->\n`,
      user: { login: "github-actions[bot]", type: "Bot" },
    });
    await f.run();
    expect(f.github.updateSummary).toHaveBeenCalledTimes(1);
    expect(f.summaries[0]).not.toContain("Review in progress");
    expect(f.summaries[0]).toContain("[skip review]");
    expect(f.summaries[0]).toContain(`hammer:last-sha=${base}`);
  });
  it("leaves a completed summary alone when the push is skipped", async () => {
    const f = await fixture();
    f.pr.title = "Update [skip review]";
    f.github.pull.mockResolvedValue(structuredClone(f.pr));
    f.comments.push({
      id: 12,
      body: `<!-- hammer:summary -->\n### Hammer Review\n\n0 findings\n\n<!-- hammer:last-sha=${base} -->\n`,
      user: { login: "github-actions[bot]", type: "Bot" },
    });
    await f.run();
    expect(f.github.updateSummary).not.toHaveBeenCalled();
  });
  it("warns when the workflow cannot cancel an in-progress review", async () => {
    const f = await fixture();
    f.github.content.mockImplementation(async (_o, _r, path) =>
      path === ".github/workflows/hammer.yml" ? "jobs:\n  review:\n    runs-on: x\n" : undefined,
    );
    await runAction(
      f.runtime,
      {
        ...f.env,
        GITHUB_WORKFLOW_REF: "acme/sandbox/.github/workflows/hammer.yml@refs/pull/7/merge",
        GITHUB_WORKFLOW_SHA: head,
      },
      { github: f.github, model: f.model, checkout: f.checkout },
    );
    expect(f.runtime.warning).toHaveBeenCalledWith(
      expect.stringContaining("cancel-in-progress: true"),
    );
  });
  it("publishes a sanitized error and obeys fail_on_error", async () => {
    const f = await fixture({ fail_on_error: "true" });
    f.github.content.mockRejectedValue(
      new Error("unavailable test-model-key <img src=x> @attacker"),
    );
    await f.run();
    expect(f.runtime.setFailed).toHaveBeenCalled();
    expect(f.summaries[0]).toContain("[redacted]");
    expect(f.summaries[0]).not.toContain("test-model-key");
    expect(f.summaries[0]).not.toContain("<img");
    expect(f.posted).toHaveLength(0);
  });
  it("does not duplicate a previously posted finding", async () => {
    const f = await fixture();
    f.github.reviewComments.mockResolvedValue([
      {
        id: 9,
        path: finding.path,
        line: 2,
        original_line: 2,
        user: { login: "github-actions[bot]", type: "Bot" },
        body: `${finding.body}\n${formatFingerprintComment(fingerprints(finding.path, finding.body))}`,
      },
    ] as never);
    await f.run();
    expect(f.posted).toHaveLength(0);
    expect(f.outputs.findings_count).toBe("1");
  });
  it("uses bot-login as its identity without looking the token up", async () => {
    const f = await fixture({ "bot-login": "hammer[bot]" });
    f.comments.push({
      id: 5,
      user: { login: "hammer[bot]", type: "Bot" },
      body: "<!-- hammer:summary -->",
    });
    await f.run();
    expect(f.github.identity).not.toHaveBeenCalled();
    expect(f.github.createSummary).toHaveBeenCalledTimes(1);
    expect(f.github.updateSummary.mock.calls.every((call) => call[2] === 12)).toBe(true);
  });
  it("posts as the platform bot when the platform issues a token", async () => {
    const f = await fixture({ "platform-url": "https://platform.example" });
    f.comments.push({
      id: 5,
      user: { login: "anvia-hammer[bot]", type: "Bot" },
      body: "<!-- hammer:summary -->",
    });
    const platformToken = vi.fn(async () => ({
      ok: true as const,
      value: { token: "ghs_app", login: "anvia-hammer[bot]" },
    }));
    await f.run({ platformToken });
    expect(platformToken).toHaveBeenCalledWith(
      expect.objectContaining({ platformUrl: "https://platform.example" }),
    );
    expect(f.github.identity).not.toHaveBeenCalled();
    expect(f.github.createSummary).toHaveBeenCalledTimes(1);
    expect(f.runtime.info).toHaveBeenCalledWith("[hammer] posting as anvia-hammer[bot]");
  });
  it("falls back to the workflow token when the platform cannot issue one", async () => {
    const f = await fixture({ "platform-url": "https://platform.example" });
    const platformToken = vi.fn(async () => ({ ok: false as const, reason: "no id-token" }));
    await f.run({ platformToken });
    expect(f.github.identity).toHaveBeenCalled();
    expect(f.posted).toHaveLength(1);
    expect(f.runtime.info).toHaveBeenCalledWith(
      "[hammer] posting as the workflow token: no id-token",
    );
  });
  it("skips the platform when bot-login is set or platform-url is empty", async () => {
    const platformToken = vi.fn(async () => ({ ok: false as const, reason: "unused" }));
    const withLogin = await fixture({ "platform-url": "https://p.example", "bot-login": "x[bot]" });
    await withLogin.run({ platformToken });
    const disabled = await fixture({ "platform-url": "" });
    await disabled.run({ platformToken });
    expect(platformToken).not.toHaveBeenCalled();
  });
  it("does not overwrite an attacker comment containing the sticky marker", async () => {
    const f = await fixture();
    f.comments.push({
      id: 5,
      user: { login: "attacker", type: "User" },
      body: "<!-- hammer:summary -->",
    });
    await f.run();
    expect(f.github.updateSummary.mock.calls.every((call) => call[2] !== 5)).toBe(true);
    expect(f.github.createSummary).toHaveBeenCalled();
  });
  it("lists a filtered finding instead of claiming a clean re-review", async () => {
    const f = await fixture();
    vi.mocked(f.model.completion).mockResolvedValue({
      choice: [
        {
          type: "text" as const,
          text: JSON.stringify({
            summary: "Changes user lookup",
            findings: [{ ...finding, severity: "low", title: "Low-severity nit" }],
            generalNotes: [],
          }),
        },
      ],
      usage: {
        inputTokens: 20,
        outputTokens: 10,
        totalTokens: 30,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
      rawResponse: {},
    });
    await f.run();
    expect(f.posted).toHaveLength(0);
    expect(f.summaries.at(-1)).toContain("No issues at or above the configured severity");
    expect(f.summaries.at(-1)).toContain("Filtered findings (1)");
    expect(f.summaries.at(-1)).toContain("Low-severity nit");
    expect(f.runtime.info).toHaveBeenCalledWith(
      expect.stringContaining("[hammer] filtered 1 finding: 1 below min severity"),
    );
  });

  it("reports partial model failures without advancing incremental state", async () => {
    const f = await fixture();
    vi.mocked(f.model.completion).mockRejectedValue(new Error("model unavailable"));
    await f.run();
    expect(f.posted).toHaveLength(0);
    expect(f.summaries.at(-1)).toContain("**Not reviewed.**");
    expect(f.summaries.at(-1)).toContain("model unavailable");
    expect(f.summaries.at(-1)).not.toContain("No issues found");
    expect(f.summaries.at(-1)).not.toContain("hammer:last-sha=");
    expect(f.summaries.at(-1)).not.toContain("repair attempted");
    expect(f.runtime.setFailed).not.toHaveBeenCalled();
  });
  it("rejects cleanup outside its own directory", async () => {
    const f = await fixture();
    await expect(cleanup(f.root, f.root)).rejects.toThrow("Refusing");
  });
});

it("lets the real agent read PR discussion through its read-only tool", async () => {
  const f = await fixture();
  vi.mocked(f.model.completion).mockResolvedValueOnce({
    choice: [
      { type: "tool-call", toolCallId: "discussion-1", toolName: "get_pr_discussion", input: {} },
    ],
    usage: {
      inputTokens: 5,
      outputTokens: 5,
      totalTokens: 10,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
    },
    rawResponse: {},
  });
  await f.run();
  expect(f.posted).toHaveLength(1);
  const second = vi.mocked(f.model.completion).mock.calls[1]?.[0];
  expect(JSON.stringify(second?.chatHistory)).toContain("PR data");
  expect(second?.instructions).not.toContain("PR data");
  expect(f.outputs.tokens).toBe("40");
});

it("retains the severity gate for a deduplicated finding", async () => {
  const f = await fixture({ fail_on: "high" });
  f.github.reviewComments.mockResolvedValue([
    {
      id: 9,
      path: finding.path,
      line: 2,
      original_line: 2,
      user: { login: "github-actions[bot]", type: "Bot" },
      body: formatFingerprintComment(fingerprints(finding.path, finding.body)),
    },
  ]);
  await f.run();
  expect(f.posted).toHaveLength(0);
  expect(f.runtime.setFailed).toHaveBeenCalled();
  expect(f.summaries.at(-1)).toContain("Null dereference");
});

it("tells the reviewer which earlier findings were resolved and dedupes them", async () => {
  const f = await fixture();
  f.github.reviewComments.mockResolvedValue([
    {
      id: 9,
      path: finding.path,
      line: 2,
      original_line: 2,
      user: { login: "github-actions[bot]", type: "Bot" },
      body: formatFingerprintComment(fingerprints(finding.path, finding.body)),
    },
  ]);
  f.github.reviewThreads.mockResolvedValue([
    { id: "T9", resolved: true, outdated: false, path: finding.path, commentIds: [9] },
  ]);
  await f.run();
  const prompt = JSON.stringify(vi.mocked(f.model.completion).mock.calls[0]?.[0].chatHistory);
  expect(prompt).toContain("marked resolved");
  expect(prompt).not.toContain("Previously posted open Hammer findings");
  expect(f.posted).toHaveLength(0);
});

it("keeps reviewing when resolved threads cannot be read", async () => {
  const f = await fixture();
  f.github.reviewThreads.mockRejectedValue(new Error("Resource not accessible"));
  await f.run();
  expect(f.posted).toHaveLength(1);
  expect(f.runtime.warning).toHaveBeenCalledWith(
    expect.stringContaining("Resolved threads unavailable"),
  );
});

const earlierThreadBody = (body: string) =>
  `${body}\n${formatFingerprintComment(fingerprints(finding.path, body))}`;

describe("one comment per run", () => {
  const completed = (id: number, sha?: string) => ({
    id,
    body: `<!-- hammer:summary -->\n### Hammer Review\n\n0 findings\n${sha ? `\n<!-- hammer:last-sha=${sha} -->\n` : ""}`,
    user: { login: "github-actions[bot]", type: "Bot" },
  });

  it("posts a new summary on a push and leaves earlier ones alone", async () => {
    const f = await fixture();
    await writeFile(f.eventPath, JSON.stringify({ ...f.payload, action: "synchronize" }));
    f.github.compare.mockResolvedValue({
      ancestor: true,
      files: (await f.github.files()) as never,
    });
    f.comments.push(completed(4, "a".repeat(40)), completed(5, base), completed(6));
    await f.run();
    expect(f.github.createSummary).toHaveBeenCalledTimes(1);
    expect(f.github.updateSummary.mock.calls.every((call) => call[2] === 12)).toBe(true);
    expect(f.github.compare).toHaveBeenCalledWith("acme", "sandbox", base, head);
    expect(f.summaries.at(-1)).toContain(`hammer:last-sha=${head}`);
  });

  it("marks an unfinished earlier run as superseded", async () => {
    const f = await fixture();
    f.comments.push({
      id: 5,
      body: "<!-- hammer:summary -->\n### Hammer Review\n\nReview in progress. This comment updates.\n",
      user: { login: "github-actions[bot]", type: "Bot" },
    });
    await f.run();
    const rewrite = f.github.updateSummary.mock.calls.find((call) => call[2] === 5);
    expect(rewrite?.[3]).toContain("superseded by a newer run");
    expect(rewrite?.[3]).not.toContain("Review in progress");
    expect(f.github.createSummary).toHaveBeenCalledTimes(1);
  });
});

describe("resolving fixed threads", () => {
  const earlier = "Earlier finding the author has since fixed.";
  const outdatedThread = {
    id: "T9",
    resolved: false,
    outdated: true,
    path: finding.path,
    commentIds: [9],
  };
  const withThread = async (thread: Partial<typeof outdatedThread> = {}) => {
    const f = await fixture();
    f.github.reviewComments.mockResolvedValue([
      {
        id: 9,
        path: finding.path,
        line: null,
        original_line: 2,
        user: { login: "github-actions[bot]", type: "Bot" },
        body: earlierThreadBody(earlier),
      },
    ] as never);
    f.github.reviewThreads.mockResolvedValue([{ ...outdatedThread, ...thread }]);
    return f;
  };

  it("resolves an outdated thread the reviewer no longer reports", async () => {
    const f = await withThread();
    await f.run();
    expect(f.github.resolveThread).toHaveBeenCalledTimes(1);
    expect(f.github.resolveThread).toHaveBeenCalledWith("T9");
    expect(f.posted).toHaveLength(1);
    expect(f.summaries.at(-1)).toContain("resolved 1 earlier thread");
  });

  it("leaves a thread whose flagged lines did not change", async () => {
    const f = await withThread({ outdated: false });
    await f.run();
    expect(f.github.resolveThread).not.toHaveBeenCalled();
  });

  it("leaves a thread the reviewer reports again", async () => {
    const f = await withThread();
    f.github.reviewComments.mockResolvedValue([
      {
        id: 9,
        path: finding.path,
        line: null,
        original_line: 2,
        user: { login: "github-actions[bot]", type: "Bot" },
        body: earlierThreadBody(finding.body),
      },
    ] as never);
    await f.run();
    expect(f.github.resolveThread).not.toHaveBeenCalled();
  });

  it("leaves a thread already resolved or started by someone else", async () => {
    const resolved = await withThread({ resolved: true });
    await resolved.run();
    const foreign = await withThread({ commentIds: [77] });
    await foreign.run();
    expect(resolved.github.resolveThread).not.toHaveBeenCalled();
    expect(foreign.github.resolveThread).not.toHaveBeenCalled();
  });

  it("resolves nothing when the review did not finish", async () => {
    const f = await withThread();
    vi.mocked(f.model.completion).mockResolvedValue({
      choice: [{ type: "text" as const, text: "not json" }],
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
      rawResponse: {},
    });
    await f.run();
    expect(f.github.resolveThread).not.toHaveBeenCalled();
  });

  it("resolves nothing in a review focused by a maintainer instruction", async () => {
    const f = await withThread();
    await writeFile(
      f.eventPath,
      JSON.stringify({
        action: "created",
        repository: f.payload.repository,
        sender: { login: "maintainer", type: "User" },
        issue: { number: 7, pull_request: {} },
        comment: {
          id: 3,
          body: "/hammer review check security only",
          user: { login: "maintainer" },
        },
      }),
    );
    await runAction(
      f.runtime,
      { ...f.env, GITHUB_EVENT_NAME: "issue_comment" },
      {
        github: f.github,
        model: f.model,
        checkout: f.checkout,
      },
    );
    expect(f.model.completion).toHaveBeenCalled();
    expect(f.github.resolveThread).not.toHaveBeenCalled();
  });

  it("keeps the review when a thread cannot be resolved", async () => {
    const f = await withThread();
    f.github.resolveThread.mockRejectedValue(new Error("Resource not accessible"));
    await f.run();
    expect(f.posted).toHaveLength(1);
    expect(f.runtime.warning).toHaveBeenCalledWith(
      expect.stringContaining("Could not resolve a fixed thread"),
    );
    expect(f.summaries.at(-1)).not.toContain("resolved 1 earlier thread");
  });
});

it("honors verification disabled in base config when there is no action override", async () => {
  const f = await fixture({ verify: "" });
  f.github.content.mockImplementation(async (_owner, _repo, path) =>
    path === ".github/hammer.yml" ? "verify: false\n" : undefined,
  );
  await f.run();
  expect(f.model.completion).toHaveBeenCalledTimes(1);
});

it("reports cost from a host pricing override", async () => {
  const f = await fixture({
    pricing: JSON.stringify({ "openai/gpt-4o": { input: 2, output: 10 } }),
  });
  await f.run();
  expect(Number(f.outputs.cost_usd)).toBeCloseTo(0.00014);
});

it("publishes a partial result without treating a zero-cost cap as an action error", async () => {
  const f = await fixture({
    max_cost_usd: "0",
    fail_on_error: "true",
    pricing: JSON.stringify({ "openai/gpt-4o": { input: 2, output: 10 } }),
  });
  await f.run();
  expect(f.model.completion).not.toHaveBeenCalled();
  expect(f.summaries.at(-1)).toContain("**Not reviewed.** Review budget reached.");
  expect(f.runtime.setFailed).not.toHaveBeenCalled();
});

describe("Action claude-agent-sdk client", () => {
  type SdkOptionsLike = {
    pathToClaudeCodeExecutable?: string;
    cwd?: string;
    settingSources?: string[];
    tools?: string[];
    permissionMode?: string;
    model?: string;
    allowedTools?: string[];
    env?: Record<string, string | undefined>;
  };
  const sdkBatch = {
    summary: "Changes user lookup",
    changes: ["Reworked the user lookup"],
    findings: [finding],
    generalNotes: [],
  };
  function sdkBackend(script: { fail?: string } = {}): ReviewBackend {
    return {
      id: "claude-agent-sdk",
      createConversation: (options: ReviewConversationOptions) => ({
        turn: async () => {
          if (script.fail !== undefined) throw new Error(script.fail);

          const usage = { inputTokens: 7, outputTokens: 3, totalTokens: 10 };
          options.onUsage?.(usage);
          return { text: JSON.stringify(sdkBatch), usage };
        },
        salvage: async () => null,
      }),
    };
  }

  it("runs a review with a subscription token and no API key", async () => {
    const f = await fixture({
      client: "claude-agent-sdk",
      model: "claude-sonnet-4-5",
      "api-key": "",
      "oauth-token": "sk-ant-oat-super-secret",
    });
    await f.run({ backend: sdkBackend() });
    expect(f.posted).toHaveLength(1);
    expect(f.posted[0]?.comments[0]?.path).toBe("src/a.ts");
    expect(f.outputs).toMatchObject({ findings_count: "1", tokens: "10", cost_usd: "0" });
    expect(f.posted[0]?.body).toContain("claude-agent-sdk/claude-sonnet-4-5");
    expect(f.runtime.setSecret).toHaveBeenCalledWith("sk-ant-oat-super-secret");
    const logged = JSON.stringify([
      ...f.summaries,
      ...vi.mocked(f.runtime.info).mock.calls,
      ...vi.mocked(f.runtime.warning).mock.calls,
      ...f.posted,
    ]);
    expect(logged).not.toContain("sk-ant-oat-super-secret");
  });

  it("fails with setup-token instructions when the token is missing", async () => {
    const f = await fixture({
      client: "claude-agent-sdk",
      model: "claude-sonnet-4-5",
      "api-key": "",
      fail_on_error: "true",
    });
    await f.run({ backend: sdkBackend() });
    expect(f.posted).toHaveLength(0);
    expect(f.runtime.setFailed).toHaveBeenCalledWith(expect.stringContaining("claude setup-token"));
    expect(f.summaries.at(-1)).toContain("claude setup-token");
  });

  it("wires the SDK options from the action's own inputs and env, and skips the download", async () => {
    const f = await fixture({
      client: "claude-agent-sdk",
      model: "claude-sonnet-4-5",
      "api-key": "",
      "oauth-token": "sk-ant-oat-path",
      "claude-path": "/opt/hammer-claude",
    });
    const seen: SdkOptionsLike[] = [];
    const claudeQuery: ClaudeQueryFn = (params) => {
      seen.push((params.options ?? {}) as SdkOptionsLike);
      const message = {
        type: "result",
        subtype: "success",
        is_error: false,
        result: JSON.stringify(sdkBatch),
        structured_output: sdkBatch,
        stop_reason: "end_turn",
        usage: {},
        modelUsage: { "claude-sonnet-4-5": { inputTokens: 11, outputTokens: 4 } },
        permission_denials: [],
        errors: [],
        num_turns: 1,
        total_cost_usd: 0,
        duration_ms: 1,
        duration_api_ms: 1,
        session_id: "s",
        uuid: "u",
      };
      return (async function* () {
        yield message as never;
      })();
    };
    f.env.ANTHROPIC_API_KEY = "sk-ant-api-should-not-leak";
    f.env.ANTHROPIC_AUTH_TOKEN = "auth-token-should-not-leak";
    f.env.GITHUB_TOKEN = "ghs_should-not-leak";
    f.env["INPUT_API-KEY"] = "input-api-key-should-not-leak";
    f.env.PATH = "/usr/bin";
    f.env.HTTPS_PROXY = "http://proxy.internal:3128";
    await f.run({ model: undefined, claudeQuery });
    expect(seen[0]).toMatchObject({
      pathToClaudeCodeExecutable: "/opt/hammer-claude",
      cwd: expect.stringContaining("head"),
      settingSources: [],
      tools: [],
      permissionMode: "dontAsk",
      model: "claude-sonnet-4-5",
    });
    expect(seen[0]?.allowedTools).toContain("mcp__hammer__read_file");
    expect(seen[0]?.env?.["CLAUDE_CONFIG_DIR"]).toContain(f.root);
    expect(seen[0]?.env?.["CLAUDE_CODE_OAUTH_TOKEN"]).toBe("sk-ant-oat-path");
    expect(seen[0]?.env?.["PATH"]).toBe("/usr/bin");
    expect(seen[0]?.env?.["HTTPS_PROXY"]).toBe("http://proxy.internal:3128");
    expect(seen[0]?.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(seen[0]?.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    expect(seen[0]?.env).not.toHaveProperty("GITHUB_TOKEN");
    expect(seen[0]?.env).not.toHaveProperty("INPUT_API-KEY");
    expect(existsSync(join(f.root, "hammer-claude"))).toBe(false);
    expect(f.posted).toHaveLength(1);
    expect(f.outputs).toMatchObject({ findings_count: "1", tokens: "15", cost_usd: "0" });
  });

  it("reads the token from CLAUDE_CODE_OAUTH_TOKEN and never prints it from an SDK error", async () => {
    const f = await fixture({
      client: "claude-agent-sdk",
      model: "claude-sonnet-4-5",
      "api-key": "",
      fail_on_error: "true",
    });
    f.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat-from-env";
    await f.run({ backend: sdkBackend({ fail: "Claude rejected sk-ant-oat-from-env" }) });
    const logged = JSON.stringify([
      ...f.summaries,
      ...vi.mocked(f.runtime.warning).mock.calls,
      vi.mocked(f.runtime.setFailed).mock.calls,
    ]);
    expect(logged).not.toContain("sk-ant-oat-from-env");
    expect(logged).toContain("[redacted]");
    expect(f.posted).toHaveLength(0);
  });

  it("passes only the CLI's own environment and the token to the child", () => {
    const child = claudeSdkEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/runner",
        HTTPS_PROXY: "http://proxy.internal:3128",
        NO_PROXY: "localhost",
        LANG: "C.UTF-8",
        GITHUB_TOKEN: "ghs_runner",
        ACTIONS_RUNTIME_TOKEN: "runtime",
        HAMMER_API_KEY: "hammer-key",
        "INPUT_API-KEY": "sk-ant-api",
        "INPUT_GITHUB-TOKEN": "ghs_input",
        ANTHROPIC_API_KEY: "sk-ant-api",
        ANTHROPIC_AUTH_TOKEN: "auth",
        CLAUDE_CODE_OAUTH_TOKEN: "stale-token",
      },
      "subscription-token",
    );
    expect(child).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/runner",
      HTTPS_PROXY: "http://proxy.internal:3128",
      NO_PROXY: "localhost",
      LANG: "C.UTF-8",
      CLAUDE_CODE_OAUTH_TOKEN: "subscription-token",
    });
  });
});

const CODEX_AUTH_JSON = JSON.stringify({
  auth_mode: "chatgpt",
  OPENAI_API_KEY: null,
  tokens: {
    id_token: "codex-id-token-super-secret",
    access_token: "codex-access-token-super-secret",
    refresh_token: "codex-refresh-token-super-secret",
  },
  last_refresh: "2026-11-20T00:00:00Z",
});

function codexLines(text: string): string[] {
  return [
    JSON.stringify({ type: "thread.started", thread_id: "t" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text } }),
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 120, cached_input_tokens: 100, output_tokens: 30 },
    }),
  ];
}

function recordCodex(text: string, seen: CodexExecParams[] = []): CodexExecFn {
  return (params) => {
    seen.push(params);
    return (async function* () {
      for (const line of codexLines(text)) yield line;
    })();
  };
}

async function findAuthFile(root: string): Promise<string | undefined> {
  const { readdir } = await import("node:fs/promises");
  for (const entry of await readdir(root)) {
    const candidate = join(root, entry, "codex-home", "auth.json");

    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

describe("Action codex client", () => {
  const codexBatch = {
    summary: "Changes user lookup",
    findings: [finding],
    generalNotes: [],
  };

  it("runs a review on a ChatGPT login with no API key and reports no cost", async () => {
    const f = await fixture({
      client: "codex",
      model: "gpt-5.1-codex",
      "api-key": "",
      "codex-auth-json": CODEX_AUTH_JSON,
      "codex-path": "/opt/hammer-codex",
    });
    const seen: CodexExecParams[] = [];
    await f.run({ model: undefined, codexExec: recordCodex(JSON.stringify(codexBatch), seen) });
    expect(f.posted).toHaveLength(1);
    expect(f.outputs).toMatchObject({ findings_count: "1", tokens: "150", cost_usd: "0" });
    expect(f.posted[0]?.body).toContain("codex/gpt-5.1-codex");
    expect(seen[0]?.executablePath).toBe("/opt/hammer-codex");
    expect(seen[0]?.args).toEqual(expect.arrayContaining(["--model", "gpt-5.1-codex"]));
    expect(seen[0]?.args).toEqual(expect.arrayContaining(["--sandbox", "read-only"]));
    expect(seen[0]?.args.at(-1)).toBe("-");
    expect(seen[0]?.prompt).toContain("Update user lookup");
    expect(existsSync(join(f.root, "hammer-codex"))).toBe(false);
  });

  it("writes the ChatGPT session into an isolated CODEX_HOME and never logs it", async () => {
    const f = await fixture({
      client: "codex",
      model: "gpt-5.1-codex",
      "api-key": "",
      "codex-auth-json": CODEX_AUTH_JSON,
      "codex-path": "/opt/hammer-codex",
    });
    const seen: CodexExecParams[] = [];
    f.env.GITHUB_TOKEN = "ghs_should-not-leak";
    f.env["INPUT_API-KEY"] = "input-api-key-should-not-leak";
    f.env.OPENAI_API_KEY = "sk-openai-should-not-leak";
    f.env.PATH = "/usr/bin";
    await f.run({ model: undefined, codexExec: recordCodex(JSON.stringify(codexBatch), seen) });
    const child = seen[0]?.env ?? {};
    expect(child["CODEX_HOME"]).toContain(f.root);
    expect(child["HOME"]).toBe(child["CODEX_HOME"]);
    expect(child["PATH"]).toBe("/usr/bin");
    expect(child).not.toHaveProperty("GITHUB_TOKEN");
    expect(child).not.toHaveProperty("INPUT_API-KEY");
    expect(child).not.toHaveProperty("OPENAI_API_KEY");
    expect(Object.keys(child).sort()).not.toContain("codex-auth-json");
    const authPath = await findAuthFile(f.root);
    expect(authPath).toBeDefined();
    const { stat } = await import("node:fs/promises");
    expect((await stat(authPath!)).mode & 0o777).toBe(0o600);
    const logged = JSON.stringify([
      ...f.summaries,
      ...vi.mocked(f.runtime.info).mock.calls,
      ...vi.mocked(f.runtime.warning).mock.calls,
      ...f.posted,
    ]);
    for (const secret of [
      "codex-access-token-super-secret",
      "codex-refresh-token-super-secret",
      "codex-id-token-super-secret",
    ])
      expect(logged).not.toContain(secret);
  });

  it("registers each token of the pasted session on its own as a secret", async () => {
    const f = await fixture({
      client: "codex",
      model: "gpt-5.1-codex",
      "api-key": "",
      "codex-auth-json": CODEX_AUTH_JSON,
      "codex-path": "/opt/hammer-codex",
    });
    await f.run({ model: undefined, codexExec: recordCodex(JSON.stringify(codexBatch)) });
    for (const token of [
      "codex-access-token-super-secret",
      "codex-refresh-token-super-secret",
      "codex-id-token-super-secret",
    ])
      expect(f.runtime.setSecret).toHaveBeenCalledWith(token);
  });

  it("serves Hammer's tools to Codex through the run's tool host", async () => {
    const f = await fixture({
      client: "codex",
      model: "gpt-5.1-codex",
      "api-key": "",
      "codex-auth-json": CODEX_AUTH_JSON,
      "codex-path": "/opt/hammer-codex",
    });
    const seen: CodexExecParams[] = [];
    let listed: string[] = [];
    let discussion = "";
    let rejected = 0;
    const exec: CodexExecFn = (params) => {
      seen.push(params);
      return (async function* () {
        const env = params.args.find((entry) => entry.startsWith("mcp_servers.hammer.env=")) ?? "";
        const field = (name: string): string =>
          new RegExp(`${name}" = "([^"]+)"`).exec(env)?.[1] ?? "";
        const url = field("HAMMER_CODEX_TOOL_URL");
        const token = field("HAMMER_CODEX_TOOL_TOKEN");
        const session = field("HAMMER_CODEX_TOOL_SESSION");
        const headers = { authorization: `Bearer ${token}` };
        const listResponse = await fetch(`${url}/tools?session=${session}`, { headers });
        listed = ((await listResponse.json()) as { tools: Array<{ name: string }> }).tools.map(
          (tool) => tool.name,
        );
        const callResponse = await fetch(`${url}/call`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ session, name: "get_pr_discussion", input: {} }),
        });
        discussion = ((await callResponse.json()) as { text: string }).text;
        const anonymous = await fetch(`${url}/tools?session=${session}`);

        if (anonymous.status === 401) rejected += 1;

        for (const line of codexLines(JSON.stringify(codexBatch))) yield line;
      })();
    };
    await f.run({ model: undefined, codexExec: exec });
    const argv = seen[0]?.args ?? [];
    expect(argv).toContain(`mcp_servers.hammer.command="${process.execPath}"`);
    expect(argv).toContain('mcp_servers.hammer.args=["' + codexMcpEntry() + '"]');
    expect(codexMcpEntry()).toContain("codex-mcp");
    expect(argv).toContain("mcp_servers.hammer.required=true");
    expect(listed).toContain("read_file");
    expect(listed).toContain("read_diff");
    expect(discussion).toContain("Update user lookup");
    expect(rejected).toBe(1);
    expect(f.posted).toHaveLength(1);
  });

  it("fails with the device login instruction when the session is missing", async () => {
    const f = await fixture({
      client: "codex",
      model: "gpt-5.1-codex",
      "api-key": "",
      fail_on_error: "true",
    });
    await f.run();
    expect(f.posted).toHaveLength(0);
    expect(f.runtime.setFailed).toHaveBeenCalledWith(
      expect.stringContaining("codex login --device-auth"),
    );
    expect(f.summaries.at(-1)).toContain("codex login --device-auth");
  });

  it("rejects malformed codex-auth-json before downloading the Codex binary", async () => {
    const f = await fixture({
      client: "codex",
      model: "gpt-5.1-codex",
      "api-key": "",
      "codex-auth-json": "not-json",
      fail_on_error: "true",
    });
    await f.run();
    expect(f.posted).toHaveLength(0);
    expect(f.runtime.setFailed).toHaveBeenCalledWith(expect.stringContaining("not valid JSON"));
    const logged = vi
      .mocked(f.runtime.info)
      .mock.calls.map(([line]) => String(line))
      .join("\n");
    expect(logged).not.toContain("codex-binary");
    expect(logged).not.toContain("Downloading");
  });

  it("fails with a clear message when client codex has no model", async () => {
    const f = await fixture({
      client: "codex",
      model: "",
      "api-key": "",
      "codex-auth-json": CODEX_AUTH_JSON,
      fail_on_error: "true",
    });
    await f.run();
    expect(f.posted).toHaveLength(0);
    expect(f.runtime.setFailed).toHaveBeenCalledWith(expect.stringContaining("no default model"));
  });

  it("passes only what Codex needs to start to the child", () => {
    const child = codexEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/runner",
        HTTPS_PROXY: "http://proxy.internal:3128",
        NO_PROXY: "localhost",
        LANG: "C.UTF-8",
        GITHUB_TOKEN: "ghs_runner",
        ACTIONS_RUNTIME_TOKEN: "runtime",
        HAMMER_API_KEY: "hammer-key",
        "INPUT_CODEX-AUTH-JSON": "auth-json-input",
        ANTHROPIC_API_KEY: "sk-ant-api",
        OPENAI_API_KEY: "sk-openai",
        CODEX_API_KEY: "codex-api-key",
      },
      "/runner-temp/hammer-review-1/codex-home",
    );
    expect(child).toEqual({
      PATH: "/usr/bin",
      HTTPS_PROXY: "http://proxy.internal:3128",
      NO_PROXY: "localhost",
      LANG: "C.UTF-8",
      CODEX_HOME: "/runner-temp/hammer-review-1/codex-home",
      HOME: "/runner-temp/hammer-review-1/codex-home",
    });
  });
});
