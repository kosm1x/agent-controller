import { describe, expect, it } from "vitest";
import { ToolRegistry } from "../registry.js";
import { BUILTIN_TOOLS, GWS_TOOLS } from "../sources/builtin.js";
import { GoogleToolSource } from "../sources/google.js";
import { wrapToolCached } from "../../inference/claude-sdk.js";
import type { Tool } from "../types.js";

/**
 * With tool search armed a `deferred: true` tool costs one extra model round
 * trip (~3 s): the model must call ToolSearch before it can call the tool.
 * The lead's 30-day trace read (2026-12-21): 174 lookups in 131 of 705 tasks,
 * the first tool call in 66 of 288 chat replies; of 143 deferred tools, 104
 * had no call at all. Five were really reached through a lookup:
 * evolution_get_data (37 of 37 calls right after a lookup, the nightly job),
 * google_workspace_cli (11), gdrive_create (8), gdrive_download (4 of 32) and
 * evolution_deactivate_skill (paired with the first). CLAUDE.md "Deferred
 * tools": a tool at the head of a scope group's call distribution must not be
 * deferred — so these five are loaded up front since 2026-12-21.
 */
const LOOKUP_HEAD_TOOLS = [
  "evolution_get_data",
  "evolution_deactivate_skill",
  "google_workspace_cli",
  "gdrive_create",
  "gdrive_download",
];

async function registryWithRealSources(): Promise<ToolRegistry> {
  const reg = new ToolRegistry();
  for (const tool of [...BUILTIN_TOOLS, ...GWS_TOOLS]) reg.register(tool);
  await new GoogleToolSource().registerTools(reg);
  return reg;
}

const alwaysLoadOf = (tool: Tool): unknown =>
  (wrapToolCached(tool) as unknown as { _meta?: Record<string, unknown> })
    ._meta?.["anthropic/alwaysLoad"];

describe("tools reached through a lookup in live use are loaded up front", () => {
  it("the list holds exactly the five tools", () => {
    expect(LOOKUP_HEAD_TOOLS).toEqual([
      "evolution_get_data",
      "evolution_deactivate_skill",
      "google_workspace_cli",
      "gdrive_create",
      "gdrive_download",
    ]);
  });

  it.each(LOOKUP_HEAD_TOOLS)(
    "%s is registered and not deferred",
    async (name) => {
      const reg = await registryWithRealSources();
      const tool = reg.get(name);
      expect(tool?.name).toBe(name);
      expect(tool?.deferred).toBeFalsy();
      const loaded = reg
        .getDefinitions(undefined, true)
        .map((d) => d.function.name);
      expect(loaded).toContain(name);
      expect(alwaysLoadOf(tool!)).toBe(true);
    },
  );
});
