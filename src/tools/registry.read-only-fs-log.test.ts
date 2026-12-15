/**
 * The read-only file system line of ToolRegistry.executeDirect: a tool result
 * or thrown error whose text holds `EROFS` (exact case) or the phrase
 * `read-only file system` (any letter case) writes one line with the tool
 * name only. Synthetic tools and values.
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

const MESSAGE = "tool result names a read-only file system";

function probeTool(
  name: string,
  outcome: { returns?: string; throws?: string },
) {
  const tool: Tool = {
    name,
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
      if (outcome.throws !== undefined) throw new Error(outcome.throws);
      return outcome.returns ?? "ok";
    },
  };
  return tool;
}

function fsLines(): unknown[][] {
  return logWarn.mock.calls.filter((c) => c[1] === MESSAGE);
}

async function runReturning(name: string, text: string): Promise<string> {
  const reg = new ToolRegistry();
  reg.register(probeTool(name, { returns: text }));
  return reg.execute(name, { path: "/tmp/zz-probe.txt" });
}

beforeEach(() => {
  logWarn.mockClear();
});

describe("read-only file system line", () => {
  it("a result holding EROFS writes one line with the tool name only", async () => {
    const text = "EROFS: read-only file system, open '/tmp/zz-probe.txt'";
    const result = await runReturning("zz_probe_erofs", text);
    expect({ result, lines: fsLines() }).toEqual({
      result: text,
      lines: [[{ tool: "zz_probe_erofs" }, MESSAGE]],
    });
  });

  it("a result holding Read-only file system writes one line with the tool name only", async () => {
    const text = "/tmp/zz-probe.txt: Read-only file system";
    const result = await runReturning("zz_probe_rofs", text);
    expect({ result, lines: fsLines() }).toEqual({
      result: text,
      lines: [[{ tool: "zz_probe_rofs" }, MESSAGE]],
    });
  });

  it("a thrown error holding EROFS writes one line and the error still reaches the caller", async () => {
    const reg = new ToolRegistry();
    const text = "EROFS: read-only file system, mkdir '/tmp/zz-probe'";
    reg.register(probeTool("zz_probe_thrown", { throws: text }));
    let caught: unknown;
    try {
      await reg.execute("zz_probe_thrown", {});
    } catch (err) {
      caught = err;
    }
    expect({
      message: caught instanceof Error ? caught.message : undefined,
      lines: fsLines(),
    }).toEqual({
      message: text,
      lines: [[{ tool: "zz_probe_thrown" }, MESSAGE]],
    });
  });

  it("a result without either text writes no line", async () => {
    await runReturning("zz_probe_plain", "wrote 12 bytes to /tmp/zz-probe.txt");
    expect(fsLines()).toEqual([]);
  });

  it("a result holding both texts writes one line, not two", async () => {
    await runReturning(
      "zz_probe_both",
      "EROFS: read-only file system, open '/a'\n/b: Read-only file system",
    );
    expect(fsLines()).toEqual([[{ tool: "zz_probe_both" }, MESSAGE]]);
  });

  it("a lower-case read-only file system without EROFS writes one line", async () => {
    await runReturning(
      "zz_probe_lower",
      "open /tmp/zz-probe.txt: read-only file system",
    );
    expect(fsLines()).toEqual([[{ tool: "zz_probe_lower" }, MESSAGE]]);
  });

  it("the bare word read-only and a lower-case erofs write no line", async () => {
    await runReturning(
      "zz_probe_near",
      "mounted read-only; erofs image at /tmp/zz-probe.img",
    );
    expect(fsLines()).toEqual([]);
  });
});
