import { describe, expect, it, vi } from "vitest";
import { main } from "../src/index";

describe("action entries", () => {
  it("starts the main run", async () => {
    const mockRunAction = vi.fn(async () => {});
    const mockRuntime = {} as NonNullable<Parameters<typeof main>[1]>;
    await main(mockRunAction, mockRuntime);
    expect(mockRunAction).toHaveBeenCalledOnce();
    expect(mockRunAction).toHaveBeenCalledWith(mockRuntime, process.env);
  });
  it("exposes post cleanup", async () => {
    expect((await import("../src/post")).post).toBeTypeOf("function");
  });
});
