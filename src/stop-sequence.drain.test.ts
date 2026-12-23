/**
 * The stop sequence's grace wait: what it waits for and for how long. The
 * stand-in store throws as it closes, so the sequence ends before the exit.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: 0,
  actions: 0,
  cronStops: 0,
  graceReads: 0,
  flushes: 0,
}));

vi.mock("./lib/shutdown-grace.js", () => ({
  readShutdownGraceMs: () => {
    state.graceReads += 1;
    return 2000;
  },
}));
vi.mock("./db/index.js", () => ({
  getDatabase: () => ({
    prepare: () => ({
      get: () => ({ cnt: state.rows }),
      run: () => ({ changes: 0 }),
    }),
  }),
  closeDatabase: () => {
    throw new Error("stand-in ends the sequence here");
  },
}));
vi.mock("./db/jarvis-index.js", () => ({ cancelPendingRegeneration: () => {} }));
vi.mock("./triggers/index.js", () => ({ stopTriggers: () => {} }));
vi.mock("./rituals/scheduler.js", () => ({ stopRitualScheduler: () => {} }));
vi.mock("./intel/scheduler.js", () => ({ stopIntelCollectors: () => {} }));
vi.mock("./rituals/dynamic.js", () => ({ stopDynamicScheduler: () => {} }));
vi.mock("./messaging/index.js", () => ({
  shutdownMessaging: async () => {
    state.flushes += 1;
  },
}));
vi.mock("./messaging/confirmations.js", () => ({
  confirmedActionsRunning: () => state.actions,
}));
vi.mock("./intelligence/proactive.js", () => ({ stopProactiveScheduler: () => {} }));
vi.mock("./lib/s3/scheduler.js", () => ({
  stopS3CronJobs: () => {
    state.cronStops += 1;
  },
}));

import { buildStopSequence, type StopSequenceDeps } from "./stop-sequence.js";

const realSetImmediate = setImmediate;

describe("the stop sequence's grace wait", () => {
  let exit: ReturnType<typeof refuseExit>;
  let fields: unknown[];

  const refuseExit = () =>
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("the process exit was reached");
    });

  beforeEach(() => {
    vi.useFakeTimers();
    exit = refuseExit();
    fields = [];
    Object.assign(state, { rows: 0, actions: 0, cronStops: 0, graceReads: 0, flushes: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Starts the sequence and returns once it is at the grace wait, no fake time spent. */
  async function begin(): Promise<{ stopping: Promise<void> }> {
    const stopping = buildStopSequence({
      log: {
        info: (first: unknown) => {
          if (typeof first === "object") fields.push(first);
        },
        warn: () => {},
      },
      httpServer: { close: () => {} },
      reactionManager: { stop: () => {} },
      sourceManager: { beginStopAll: () => {}, teardownAll: async () => {} },
    } as unknown as StopSequenceDeps)();
    // Marks the rejection as handled until the case awaits it.
    void Promise.allSettled([stopping]);
    // The sequence loads one module on the way, which takes real event-loop turns.
    for (let turn = 0; turn < 1000 && state.cronStops === 0; turn++) {
      await new Promise<void>((resolve) => realSetImmediate(resolve));
    }
    expect(state.cronStops).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    return { stopping };
  }

  it("nothing in flight: the sequence does not wait", async () => {
    const before = Date.now();
    const { stopping } = await begin();
    expect(state.flushes).toBe(1);
    expect(Date.now()).toBe(before);
    expect(state.graceReads).toBe(0);
    expect(fields).toEqual([]);
    await expect(stopping).rejects.toThrow("stand-in ends the sequence here");
    expect(exit).not.toHaveBeenCalled();
  });

  it("a confirmed action that is running is waited for", async () => {
    state.actions = 1;
    const { stopping } = await begin();
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.flushes).toBe(0);
    state.actions = 0;
    await vi.advanceTimersByTimeAsync(500);
    expect(state.flushes).toBe(1);
    expect(fields).toEqual([
      { inFlight: 0, confirmedActions: 1, graceMs: 2000 },
      { drained: 0, stillRunning: 0, confirmedActionsStillRunning: 0, graceMs: 2000 },
    ]);
    await expect(stopping).rejects.toThrow("stand-in ends the sequence here");
    expect(exit).not.toHaveBeenCalled();
  });

  it("an action that never ends holds the sequence only to the limit", async () => {
    state.actions = 1;
    const { stopping } = await begin();
    await vi.advanceTimersByTimeAsync(1900);
    expect(state.flushes).toBe(0);
    await vi.advanceTimersByTimeAsync(600);
    expect(state.flushes).toBe(1);
    expect(fields.at(-1)).toEqual({
      drained: 0,
      stillRunning: 0,
      confirmedActionsStillRunning: 1,
      graceMs: 2000,
    });
    await expect(stopping).rejects.toThrow("stand-in ends the sequence here");
    expect(exit).not.toHaveBeenCalled();
  });

  it("tasks and an action: the wait ends when both are over", async () => {
    state.rows = 1;
    state.actions = 1;
    const { stopping } = await begin();
    state.rows = 0;
    await vi.advanceTimersByTimeAsync(500);
    expect(state.flushes).toBe(0);
    state.actions = 0;
    await vi.advanceTimersByTimeAsync(500);
    expect(state.flushes).toBe(1);
    await expect(stopping).rejects.toThrow("stand-in ends the sequence here");
    expect(exit).not.toHaveBeenCalled();
  });

  it("running tasks alone are waited for", async () => {
    state.rows = 2;
    const { stopping } = await begin();
    await vi.advanceTimersByTimeAsync(500);
    expect(state.flushes).toBe(0);
    state.rows = 0;
    await vi.advanceTimersByTimeAsync(500);
    expect(state.flushes).toBe(1);
    expect(fields).toEqual([
      { inFlight: 2, confirmedActions: 0, graceMs: 2000 },
      { drained: 2, stillRunning: 0, confirmedActionsStillRunning: 0, graceMs: 2000 },
    ]);
    await expect(stopping).rejects.toThrow("stand-in ends the sequence here");
    expect(exit).not.toHaveBeenCalled();
  });
});
