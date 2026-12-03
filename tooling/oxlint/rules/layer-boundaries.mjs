import {
  extractScope,
  matchesAnyGlob,
  matchesSpecifierGlob,
  onImportSource,
  repoRelativePath,
  resolveImportTarget,
} from "../shared/imports.mjs";

const normalizeGraphs = (config) => {
  if (Array.isArray(config.graphs)) return config.graphs;

  if (Array.isArray(config.layers)) {
    return [{ name: "layers", layers: config.layers }];
  }

  return [];
};

const classifyLayer = (filePath, layers) => {
  for (const layer of layers) {
    if (matchesAnyGlob(filePath, layer.files)) {
      return layer;
    }
  }

  return null;
};

const layerBoundaries = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Enforce layered dependency graphs across package rings, intra-module roles, and encapsulation boundaries.",
    },
    messages: {
      disallowedLayer:
        "Layer '{{fromLayer}}' cannot import from layer '{{toLayer}}' ({{specifier}}). Allowed layers: {{allowed}}.",
      forbiddenTarget: "Layer '{{fromLayer}}' cannot import '{{specifier}}'.",
      privateBoundary: "Cannot import private file '{{specifier}}' from outside '{{scope}}'.",
    },
    schema: [
      {
        type: "object",
        properties: {
          aliases: { type: "object" },
          packages: { type: "object" },
          ignoreFiles: { type: "array", items: { type: "string" } },
          layers: { type: "array" },
          graphs: { type: "array" },
          encapsulation: { type: "array" },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const config = context.options?.[0];

    if (!config || typeof config !== "object") return {};

    const fromRelPath = repoRelativePath(context);

    if (!fromRelPath) return {};

    if (matchesAnyGlob(fromRelPath, config.ignoreFiles)) return {};

    const graphs = normalizeGraphs(config);
    const encapsulation = Array.isArray(config.encapsulation) ? config.encapsulation : [];

    if (graphs.length === 0 && encapsulation.length === 0) return {};

    const matchedGraphs = [];

    for (const graph of graphs) {
      if (!Array.isArray(graph.layers)) continue;

      const sourceLayer = classifyLayer(fromRelPath, graph.layers);

      if (sourceLayer) {
        matchedGraphs.push({ graph, sourceLayer });
      }
    }

    return onImportSource((node, source) => {
      const target = resolveImportTarget(source, fromRelPath, config);

      if (!target) return;

      for (const { graph, sourceLayer } of matchedGraphs) {
        if (target.kind === "external") {
          if (matchesSpecifierGlob(target.specifier, sourceLayer.forbidExternal)) {
            context.report({
              node,
              messageId: "forbiddenTarget",
              data: { fromLayer: sourceLayer.name, specifier: source },
            });

            return;
          }

          continue;
        }

        if (
          matchesAnyGlob(target.path, sourceLayer.forbid) ||
          matchesSpecifierGlob(target.specifier, sourceLayer.forbidExternal)
        ) {
          context.report({
            node,
            messageId: "forbiddenTarget",
            data: { fromLayer: sourceLayer.name, specifier: source },
          });

          return;
        }

        const targetLayer = classifyLayer(target.path, graph.layers);

        if (!targetLayer) continue;

        const allowed = Array.isArray(sourceLayer.allow) ? sourceLayer.allow : [];

        if (!allowed.includes(targetLayer.name)) {
          context.report({
            node,
            messageId: "disallowedLayer",
            data: {
              fromLayer: sourceLayer.name,
              toLayer: targetLayer.name,
              specifier: source,
              allowed: allowed.length > 0 ? allowed.join(", ") : "none",
            },
          });

          return;
        }
      }

      if (target.kind !== "internal") return;

      for (const rule of encapsulation) {
        if (!rule.scope || !Array.isArray(rule.private)) continue;

        const targetMatch = extractScope(target.path, rule.scope);

        if (!targetMatch) continue;

        const sourceMatch = extractScope(fromRelPath, rule.scope);

        if (sourceMatch && sourceMatch.scope === targetMatch.scope) continue;

        if (matchesAnyGlob(fromRelPath, rule.allowFrom)) continue;

        if (matchesAnyGlob(targetMatch.innerPath, rule.private)) {
          context.report({
            node,
            messageId: "privateBoundary",
            data: { specifier: source, scope: targetMatch.scope },
          });

          return;
        }
      }
    });
  },
};

export default layerBoundaries;
