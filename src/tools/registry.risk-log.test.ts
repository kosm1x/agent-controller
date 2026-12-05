/**
 * The risk-tier audit line of ToolRegistry.executeDirect: a high- or
 * medium-tier call writes one line with the tool, its tier and the length of
 * the serialised arguments, never their content. Synthetic tools and values.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { logWarn } = vi.hoisted(() => ({ logWarn: vi.fn() }));
vi.mock("../lib/logger.js", () => {
  const child = {
    warn: (...a: unknown[]) => logWarn(...a),
    info: () => {},
    error: () => {},
    debug: () => {},
    trace: () => {},
    child: () => child,
  };
  return { createLogger: () => child, logger: child };
});

import { ToolRegistry } from "./registry.js";
import type { Tool } from "./types.js";

const MESSAGE = "destructive tool called";

function probeTool(name: string, riskTier?: "high" | "medium") {
  const runs = { count: 0 };
  const tool: Tool = {
    name,
    ...(riskTier && { riskTier }),
    // Read-only, so the Rule-of-Two trifecta cannot raise the tier.
    readOnlyHint: true,
    definition: {
      type: "function",
      function: {
        name,
        description: "probe",
        parameters: { type: "object", properties: {} },
      },
    },
    execute: async () => {
      runs.count++;
      return "ok";
    },
  };
  return { tool, runs };
}

function riskLines(): Array<Record<string, unknown>> {
  return logWarn.mock.calls
    .filter((c) => c[1] === MESSAGE)
    .map((c) => c[0] as Record<string, unknown>);
}

beforeEach(() => {
  logWarn.mockClear();
});

describe("risk-tier audit line", () => {
  it("a high-tier call writes one line with the tool, the tier and the serialised length", async () => {
    const reg = new ToolRegistry();
    const { tool, runs } = probeTool("zz_probe_high", "high");
    reg.register(tool);
    const args = { path: "/tmp/probe.txt", count: 3 };
    await reg.execute("zz_probe_high", args);
    const lines = riskLines();
    expect({
      lineCount: lines.length,
      toolMatches: lines[0]?.tool === "zz_probe_high",
      tierMatches: lines[0]?.riskTier === "high",
      lengthMatches: lines[0]?.argsChars === JSON.stringify(args).length,
      runs: runs.count,
    }).toEqual({
      lineCount: 1,
      toolMatches: true,
      tierMatches: true,
      lengthMatches: true,
      runs: 1,
    });
  });

  it("a medium-tier call writes one line with the tool, the tier and the serialised length", async () => {
    const reg = new ToolRegistry();
    const { tool, runs } = probeTool("zz_probe_medium", "medium");
    reg.register(tool);
    const args = { query: "probe", limit: 5 };
    await reg.execute("zz_probe_medium", args);
    const lines = riskLines();
    expect({
      lineCount: lines.length,
      toolMatches: lines[0]?.tool === "zz_probe_medium",
      tierMatches: lines[0]?.riskTier === "medium",
      lengthMatches: lines[0]?.argsChars === JSON.stringify(args).length,
      runs: runs.count,
    }).toEqual({
      lineCount: 1,
      toolMatches: true,
      tierMatches: true,
      lengthMatches: true,
      runs: 1,
    });
  });

  it("a low-tier call writes no line and the tool runs", async () => {
    const reg = new ToolRegistry();
    const { tool, runs } = probeTool("zz_probe_low");
    reg.register(tool);
    await reg.execute("zz_probe_low", { query: "probe" });
    expect({ lineCount: riskLines().length, runs: runs.count }).toEqual({
      lineCount: 0,
      runs: 1,
    });
  });

  it("the line holds no part of the argument content, in a nested value or a key name", async () => {
    const reg = new ToolRegistry();
    const { tool } = probeTool("zz_probe_marker", "high");
    reg.register(tool);
    const valueMarker = "zz-value-" + "q".repeat(12);
    const keyMarker = "zz-key-" + "k".repeat(12);
    const args = { outer: { inner: [valueMarker] }, [keyMarker]: 1 };
    await reg.execute("zz_probe_marker", args);
    const lines = riskLines();
    const recorded = JSON.stringify(lines[0] ?? {});
    expect({
      lineCount: lines.length,
      holdsValueMarker: recorded.includes(valueMarker),
      holdsKeyMarker: recorded.includes(keyMarker),
      keys: Object.keys(lines[0] ?? {}).sort().join(","),
    }).toEqual({
      lineCount: 1,
      holdsValueMarker: false,
      holdsKeyMarker: false,
      keys: "argsChars,riskTier,tool",
    });
  });

  it("arguments that cannot be serialised fail the call before the tool runs, with no line", async () => {
    const reg = new ToolRegistry();
    const { tool, runs } = probeTool("zz_probe_circular", "high");
    reg.register(tool);
    const args: Record<string, unknown> = { name: "probe" };
    args.self = args;
    let rejected = false;
    try {
      await reg.execute("zz_probe_circular", args);
    } catch {
      rejected = true;
    }
    expect({
      rejected,
      lineCount: riskLines().length,
      runs: runs.count,
    }).toEqual({ rejected: true, lineCount: 0, runs: 0 });
  });

  it("arguments holding a BigInt fail the call at the log step: no line, the tool does not run", async () => {
    const reg = new ToolRegistry();
    const { tool, runs } = probeTool("zz_probe_bigint", "high");
    reg.register(tool);
    const args: Record<string, unknown> = { n: 1n };
    let rejected = false;
    try {
      await reg.execute("zz_probe_bigint", args);
    } catch {
      rejected = true;
    }
    expect({
      rejected,
      lineCount: riskLines().length,
      runs: runs.count,
    }).toEqual({ rejected: true, lineCount: 0, runs: 0 });
  });

  it("argsChars is the full serialised length for arguments longer than 200 characters", async () => {
    const reg = new ToolRegistry();
    const { tool } = probeTool("zz_probe_long", "high");
    reg.register(tool);
    const args = { text: "a".repeat(300) };
    await reg.execute("zz_probe_long", args);
    const lines = riskLines();
    const expected = JSON.stringify(args).length;
    expect({
      lineCount: lines.length,
      isNumber: typeof lines[0]?.argsChars === "number",
      lengthMatches: lines[0]?.argsChars === expected,
      over200: expected > 200,
    }).toEqual({
      lineCount: 1,
      isNumber: true,
      lengthMatches: true,
      over200: true,
    });
  });
});
