/**
 * The intake clock's row: keys, figures and rounding, the send-time key, and
 * a trace writer that throws. The clock is controlled by stubbing
 * `performance.now` (the monotonic clock the marks read) and `Date.now` (the
 * wall clock `since_sent_ms` reads) with two numbers the test sets.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({
  trace: vi.fn((..._a: unknown[]): unknown => undefined),
}));

vi.mock("../observability/task-trace.js", () => ({
  emitTraceEvent: (...a: unknown[]) => h.trace(...a),
}));

import { startIntakeClock } from "./intake-clock.js";

const WALL = Date.UTC(2026, 11, 21, 12, 0, 0);
let mono = 0;
let wall = WALL;

type Row = {
  taskId: string;
  name: string;
  latencyMs: number;
  attrs: Record<string, unknown>;
};
const rows = (): Row[] => h.trace.mock.calls.map(([ev]) => ev as Row);

beforeEach(() => {
  h.trace.mockReset();
  mono = 1_000;
  wall = WALL;
  vi.spyOn(performance, "now").mockImplementation(() => mono);
  vi.spyOn(Date, "now").mockImplementation(() => wall);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("startIntakeClock", () => {
  it("stores marks and stage durations under their keys; latencyMs is the time at emit", () => {
    const clock = startIntakeClock();
    mono += 40;
    clock.mark("ack_ms");
    clock.stage("enrich_ms")(300);
    clock.stage("classify_ms")(700);
    mono += 700;
    clock.mark("staged_ms");
    mono += 60;
    clock.mark("presubmit_ms");
    mono += 25;

    clock.emit("task-zz-1");

    expect(rows()).toEqual([
      {
        taskId: "task-zz-1",
        name: "task.intake",
        latencyMs: 825,
        attrs: {
          ack_ms: 40,
          enrich_ms: 300,
          classify_ms: 700,
          staged_ms: 740,
          presubmit_ms: 800,
        },
      },
    ]);
  });

  it("leaves out a key that was never stored and rounds a fractional clock", () => {
    const clock = startIntakeClock();
    mono += 12.6;
    clock.mark("ack_ms");
    clock.stage("classify_ms")(99.4);
    mono += 10.3;

    clock.emit("task-zz-2");

    const [row] = rows();
    expect(row.latencyMs).toBe(23);
    expect(row.attrs).toEqual({ ack_ms: 13, classify_ms: 99 });
    for (const key of ["enrich_ms", "staged_ms", "presubmit_ms", "since_sent_ms"]) {
      expect(key in row.attrs).toBe(false);
    }
  });

  it("since_sent_ms: 5 s in the past is 5000; missing, invalid or future is absent", () => {
    startIntakeClock().emit("task-zz-3a", new Date(WALL - 5_000));
    startIntakeClock().emit("task-zz-3b");
    startIntakeClock().emit("task-zz-3c", new Date("not a date zz"));
    startIntakeClock().emit("task-zz-3d", new Date(WALL + 1));

    const [past, missing, invalid, future] = rows();
    expect(past.attrs).toEqual({ since_sent_ms: 5_000 });
    expect(missing.attrs).toEqual({});
    expect(invalid.attrs).toEqual({});
    expect(future.attrs).toEqual({});
  });

  it("since_sent_ms: a send time equal to now is 0, not left out", () => {
    startIntakeClock().emit("task-zz-5", new Date(WALL));

    const [row] = rows();
    expect(row.attrs).toEqual({ since_sent_ms: 0 });
  });

  it("a trace writer that throws does not throw out of emit", () => {
    h.trace.mockImplementation(() => {
      throw new Error("zz-trace-down");
    });
    const clock = startIntakeClock();
    clock.mark("ack_ms");

    expect(() => clock.emit("task-zz-4", new Date(WALL - 1))).not.toThrow();
    expect(h.trace).toHaveBeenCalledTimes(1);
  });
});
