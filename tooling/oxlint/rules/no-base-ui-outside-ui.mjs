import { normalizePath, onImportSource } from "../shared/imports.mjs";

const noBaseUiOutsideUi = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Only the UI primitives layer (packages/ui/ or src/components/) may import @base-ui/react.",
    },
    messages: {
      noBaseUiOutsideUi:
        "Import Base UI through your shared UI wrapper. Only packages/ui/ or src/components/ may import @base-ui/react.",
    },
    schema: [],
  },
  create(context) {
    const file = normalizePath(context.filename);

    if (file.includes("/packages/ui/") || file.includes("/src/components/")) return {};

    return onImportSource((node, source) => {
      if (!source.startsWith("@base-ui/react")) return;

      context.report({ node, messageId: "noBaseUiOutsideUi" });
    });
  },
};

export default noBaseUiOutsideUi;
