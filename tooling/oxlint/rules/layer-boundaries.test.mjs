import { describe, expect, it } from "bun:test";
import { lint } from "../testing/lint.mjs";

const rule = "layer-boundaries";

const productMonorepoConfig = {
  aliases: { "@/": "<root>/src/" },
  packages: { "@repo/*": "packages/*/src" },
  graphs: [
    {
      name: "package-rings",
      layers: [
        {
          name: "contracts",
          files: ["packages/{protocol,shared,contracts}/**"],
          allow: ["contracts"],
        },
        { name: "db", files: ["packages/db/**"], allow: ["db", "contracts"] },
        { name: "ui", files: ["packages/ui/**"], allow: ["ui", "contracts"] },
        { name: "capabilities", files: ["packages/**"], allow: ["capabilities", "contracts"] },
        {
          name: "client-apps",
          files: ["apps/{web,platform,cli}/**"],
          allow: ["client-apps", "ui", "contracts", "capabilities"],
        },
        {
          name: "server-apps",
          files: ["apps/{api,control-plane,runtime,worker}/**"],
          allow: ["server-apps", "db", "capabilities", "contracts"],
        },
      ],
    },
    {
      name: "module-layers",
      layers: [
        {
          name: "domain",
          files: ["**/modules/*/domain/**", "**/modules/*/{types,schema}.ts"],
          allow: ["domain"],
          forbid: ["packages/db/**"],
          forbidExternal: [
            "drizzle-orm",
            "drizzle-orm/**",
            "hono",
            "hono/**",
            "react",
            "react/**",
            "jotai",
            "jotai/**",
          ],
        },
        {
          name: "repository",
          files: ["**/modules/*/repository.ts", "**/modules/*/repository/**"],
          allow: ["repository", "domain"],
        },
        {
          name: "service",
          files: ["**/modules/*/service.ts", "**/modules/*/service/**"],
          allow: ["service", "repository", "domain"],
        },
        {
          name: "router",
          files: ["**/modules/*/router.ts", "**/modules/*/router/**"],
          allow: ["router", "service", "domain"],
          forbid: ["packages/db/**"],
        },
        {
          name: "atoms",
          files: ["**/modules/*/atoms/**"],
          allow: ["atoms", "domain"],
        },
        {
          name: "hooks",
          files: ["**/modules/*/hooks/**"],
          allow: ["hooks", "atoms", "domain"],
        },
        {
          name: "components",
          files: ["**/modules/*/components/**"],
          allow: ["components", "hooks", "domain"],
        },
        {
          name: "routes",
          files: ["**/routes/**"],
          allow: ["routes", "components", "hooks", "domain"],
        },
      ],
    },
  ],
  encapsulation: [
    { scope: "apps/*", private: ["**"] },
    { scope: "packages/*", private: ["src/internal/**"] },
    {
      scope: "**/modules/*",
      private: ["repository.ts", "repository/**", "atoms/**"],
    },
    {
      scope: "**/modules/*",
      private: ["router.ts", "router/**"],
      allowFrom: ["apps/*/src/{index,app,server,router}.ts"],
    },
  ],
};

const libraryMonorepoConfig = {
  packages: { "@anvia/*": "packages/*/src" },
  graphs: [
    {
      name: "package-rings",
      layers: [
        { name: "kernel", files: ["packages/{core,logger}/**"], allow: ["kernel"] },
        {
          name: "adapters",
          files: ["packages/{provider,memory,vector,observability,graph,embedding,tool}-*/**"],
          allow: ["adapters", "kernel"],
        },
        {
          name: "shells",
          files: ["packages/{server,client,react,cli,mcp,durable,extensions}/**"],
          allow: ["shells", "adapters", "kernel"],
        },
      ],
    },
  ],
  encapsulation: [
    { scope: "packages/*", private: ["src/internal/**"] },
    {
      scope: "packages/{provider,memory,vector,observability,graph,embedding,tool}-*",
      private: ["**"],
      allowFrom: ["packages/{server,client,react,cli}/**"],
    },
  ],
};

describe(`zstack/${rule}`, () => {
  it("is a no-op without options", () => {
    expect(
      lint(rule, 'import { x } from "./repository";\n', "apps/api/src/modules/tools/router.ts"),
    ).toHaveLength(0);
  });

  it("enforces package rings in product monorepos", () => {
    expect(
      lint(
        rule,
        'import { db } from "@repo/db";\n',
        "apps/platform/src/modules/tools/hooks/use-tools.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'import { db } from "@repo/db/schema";\n',
        "packages/ui/src/button.tsx",
        productMonorepoConfig,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'import { Button } from "@repo/ui/button";\n',
        "apps/platform/src/modules/tools/components/panel.tsx",
        productMonorepoConfig,
      ),
    ).toHaveLength(0);
  });

  it("enforces backend module layers and forbids db in router or domain", () => {
    expect(
      lint(
        rule,
        'import { findTools } from "./repository";\n',
        "apps/api/src/modules/tools/router.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'import { db } from "@repo/db";\n',
        "apps/api/src/modules/tools/router.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'import { eq } from "drizzle-orm";\n',
        "apps/api/src/modules/tools/domain/pricing.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'import { getTool } from "./service";\nimport type { Tool } from "./types";\n',
        "apps/api/src/modules/tools/router.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(0);

    expect(
      lint(
        rule,
        'import { findTool } from "./repository";\nimport { calc } from "./domain/pricing";\n',
        "apps/api/src/modules/tools/service.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(0);
  });

  it("enforces frontend module layers via relative and <root> alias imports", () => {
    expect(
      lint(
        rule,
        'import { threadsAtom } from "@/modules/threads/atoms/threads-atom";\n',
        "apps/platform/src/modules/threads/components/row.tsx",
        productMonorepoConfig,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'import { useThreads } from "../hooks/use-threads";\n',
        "apps/platform/src/modules/threads/atoms/threads-atom.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'import { Row } from "../components/row";\n',
        "apps/platform/src/modules/threads/hooks/use-threads.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'import { threadsAtom } from "../atoms/threads-atom";\n',
        "apps/platform/src/modules/threads/hooks/use-threads.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(0);
  });

  it("enforces cross-module, cross-app, and allowFrom encapsulation", () => {
    expect(
      lint(
        rule,
        'import { findTool } from "../tools/repository";\n',
        "apps/api/src/modules/endpoints/service.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'import { listTools } from "../tools/service";\n',
        "apps/api/src/modules/endpoints/service.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(0);

    expect(
      lint(
        rule,
        'import { toolsRouter } from "./modules/tools/router";\n',
        "apps/api/src/app.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(0);

    expect(
      lint(
        rule,
        'import { toolsRouter } from "../tools/router";\n',
        "apps/api/src/modules/endpoints/service.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'import { secret } from "../../../api/src/modules/tools/service";\n',
        "apps/platform/src/modules/tools/hooks/use-tools.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(1);
  });

  it("catches re-exports and dynamic imports", () => {
    expect(
      lint(
        rule,
        'export { findTool } from "./repository";\n',
        "apps/api/src/modules/tools/router.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'export const load = () => import("./repository");\n',
        "apps/api/src/modules/tools/router.ts",
        productMonorepoConfig,
      ),
    ).toHaveLength(1);
  });

  it("enforces library monorepo rings, adapter isolation, and src/internal privacy", () => {
    expect(
      lint(
        rule,
        'import { openai } from "@anvia/provider-openai";\n',
        "packages/core/src/agent/run.ts",
        libraryMonorepoConfig,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'import { anthropic } from "@anvia/provider-anthropic";\n',
        "packages/provider-openai/src/index.ts",
        libraryMonorepoConfig,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'import { hook } from "@anvia/core/internal/hooks/runtime";\n',
        "packages/provider-openai/src/index.ts",
        libraryMonorepoConfig,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'import { Agent } from "@anvia/core";\nimport { helper } from "./helper";\n',
        "packages/provider-openai/src/index.ts",
        libraryMonorepoConfig,
      ),
    ).toHaveLength(0);

    expect(
      lint(
        rule,
        'import { hook } from "../internal/hooks/runtime";\n',
        "packages/core/src/agent/run.ts",
        libraryMonorepoConfig,
      ),
    ).toHaveLength(0);

    expect(
      lint(
        rule,
        'import { openai } from "@anvia/provider-openai";\nimport { Agent } from "@anvia/core";\n',
        "packages/server/src/index.ts",
        libraryMonorepoConfig,
      ),
    ).toHaveLength(0);
  });

  it("supports top-level layers shorthand for single-app repos", () => {
    const singleApp = {
      aliases: { "@/": "src/" },
      layers: [
        { name: "lib", files: ["src/lib/**"], allow: ["lib"] },
        { name: "components", files: ["src/components/**"], allow: ["components", "lib"] },
        { name: "routes", files: ["src/routes/**"], allow: ["routes", "components", "lib"] },
      ],
    };

    expect(
      lint(rule, 'import { Page } from "@/routes/home";\n', "src/lib/format.ts", singleApp),
    ).toHaveLength(1);

    expect(
      lint(rule, 'import { fmt } from "@/lib/format";\n', "src/routes/home.tsx", singleApp),
    ).toHaveLength(0);
  });
});
