import { describe, expect, it } from "bun:test";
import { lint } from "../testing/lint.mjs";

const rule = "vendor-boundaries";

const config = {
  rules: [
    {
      packages: ["@base-ui/react", "@base-ui/react/**"],
      allowIn: ["packages/ui/**", "src/components/ui/**"],
      message: "Import Base UI through the UI primitives layer.",
    },
    {
      packages: ["drizzle-orm", "drizzle-orm/**"],
      allowIn: ["packages/db/**", "**/repository.ts", "**/repository/**"],
    },
  ],
};

describe(`zstack/${rule}`, () => {
  it("is a no-op without rules", () => {
    expect(
      lint(rule, 'import { eq } from "drizzle-orm";\n', "apps/api/src/router.ts"),
    ).toHaveLength(0);
  });

  it("blocks vendor imports outside allowed directories", () => {
    const uiMessages = lint(
      rule,
      'import { Slider } from "@base-ui/react/slider";\n',
      "apps/web/src/routes/settings.tsx",
      config,
    );
    expect(uiMessages).toHaveLength(1);
    expect(uiMessages[0]).toContain("Import Base UI through the UI primitives layer.");

    expect(
      lint(
        rule,
        'import { eq } from "drizzle-orm";\n',
        "apps/api/src/modules/tools/service.ts",
        config,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'export { pgTable } from "drizzle-orm/pg-core";\n',
        "apps/api/src/modules/tools/router.ts",
        config,
      ),
    ).toHaveLength(1);

    expect(
      lint(
        rule,
        'export const load = () => import("drizzle-orm/pg-core");\n',
        "apps/api/src/modules/tools/router.ts",
        config,
      ),
    ).toHaveLength(1);
  });

  it("allows vendor imports inside designated adapter layers", () => {
    expect(
      lint(
        rule,
        'import { Slider } from "@base-ui/react/slider";\n',
        "packages/ui/src/slider.tsx",
        config,
      ),
    ).toHaveLength(0);

    expect(
      lint(
        rule,
        'import { eq } from "drizzle-orm";\n',
        "apps/api/src/modules/tools/repository.ts",
        config,
      ),
    ).toHaveLength(0);

    expect(
      lint(
        rule,
        'import { pgTable } from "drizzle-orm/pg-core";\n',
        "packages/db/src/schema/tools.ts",
        config,
      ),
    ).toHaveLength(0);
  });
});
