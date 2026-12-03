import { realpathSync } from "node:fs";
import { posix, relative } from "node:path";

const STRIPPABLE_EXT = /\.(?:[cm]?[jt]sx?)$/;
const WORKSPACE_ROOT = /^((?:apps|packages)\/[^/]+)\//;

const globCache = new Map();

export const normalizePath = (value) =>
  String(value ?? "")
    .replaceAll("\\", "/")
    .replace(/\/+/g, "/")
    .replace(/^\.\//, "");

export const stripExtension = (value) => value.replace(STRIPPABLE_EXT, "");

const safeRealpath = (value) => {
  try {
    return realpathSync(value);
  } catch {
    return value;
  }
};

export const repoRelativePath = (context) => {
  const filename = String(context.filename ?? "");

  if (!filename) return "";

  const cwd = typeof context.cwd === "string" && context.cwd.length > 0 ? context.cwd : "";

  if (!cwd || !filename.startsWith("/")) {
    return normalizePath(filename);
  }

  const realCwd = safeRealpath(cwd);
  const realFile = safeRealpath(filename);
  const rel = relative(realCwd, realFile);

  if (!rel.startsWith("..")) {
    return normalizePath(rel);
  }

  return normalizePath(filename);
};

const escapeRegex = (char) => char.replace(/[.+^$|()[\]\\]/g, "\\$&");

const globToRegexBody = (pattern) => {
  const normalized = normalizePath(pattern);
  let regex = "";
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];

    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
          continue;
        }

        regex += ".*";
        i += 2;
        continue;
      }

      regex += "[^/]*";
      i += 1;
      continue;
    }

    if (ch === "?") {
      regex += "[^/]";
      i += 1;
      continue;
    }

    if (ch === "{") {
      const close = normalized.indexOf("}", i);

      if (close > i) {
        const parts = normalized
          .slice(i + 1, close)
          .split(",")
          .map((part) => part.split("").map(escapeRegex).join(""));
        regex += `(?:${parts.join("|")})`;
        i = close + 1;
        continue;
      }
    }

    regex += escapeRegex(ch);
    i += 1;
  }

  return regex;
};

const scopeCache = new Map();

export const compileGlob = (pattern) => {
  const normalized = normalizePath(pattern);
  const cached = globCache.get(normalized);

  if (cached) return cached;

  const compiled = new RegExp(`^${globToRegexBody(normalized)}$`);
  globCache.set(normalized, compiled);

  return compiled;
};

export const extractScope = (targetPath, scopePattern) => {
  const normalizedPattern = normalizePath(scopePattern);
  let compiled = scopeCache.get(normalizedPattern);

  if (!compiled) {
    compiled = new RegExp(`^(${globToRegexBody(normalizedPattern)})(?:/(.*))?$`);
    scopeCache.set(normalizedPattern, compiled);
  }

  const match = compiled.exec(normalizePath(targetPath));

  if (!match) return null;

  return {
    scope: match[1],
    innerPath: match[2] ?? "",
  };
};

const matchExactOrDirGlob = (value, pattern) => {
  const normalizedPattern = normalizePath(pattern);

  if (compileGlob(normalizedPattern).test(value)) return true;

  if (normalizedPattern.endsWith("/**")) {
    const base = normalizedPattern.slice(0, -3);

    if (compileGlob(base).test(value)) return true;
  }

  return false;
};

export const matchPathGlob = (targetPath, pattern) => {
  const cleanTarget = normalizePath(targetPath);

  if (matchExactOrDirGlob(cleanTarget, pattern)) return true;

  const strippedTarget = stripExtension(cleanTarget);
  const strippedPattern = stripExtension(normalizePath(pattern));

  if (strippedTarget !== cleanTarget || strippedPattern !== normalizePath(pattern)) {
    return matchExactOrDirGlob(strippedTarget, strippedPattern);
  }

  return false;
};

export const matchesAnyGlob = (targetPath, patterns) => {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;

  return patterns.some((pattern) => matchPathGlob(targetPath, pattern));
};

export const matchesSpecifierGlob = (specifier, patterns) => {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;

  return patterns.some((pattern) => matchExactOrDirGlob(specifier, pattern));
};

const workspaceRootOf = (relPath) => {
  const match = WORKSPACE_ROOT.exec(relPath);

  return match ? match[1] : "";
};

const expandAliasTarget = (target, fromRelPath) => {
  if (!target.includes("<root>")) return target;

  const root = workspaceRootOf(fromRelPath);

  if (!root) {
    return normalizePath(target.replace("<root>/", "").replace("<root>", ""));
  }

  return normalizePath(target.replace("<root>", root));
};

const matchPackageMapping = (source, packages) => {
  if (!packages || typeof packages !== "object") return null;

  for (const [pattern, target] of Object.entries(packages)) {
    if (pattern.includes("*")) {
      const starIndex = pattern.indexOf("*");
      const prefix = pattern.slice(0, starIndex);
      const suffix = pattern.slice(starIndex + 1);

      if (!source.startsWith(prefix)) continue;

      const rest = source.slice(prefix.length);

      if (suffix) {
        if (!rest.endsWith(suffix)) continue;

        const captured = rest.slice(0, rest.length - suffix.length);

        return normalizePath(target.replace("*", captured));
      }

      const slashIndex = rest.indexOf("/");
      const pkgName = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
      const subpath = slashIndex === -1 ? "" : rest.slice(slashIndex + 1);

      if (!pkgName) continue;

      const mappedBase = target.replace("*", pkgName);

      return normalizePath(subpath ? `${mappedBase}/${subpath}` : mappedBase);
    }

    if (source === pattern) {
      return normalizePath(target);
    }

    if (source.startsWith(`${pattern}/`)) {
      return normalizePath(`${target}/${source.slice(pattern.length + 1)}`);
    }
  }

  return null;
};

export const resolveImportTarget = (source, fromRelPath, options = {}) => {
  if (typeof source !== "string" || source.length === 0) {
    return null;
  }

  if (source.startsWith(".")) {
    const fromDir = posix.dirname(normalizePath(fromRelPath));
    const resolved = posix.normalize(fromDir === "." ? source : `${fromDir}/${source}`);

    return {
      kind: "internal",
      path: normalizePath(resolved),
      specifier: source,
    };
  }

  const aliases = options.aliases;

  if (aliases && typeof aliases === "object") {
    for (const [prefix, rawTarget] of Object.entries(aliases)) {
      if (source.startsWith(prefix)) {
        const expanded = expandAliasTarget(rawTarget, fromRelPath);
        const remainder = source.slice(prefix.length);
        const joined =
          expanded.endsWith("/") || !expanded
            ? `${expanded}${remainder}`
            : `${expanded}/${remainder}`;

        return {
          kind: "internal",
          path: normalizePath(joined),
          specifier: source,
        };
      }
    }
  }

  const mappedPackage = matchPackageMapping(source, options.packages);

  if (mappedPackage !== null) {
    return {
      kind: "internal",
      path: mappedPackage,
      specifier: source,
    };
  }

  return {
    kind: "external",
    path: null,
    specifier: source,
  };
};

export const onImportSource = (visitor) => ({
  ImportDeclaration(node) {
    if (typeof node.source?.value === "string") {
      visitor(node, node.source.value);
    }
  },
  ExportNamedDeclaration(node) {
    if (typeof node.source?.value === "string") {
      visitor(node, node.source.value);
    }
  },
  ExportAllDeclaration(node) {
    if (typeof node.source?.value === "string") {
      visitor(node, node.source.value);
    }
  },
  ImportExpression(node) {
    if (node.source?.type === "Literal" && typeof node.source.value === "string") {
      visitor(node, node.source.value);
    }
  },
});
