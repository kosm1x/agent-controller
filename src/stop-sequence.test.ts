/**
 * The stop sequence's first act. The stand-in HTTP server throws from
 * close(), the first unguarded step and one that runs before anything is
 * awaited, so the sequence ends there: no store, no messaging, no exit.
 */

import { describe, it, expect } from "vitest";
import { buildStopSequence, type StopSequenceDeps } from "./stop-sequence.js";
import { ToolSourceManager, type ToolSource } from "./tools/source.js";

describe("buildStopSequence", () => {
  it("tells the tool sources that the stop began before any other step, so before the first await", async () => {
    const steps: string[] = [];
    const stop = buildStopSequence({
      log: { info: () => {}, warn: () => {} },
      httpServer: {
        close: () => {
          steps.push("httpServer.close");
          throw new Error("stand-in ends the sequence here");
        },
      },
      reactionManager: { stop: () => steps.push("reactionManager.stop") },
      sourceManager: {
        beginStopAll: () => steps.push("beginStopAll"),
        teardownAll: async () => {
          steps.push("teardownAll");
        },
      },
    } as unknown as StopSequenceDeps);

    await expect(stop()).rejects.toThrow("stand-in ends the sequence here");
    expect(steps).toEqual(["beginStopAll", "httpServer.close"]);
  });

  it("a tool source that throws from beginStop is logged and the sequence still reaches the server close", async () => {
    const steps: string[] = [];
    const warned: unknown[] = [];
    const sourceManager = new ToolSourceManager();
    sourceManager.addSource({
      manifest: { name: "bad", version: "1.0.0", description: "throws" },
      beginStop: () => {
        steps.push("beginStop");
        throw new Error("source failed");
      },
    } as unknown as ToolSource);
    const stop = buildStopSequence({
      log: { info: () => {}, warn: (fields: unknown) => warned.push(fields) },
      httpServer: {
        close: () => {
          steps.push("httpServer.close");
          throw new Error("stand-in ends the sequence here");
        },
      },
      reactionManager: { stop: () => steps.push("reactionManager.stop") },
      sourceManager,
    } as unknown as StopSequenceDeps);

    await expect(stop()).rejects.toThrow("stand-in ends the sequence here");
    expect(steps).toEqual(["beginStop", "httpServer.close"]);
    expect(warned).toEqual([expect.objectContaining({ step: "toolSources" })]);
  });
});
