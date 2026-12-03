import { normalizePath, onImportSource } from "../shared/imports.mjs";

const layerThatReadsHooks = (file) => file.includes("/routes/") || file.includes("/components/");

const noAtomImport = {
  meta: {
    type: "suggestion",
    docs: { description: "Routes and components read atoms through hooks." },
    messages: {
      noAtomImport: "Routes and components do not import atoms. Call the module's hook.",
    },
    schema: [],
  },
  create(context) {
    const file = normalizePath(context.filename);

    if (!layerThatReadsHooks(file)) return {};

    return onImportSource((node, source) => {
      if (!source.includes("/atoms/") && !source.endsWith("/atoms")) return;

      context.report({ node, messageId: "noAtomImport" });
    });
  },
};

export default noAtomImport;
