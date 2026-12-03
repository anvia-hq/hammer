import { createRedactor } from "@anvia/core/redaction";

export const REDACTED = "[redacted]";

export const MAX_COMMENT_CHARS = 4000;

const ELLIPSIS = "…";
const MENTION_BREAK = "⁠";

export interface SanitizeCommentOptions {
  owner?: string | undefined;
  repo?: string | undefined;
  serverUrl?: string | undefined;
  maxChars?: number | undefined;
  secrets?: readonly string[];
}

const PEM_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const JWT_LIKE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const ANTHROPIC_KEY = /\bsk-ant-[A-Za-z0-9_-]+/g;
const OPENAI_KEY = /\bsk-[A-Za-z0-9]{16,}\b/g;
const AWS_ACCESS_KEY = /\bAKIA[0-9A-Z]{16}\b/g;
const GITHUB_TOKEN = /\b(?:ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g;
const HIGH_ENTROPY_RUN = /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/=_-]{32,}(?![A-Za-z0-9+/=_-])/g;

const HEX_RUN = /^[0-9a-f]+$/i;
const WORD = /[A-Z]?[a-z]{3,}|[A-Z]{3,}(?![a-z])/g;
const MIN_RANDOM_ENTROPY = 3.5;
const MAX_WORD_SHARE = 0.5;

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function looksRandom(run: string): boolean {
  if (HEX_RUN.test(run)) return true;

  if (!/[A-Za-z]/.test(run) || shannonEntropy(run) < MIN_RANDOM_ENTROPY) return false;

  const wordChars = (run.match(WORD) ?? []).reduce((total, word) => total + word.length, 0);
  return wordChars / run.length < MAX_WORD_SHARE;
}

const redactor = createRedactor({
  replacement: REDACTED,
  patterns: [
    PEM_BLOCK,
    JWT_LIKE,
    ANTHROPIC_KEY,
    OPENAI_KEY,
    AWS_ACCESS_KEY,
    GITHUB_TOKEN,
    HIGH_ENTROPY_RUN,
  ].map((regex, index) => {
    const name = `hammer-secret-${index}`;

    if (regex === HIGH_ENTROPY_RUN) return { name, regex, validate: looksRandom };

    return { name, regex };
  }),
});

export function redactSecrets(text: string): string {
  return redactor.redactString(text);
}

const MARKDOWN_IMAGE =
  /!\[[^\]]*\]\((?:[^()\s]+|\([^()\s]*\))+(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const MARKDOWN_LINK =
  /\[([^\]]*)\]\(((?:[^()\s]+|\([^()\s]*\))+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const REFERENCE_LINK_DEF = /^\s*\[[^\]]+\]:\s*\S+.*$/gm;
const REFERENCE_IMAGE = /!\[[^\]]*\]\[[^\]]*\]/g;
const HTML_TAG = /<\/?([a-zA-Z][a-zA-Z0-9]*)[^<>]*>/g;
const MENTION = /(?<![\w@])@(?=\w)/g;

const ALLOWED_HTML_TAGS = new Set(["details", "summary", "sub", "br"]);
const HTML_COMMENT = /<!--[\s\S]*?-->/g;

function neutralizeHtml(text: string): string {
  return text.replace(HTML_TAG, (match, tag: string) => {
    const name = tag.toLowerCase();

    if (!ALLOWED_HTML_TAGS.has(name)) return "";

    return match.startsWith("</") ? `</${name}>` : `<${name}>`;
  });
}

function normalizedServerUrl(serverUrl?: string): string {
  const base = (serverUrl ?? "").trim().replace(/\/+$/, "");
  return base !== "" ? base : "https://github.com";
}

function allowedLinkPrefix(options: SanitizeCommentOptions): string {
  const server = normalizedServerUrl(options.serverUrl);
  const owner = options.owner ?? "";
  const repo = options.repo ?? "";

  if (owner !== "" && repo !== "") return `${server}/${owner}/${repo}`;

  return `${server}/`;
}

function isAllowedLink(url: string, prefix: string): boolean {
  return url === prefix || url.startsWith(`${prefix}/`);
}

function flattenDisallowedLinks(text: string, prefix: string): string {
  return text.replace(MARKDOWN_LINK, (match, label: string, url: string) =>
    isAllowedLink(url, prefix) ? match : label,
  );
}

const DETAILS_CLOSER = "\n</details>";

function closeOpenDetails(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";

  let clipped =
    text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 1))}${ELLIPSIS}` : text;
  for (;;) {
    const open = (clipped.match(/<details>/g) ?? []).length;
    const closed = (clipped.match(/<\/details>/g) ?? []).length;

    if (open <= closed) return clipped;

    const closers = DETAILS_CLOSER.repeat(open - closed);

    if (closers.length >= maxChars) return "";

    const next = `${clipped.slice(0, maxChars - closers.length)}${closers}`;

    if (next === clipped) return clipped;

    clipped = next;
  }
}

export function sanitizeComment(text: string, options: SanitizeCommentOptions = {}): string {
  const prefix = allowedLinkPrefix(options);
  let current = text;
  for (let pass = 0; pass < 8; pass += 1) {
    const next = neutralizeHtml(
      flattenDisallowedLinks(
        current
          .replace(MARKDOWN_IMAGE, "")
          .replace(REFERENCE_IMAGE, "")
          .replace(REFERENCE_LINK_DEF, ""),
        prefix,
      ).replace(HTML_COMMENT, ""),
    );

    if (next === current) break;

    current = next;
  }
  const withoutPings = current.replace(MENTION, `@${MENTION_BREAK}`);
  const limit = Math.max(0, Math.floor(options.maxChars ?? MAX_COMMENT_CHARS));

  if (withoutPings.length > limit) {
    return closeOpenDetails(withoutPings, limit);
  }

  return closeOpenDetails(withoutPings, limit);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, (char) => `\\${char}`);
}

function shieldRepoBlobUrls(
  text: string,
  options: SanitizeCommentOptions,
): { text: string; restore: (value: string) => string } {
  const { owner, repo } = options;

  if (!owner || !repo) return { text, restore: (value) => value };

  const server = normalizedServerUrl(options.serverUrl);
  const slot = (index: number): string => `blob${index}commitref`;
  const pattern = new RegExp(
    `${escapeRegExp(server)}/${escapeRegExp(owner)}/${escapeRegExp(repo)}/blob/([0-9a-f]{4,64})(?=[/#?\\s)]|$)`,
    "g",
  );
  const shas: string[] = [];
  const masked = text.replace(pattern, (match, sha: string) => {
    shas.push(sha);
    return `${match.slice(0, match.length - sha.length)}${slot(shas.length - 1)}`;
  });
  return {
    text: masked,
    restore: (value) =>
      value.replace(
        /blob(\d+)commitref/g,
        (_token, index: string) => shas[Number(index)] ?? _token,
      ),
  };
}

export function sanitizeForPosting(text: string, options: SanitizeCommentOptions = {}): string {
  for (const secret of options.secrets ?? []) if (secret) text = text.split(secret).join(REDACTED);
  const shielded = shieldRepoBlobUrls(text, options);
  return shielded.restore(sanitizeComment(redactSecrets(shielded.text), options));
}
