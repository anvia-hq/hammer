import { describe, expect, it, vi } from "vitest";

import {
  buildRepairPrompt,
  type Finding,
  type ReviewBatch,
  ReviewBatchSchema,
  runWithRepair,
  salvageTruncatedReview,
  validateBatchOutput,
} from "../src/schema";

function validFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    path: "src/app.ts",
    line: 12,
    severity: "high",
    category: "correctness",
    title: "Null check missing",
    body: "Dereferences a possibly null value; guard before use.",
    confidence: 0.9,
    ...overrides,
  };
}

function validBatch(overrides: Partial<ReviewBatch> = {}): ReviewBatch {
  return {
    summary: "Adds null handling to the login flow.",
    findings: [validFinding()],
    generalNotes: ["Looks solid overall."],
    ...overrides,
  };
}

describe("validateBatchOutput", () => {
  it("passes a valid batch", () => {
    const result = validateBatchOutput(validBatch());
    expect(result.ok).toBe(true);

    if (result.ok) expect(result.value.summary).toContain("null handling");
  });

  it("trims a title of 121 chars instead of rejecting the batch", () => {
    const result = validateBatchOutput(
      validBatch({ findings: [validFinding({ title: "t".repeat(121) })] }),
    );
    expect(result.ok).toBe(true);

    if (result.ok) expect(result.value.findings[0]?.title).toBe(`${"t".repeat(119)}…`);
  });

  it("trims a body of 1501 chars", () => {
    const result = validateBatchOutput(
      validBatch({ findings: [validFinding({ body: "b".repeat(1501) })] }),
    );
    expect(result.ok).toBe(true);

    if (result.ok) expect(result.value.findings[0]?.body).toHaveLength(1500);
  });

  it("trims a general note of 301 chars and a change of 161 chars", () => {
    const result = validateBatchOutput(
      validBatch({ generalNotes: ["n".repeat(301)], changes: ["c".repeat(161)] }),
    );
    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.value.generalNotes[0]).toHaveLength(300);
      expect(result.value.changes?.[0]).toHaveLength(160);
    }
  });

  it("keeps the 25 most severe of 26 findings instead of failing", () => {
    const findings = Array.from({ length: 26 }, (_, i) =>
      validFinding({
        title: `Finding ${i}`,
        line: i + 1,
        severity: i === 25 ? "high" : "low",
      }),
    );
    const result = validateBatchOutput(validBatch({ findings }));
    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.value.findings).toHaveLength(25);
      expect(result.value.findings.map((f) => f.title)).toContain("Finding 25");
      expect(result.value.findings.map((f) => f.title)).not.toContain("Finding 24");
    }
  });

  it("keeps 5 of 6 general notes", () => {
    const result = validateBatchOutput(
      validBatch({ generalNotes: ["n1", "n2", "n3", "n4", "n5", "n6"] }),
    );
    expect(result.ok).toBe(true);

    if (result.ok) expect(result.value.generalNotes).toHaveLength(5);
  });

  it("trims a summary of 601 chars", () => {
    const result = validateBatchOutput(validBatch({ summary: "s".repeat(601) }));
    expect(result.ok).toBe(true);

    if (result.ok) expect(result.value.summary).toHaveLength(600);
  });

  it("rejects confidence above 1", () => {
    expect(
      validateBatchOutput(validBatch({ findings: [validFinding({ confidence: 1.1 })] })).ok,
    ).toBe(false);
  });

  it("rejects a bad severity", () => {
    const raw = {
      ...validBatch(),
      findings: [{ ...validFinding(), severity: "critical" as unknown as Finding["severity"] }],
    };
    const result = validateBatchOutput(raw);
    expect(result.ok).toBe(false);

    if (!result.ok) expect(result.issues[0]?.path).toContain("severity");
  });

  it("rejects a bad category", () => {
    const raw = { ...validBatch(), findings: [{ ...validFinding(), category: "style" }] };
    const result = validateBatchOutput(raw);
    expect(result.ok).toBe(false);

    if (!result.ok) expect(result.issues[0]?.path).toContain("category");
  });

  it("allows optional fields to be omitted", () => {
    const {
      startLine: _start,
      suggestion: _sug,
      ruleId: _rule,
      ...rest
    } = validFinding({
      startLine: 4,
      suggestion: "x",
      ruleId: "r1",
    });
    expect(validateBatchOutput(validBatch({ findings: [rest] })).ok).toBe(true);
    expect(validateBatchOutput(validBatch({ generalNotes: [] })).ok).toBe(true);
  });

  it("parses JSON string input", () => {
    const result = validateBatchOutput(JSON.stringify(validBatch()));
    expect(result.ok).toBe(true);
  });

  it("accepts JSON wrapped in a code fence or prose", () => {
    const json = JSON.stringify(validBatch());
    expect(validateBatchOutput(`\`\`\`json\n${json}\n\`\`\``).ok).toBe(true);
    expect(validateBatchOutput(`Here is my review:\n${json}\nHope that helps.`).ok).toBe(true);
  });

  it("keeps valid JSON whose string values contain a code fence", () => {
    const fence = "```";
    const batch = validBatch({
      findings: [validFinding({ suggestion: `${fence}ts\nconst x = 1;\n${fence}` })],
    });
    const result = validateBatchOutput(JSON.stringify(batch));
    expect(result.ok).toBe(true);

    if (result.ok) expect(result.value.findings[0]?.suggestion).toContain(fence);
  });

  it("reports the length and whether truncated output ended with a brace", () => {
    const json = JSON.stringify(validBatch());
    const cut = validateBatchOutput(json.slice(0, json.length - 20));
    expect(cut.ok).toBe(false);

    if (!cut.ok) {
      expect(cut.issues[0]?.message).toContain("does not end with }");
      expect(cut.issues[0]?.message).toContain(`${json.length - 20} chars`);
    }
  });

  it("returns an issue for invalid JSON strings", () => {
    const result = validateBatchOutput("{not json");
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.issues.length).toBe(1);
      expect(result.issues[0]?.path).toBe("(root)");
    }
  });

  it("returns readable path and message per issue without throwing", () => {
    const result = validateBatchOutput({});
    expect(result.ok).toBe(false);

    if (!result.ok) {
      for (const issue of result.issues) {
        expect(typeof issue.path).toBe("string");
        expect(typeof issue.message).toBe("string");
      }
    }
  });
});

describe("ReviewBatchSchema", () => {
  it("matches the spec shape", () => {
    expect(Object.keys(ReviewBatchSchema.shape).sort()).toEqual([
      "changes",
      "findings",
      "generalNotes",
      "summary",
    ]);
  });
});

describe("details and changes", () => {
  it("accepts a bounded details string and change bullets", () => {
    const result = validateBatchOutput(
      validBatch({
        changes: ["Extracted retry logic into one module"],
        findings: [validFinding({ details: "- `src/app.ts:12` — unguarded read" })],
      }),
    );
    expect(result.ok).toBe(true);
  });

  it("trims oversized details and extra changes", () => {
    expect(
      validateBatchOutput(validBatch({ findings: [validFinding({ details: "x".repeat(1201) })] }))
        .ok,
    ).toBe(true);
    const many = validateBatchOutput(validBatch({ changes: Array(7).fill("Changed a thing") }));
    expect(many.ok).toBe(true);

    if (many.ok) expect(many.value.changes).toHaveLength(6);
  });
});

describe("buildRepairPrompt", () => {
  it("includes the original prompt and each issue", () => {
    const prompt = buildRepairPrompt("original prompt", [
      { path: "findings.0.title", message: "Too long" },
    ]);
    expect(prompt).toContain("original prompt");
    expect(prompt).toContain("findings.0.title");
    expect(prompt).toContain("Too long");
  });
});

describe("runWithRepair", () => {
  it("uses the first result when valid, calling generate once", async () => {
    const generate = vi.fn(() => validBatch());
    const result = await runWithRepair({ prompt: "review this", generate });
    expect(result.ok).toBe(true);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith("review this");
  });

  it("repairs once and uses the second result, with issue text in the repair prompt", async () => {
    const bad = validBatch({ findings: [validFinding({ confidence: 5 })] });
    const good = validBatch();
    const prompts: string[] = [];
    const generate = vi.fn((prompt: string) => {
      prompts.push(prompt);
      return prompts.length === 1 ? bad : good;
    });
    const result = await runWithRepair({ prompt: "review this", generate });
    expect(result.ok).toBe(true);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(prompts[0]).toBe("review this");
    expect(prompts[1]).not.toBe("review this");
    expect(prompts[1]).toContain("summary");
  });

  it("returns schema_violation after a failed repair without throwing", async () => {
    const bad = validBatch({ findings: [validFinding({ confidence: 5 })] });
    const generate = vi.fn(() => bad);
    const result = await runWithRepair({ prompt: "review this", generate });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ ok: false, error: "schema_violation" });

    if (!result.ok) expect(result.issues.length).toBeGreaterThan(0);
  });

  it("returns a coded generate_failed failure when generate throws", async () => {
    const generate = vi.fn(() => {
      throw new Error("model unavailable");
    });
    const result = await runWithRepair({ prompt: "review this", generate });
    expect(result).toMatchObject({ ok: false, error: "generate_failed" });

    if (!result.ok) expect(result.issues[0]?.message).toContain("model unavailable");
  });
});

describe("salvageTruncatedReview", () => {
  it("salvages complete findings from output cut off mid-JSON", () => {
    const full = JSON.stringify(
      validBatch({
        findings: [validFinding({ title: "First" }), validFinding({ title: "Second" })],
      }),
    );
    const cut = full.slice(0, full.lastIndexOf(`"Second"`));
    const salvaged = salvageTruncatedReview(cut);
    expect(salvaged).not.toBeNull();
    expect(salvaged?.batch.findings.map((finding) => finding.title)).toEqual(["First"]);
    expect(salvaged?.salvagedCount).toBe(1);
    expect(salvaged?.droppedCount).toBe(0);
  });

  it("handles braces inside strings when finding the salvageable prefix", () => {
    const full = JSON.stringify(
      validBatch({
        summary: "Handles {braces} in text",
        findings: [
          validFinding({ body: "Uses {x} and } oddly" }),
          validFinding({ title: "Second" }),
        ],
      }),
    );
    const cut = full.slice(0, full.lastIndexOf(`"Second"`));
    const salvaged = salvageTruncatedReview(cut);
    expect(salvaged?.batch.findings).toHaveLength(1);
    expect(salvaged?.batch.summary).toContain("{braces}");
  });

  it("drops invalid findings but keeps valid ones", () => {
    const full = JSON.stringify(validBatch({ findings: [validFinding({ title: "Good" })] }));
    const broken = `{"path": "src/app.ts"}`;
    const cut = `${full.slice(0, full.lastIndexOf("]"))}, ${broken}`;
    const salvaged = salvageTruncatedReview(cut);
    expect(salvaged?.batch.findings.map((finding) => finding.title)).toEqual(["Good"]);
    expect(salvaged?.droppedCount).toBe(1);
  });

  it("returns null when nothing salvageable remains", () => {
    expect(salvageTruncatedReview("not json at all")).toBeNull();
    expect(
      salvageTruncatedReview(`{"summary": 42, "findings": [], "generalNotes": []}`),
    ).toBeNull();
    expect(
      salvageTruncatedReview(
        JSON.stringify(
          validBatch({
            findings: [
              { ...validFinding(), severity: "critical" as unknown as Finding["severity"] },
            ],
          }),
        ),
      ),
    ).toBeNull();
  });

  it("returns null for complete valid output and for unparseable fragments", () => {
    expect(salvageTruncatedReview(JSON.stringify(validBatch()))).toBeNull();
    expect(salvageTruncatedReview('{"summary": }')).toBeNull();
  });
});
