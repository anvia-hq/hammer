import { matchesAnyGlob, repoRelativePath } from "../shared/imports.mjs";

const isReExport = (node) =>
  (node.type === "ExportAllDeclaration" || node.type === "ExportNamedDeclaration") &&
  node.source != null;

const noBarrelFile = {
  meta: {
    type: "suggestion",
    docs: { description: "Disallow barrel files that only re-export from other modules." },
    messages: { noBarrelFile: "Barrel files are not allowed. Import from the exact file." },
    schema: [
      {
        type: "object",
        properties: {
          allowPaths: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const allowPaths = context.options?.[0]?.allowPaths;

    if (Array.isArray(allowPaths) && matchesAnyGlob(repoRelativePath(context), allowPaths)) {
      return {};
    }

    return {
      Program(node) {
        if (node.body.length > 0 && node.body.every(isReExport)) {
          context.report({ node, messageId: "noBarrelFile" });
        }
      },
    };
  },
};

export default noBarrelFile;
