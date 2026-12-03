import {
  matchesAnyGlob,
  matchesSpecifierGlob,
  onImportSource,
  repoRelativePath,
} from "../shared/imports.mjs";

const vendorBoundaries = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Restrict third-party or framework package imports to designated adapter/wrapper directories.",
    },
    messages: {
      disallowedVendor: "Package '{{specifier}}' may only be imported in {{allowIn}}.",
      customMessage: "{{message}}",
    },
    schema: [
      {
        type: "object",
        properties: {
          ignoreFiles: { type: "array", items: { type: "string" } },
          rules: {
            type: "array",
            items: {
              type: "object",
              properties: {
                packages: { type: "array", items: { type: "string" } },
                allowIn: { type: "array", items: { type: "string" } },
                message: { type: "string" },
              },
              required: ["packages", "allowIn"],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const config = context.options?.[0];

    if (!config || !Array.isArray(config.rules) || config.rules.length === 0) return {};

    const fromRelPath = repoRelativePath(context);

    if (!fromRelPath) return {};

    if (matchesAnyGlob(fromRelPath, config.ignoreFiles)) return {};

    return onImportSource((node, source) => {
      for (const rule of config.rules) {
        if (!matchesSpecifierGlob(source, rule.packages)) continue;

        if (matchesAnyGlob(fromRelPath, rule.allowIn)) continue;

        if (typeof rule.message === "string" && rule.message.length > 0) {
          context.report({
            node,
            messageId: "customMessage",
            data: { message: rule.message },
          });
        } else {
          context.report({
            node,
            messageId: "disallowedVendor",
            data: { specifier: source, allowIn: rule.allowIn.join(", ") },
          });
        }

        return;
      }
    });
  },
};

export default vendorBoundaries;
