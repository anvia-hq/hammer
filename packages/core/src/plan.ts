import { DEFAULT_CAPS } from "./config";
import type { PullFileEntry } from "./github/files";
import { parsePatch } from "./github/patch";

export interface PlanOptions {
  ignore?: string[];
  include?: string[];
  maxFiles?: number;
  maxDiffLines?: number;
}

export interface SkippedPlanFile {
  path: string;
  reason: string;
}

export interface ReviewPlan {
  reviewFiles: PullFileEntry[];
  skippedFiles: SkippedPlanFile[];
  notReviewed: SkippedPlanFile[];
  totalDiffLines: number;
  partial: boolean;
}

type GlobToken =
  | { kind: "char"; ch: string }
  | { kind: "star" }
  | { kind: "star_star" }
  | { kind: "star_slash" };

function tokenizeGlob(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < pattern.length) {
    if (pattern[i] !== "*") {
      tokens.push({ kind: "char", ch: pattern[i] ?? "" });
      i += 1;
      continue;
    }

    let end = i;
    while (pattern[end] === "*") end += 1;

    if (end - i >= 2 && pattern[end] === "/") {
      tokens.push({ kind: "star_slash" });
      i = end + 1;
    } else if (end - i >= 2) {
      tokens.push({ kind: "star_star" });
      i = end;
    } else {
      tokens.push({ kind: "star" });
      i = end;
    }
  }
  return tokens;
}

function expandNullable(state: Uint8Array, tokens: GlobToken[]): void {
  for (let j = 0; j < tokens.length; j += 1) {
    if (state[j] !== 1) continue;

    const kind = tokens[j]!.kind;

    if (kind === "star" || kind === "star_star" || kind === "star_slash") {
      state[j + 1] = 1;
    }
  }
}

function matchGlobTokens(tokens: GlobToken[], text: string): boolean {
  const m = tokens.length;
  let dp = new Uint8Array(m + 1);
  dp[0] = 1;
  expandNullable(dp, tokens);
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = new Uint8Array(m + 1);
    for (let j = 0; j < m; j += 1) {
      if (dp[j] !== 1) continue;

      const tok = tokens[j]!;

      if (tok.kind === "char") {
        if (ch === tok.ch) next[j + 1] = 1;
      } else if (tok.kind === "star") {
        if (ch !== "/") next[j] = 1;
      } else if (tok.kind === "star_star") {
        next[j] = 1;
      } else {
        next[j] = 1;

        if (ch === "/") next[j + 1] = 1;
      }
    }
    expandNullable(next, tokens);
    dp = next;
  }
  return dp[m] === 1;
}

export function matchesGlob(pattern: string, path: string): boolean {
  if (pattern === "") return false;

  const tokens = tokenizeGlob(pattern);

  if (matchGlobTokens(tokens, path)) return true;

  if (!pattern.includes("/")) {
    return matchGlobTokens(tokens, basename(path));
  }

  return false;
}

const LOCKFILE_BASENAMES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "gemfile.lock",
  "poetry.lock",
  "composer.lock",
  "pipfile.lock",
  "podfile.lock",
  "pubspec.lock",
  "uv.lock",
  "deno.lock",
  "mix.lock",
  "packages.lock.json",
  "go.sum",
  "go.work.sum",
]);

const BUILD_DIR_NAMES = new Set(["dist", "build", "vendor"]);

const TEST_DIR_NAMES = new Set(["test", "tests", "spec", "__tests__"]);

function basename(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

function isLockfile(path: string): boolean {
  const lower = basename(path).toLowerCase();
  return LOCKFILE_BASENAMES.has(lower) || lower.endsWith(".lock");
}

function buildDirName(path: string): string | undefined {
  for (const segment of path.split("/").slice(0, -1)) {
    if (BUILD_DIR_NAMES.has(segment)) return segment;
  }
  return undefined;
}

export function isTestPath(path: string): boolean {
  const base = basename(path).toLowerCase();

  if (base.includes(".test.") || base.includes(".spec.")) return true;

  return path.split("/").some((segment) => TEST_DIR_NAMES.has(segment.toLowerCase()));
}

const GENERATED_HEADER_LINES = 6;

function hasGeneratedMarker(patch: string): boolean {
  return parsePatch(patch).some((hunk) =>
    hunk.lines.some(
      (line) =>
        (line.kind === "added" || line.kind === "context") &&
        line.newLine !== null &&
        line.newLine <= GENERATED_HEADER_LINES &&
        line.text.toLowerCase().includes("@generated"),
    ),
  );
}

function filterReason(
  file: PullFileEntry,
  ignore: string[],
  include: string[],
): string | undefined {
  if (file.patch !== undefined && hasGeneratedMarker(file.patch)) return "generated";

  if (isLockfile(file.filename)) return "ignored by default: lockfile";

  const dir = buildDirName(file.filename);

  if (dir !== undefined) return `ignored by default: ${dir}/`;

  const base = basename(file.filename);

  if (base.includes(".min.")) return "ignored by default: minified";

  if (base.endsWith(".snap")) return "ignored by default: snapshot";

  for (const glob of ignore) {
    if (matchesGlob(glob, file.filename)) return `user ignore: ${glob}`;
  }

  if (include.length > 0 && !include.some((glob) => matchesGlob(glob, file.filename))) {
    return "not in include list";
  }

  return undefined;
}

function diffLines(file: PullFileEntry): number {
  return file.additions + file.deletions;
}

export function buildReviewPlan(files: PullFileEntry[], options: PlanOptions = {}): ReviewPlan {
  const ignore = options.ignore ?? [];
  const include = options.include ?? [];
  const maxFiles = Math.max(0, Math.floor(options.maxFiles ?? DEFAULT_CAPS.max_files));
  const maxDiffLines = Math.max(0, Math.floor(options.maxDiffLines ?? DEFAULT_CAPS.max_diff_lines));

  const skippedFiles: SkippedPlanFile[] = [];
  const candidates: PullFileEntry[] = [];
  const omitted: SkippedPlanFile[] = [];
  for (const file of files) {
    const reason = filterReason(file, ignore, include);

    if (reason === undefined && file.patch === undefined) {
      if (file.additions + file.deletions > 0) {
        omitted.push({ path: file.filename, reason: "patch omitted by GitHub (diff too large)" });
      } else {
        skippedFiles.push({ path: file.filename, reason: "binary" });
      }
    } else if (reason === undefined) {
      candidates.push(file);
    } else {
      skippedFiles.push({ path: file.filename, reason });
    }
  }

  const ranked = candidates
    .map((file, index) => ({ file, index }))
    .sort((a, b) => {
      const testRank = Number(isTestPath(a.file.filename)) - Number(isTestPath(b.file.filename));

      if (testRank !== 0) return testRank;

      const sizeRank = diffLines(b.file) - diffLines(a.file);

      if (sizeRank !== 0) return sizeRank;

      return a.index - b.index;
    })
    .map((rankedFile) => rankedFile.file);

  const reviewFiles: PullFileEntry[] = [];
  const notReviewed: SkippedPlanFile[] = [];
  let totalDiffLines = 0;
  for (const file of ranked) {
    const lines = diffLines(file);

    if (reviewFiles.length >= maxFiles) {
      notReviewed.push({ path: file.filename, reason: "over max_files" });
    } else if (totalDiffLines + lines > maxDiffLines) {
      notReviewed.push({
        path: file.filename,
        reason:
          lines > maxDiffLines
            ? `diff of ${lines} lines is larger than max_diff_lines (${maxDiffLines})`
            : "over max_diff_lines",
      });
    } else {
      reviewFiles.push(file);
      totalDiffLines += lines;
    }
  }

  notReviewed.push(...omitted);

  return {
    reviewFiles,
    skippedFiles,
    notReviewed,
    totalDiffLines,
    partial: notReviewed.length > 0,
  };
}
