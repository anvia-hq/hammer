import type { Options } from "tsup";

export default {
  entry: { index: "src/index.ts", post: "src/post.ts", "codex-mcp": "src/codex-mcp.ts" },
  format: ["esm"],
  platform: "node",
  target: "node24",
  noExternal: [/.*/],
  splitting: false,
  sourcemap: false,
  clean: true,
  banner: {
    js: 'import { createRequire as __hammerCreateRequire } from "node:module"; const require = __hammerCreateRequire(import.meta.url);',
  },
} satisfies Options;
