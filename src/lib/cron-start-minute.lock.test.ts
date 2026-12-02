/**
 * Lock: the service's own scheduled jobs start off minute 0 and minute 30 of the hour. A routine-list
 * entry at either minute turns this file red; so does a quoted five-field expression at either minute
 * in a file that calls the cron helper (or the one extra file listed below), unless it is listed below.
 */

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { rituals } from "../rituals/config.js";

const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(SELF_DIR, "..", "..");
const SRC = join(REPO, "src");

/** Holds a default expression that another file passes to the cron helper. */
const EXTRA_FILES = ["src/lib/x-poster/config.ts"];

const EXCEPTIONS = [
  {
    file: "src/rituals/dynamic.ts",
    expr: "* * * * *",
    reason: "the stored-schedule poller runs every minute",
  },
  {
    file: "src/rituals/scheduler.ts",
    expr: "*/5 * * * *",
    reason: "the cost pull runs every five minutes",
  },
  {
    file: "src/rituals/scheduler.ts",
    expr: "*/2 * * * *",
    reason: "the alert poller runs every two minutes",
  },
];

const QUOTED_EXPRESSION = /(["'`])([0-9*,/-]+(?: [0-9*,/-]+){4})\1/g;

/** The minutes (0-59) at which a cron minute field fires. */
function minutesOf(field: string): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = 0;
      hi = 59;
    } else if (range.includes("-")) {
      [lo, hi] = range.split("-").map(Number);
    } else {
      lo = Number(range);
      hi = stepText === undefined ? lo : 59;
    }
    if (![lo, hi, step].every(Number.isInteger) || step < 1) {
      throw new Error(`unreadable minute field: ${field}`);
    }
    for (let m = lo; m <= hi; m += step) out.add(m);
  }
  return out;
}

function firesAtZeroOrThirty(expr: string): boolean {
  const minutes = minutesOf(expr.trim().split(/\s+/)[0]);
  return minutes.has(0) || minutes.has(30);
}

const repoPath = (abs: string): string => relative(REPO, abs).split(sep).join("/");
const read = (file: string): string => readFileSync(join(REPO, file), "utf8");

/** Every non-test `.ts` file under src that calls the cron helper. */
function helperCallerFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (
        entry.isFile() &&
        entry.name.endsWith(".ts") &&
        !entry.name.endsWith(".test.ts") &&
        !entry.name.endsWith(".d.ts") &&
        readFileSync(abs, "utf8").includes("scheduleCron(")
      ) {
        out.push(repoPath(abs));
      }
    }
  };
  walk(SRC);
  return out.sort();
}

function quotedExpressions(file: string): string[] {
  return [...read(file).matchAll(QUOTED_EXPRESSION)].map((m) => m[2]);
}

function ritualCron(id: string): string {
  const ritual = rituals.find((r) => r.id === id);
  if (!ritual) throw new Error(`no ritual ${id}`);
  return ritual.cron;
}

function schedulerCron(id: string): string {
  const m = new RegExp(`scheduleCron\\(\\s*"${id}",\\s*"([^"]+)"`).exec(
    read("src/rituals/scheduler.ts"),
  );
  if (!m) throw new Error(`no scheduleCron("${id}", …) in the ritual scheduler`);
  return m[1];
}

/** Minutes after midnight of an expression whose minute and hour fields are plain numbers. */
function clockOf(expr: string): number {
  const [minute, hour] = expr.split(" ");
  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour)) {
    throw new Error(`not a fixed time of day: ${expr}`);
  }
  return Number(hour) * 60 + Number(minute);
}

function expectInOrder(jobs: Array<[string, string]>): void {
  for (let i = 1; i < jobs.length; i++) {
    expect(clockOf(jobs[i][1]), `${jobs[i][0]} after ${jobs[i - 1][0]}`).toBeGreaterThan(
      clockOf(jobs[i - 1][1]),
    );
  }
}

describe("cron start-minute lock", () => {
  it("the minute-field reader reads a number, a list, a range, a step and a star", () => {
    expect([...minutesOf("7")]).toEqual([7]);
    expect([...minutesOf("9,39")]).toEqual([9, 39]);
    expect([...minutesOf("28-31")]).toEqual([28, 29, 30, 31]);
    expect([...minutesOf("*/20")]).toEqual([0, 20, 40]);
    expect([...minutesOf("5/25")]).toEqual([5, 30, 55]);
    expect(minutesOf("*").size).toBe(60);
    expect(firesAtZeroOrThirty("9,30 * * * *")).toBe(true);
    expect(firesAtZeroOrThirty("*/15 * * * *")).toBe(true);
    expect(firesAtZeroOrThirty("25-35 * * * *")).toBe(true);
    expect(firesAtZeroOrThirty("1-29 * * * *")).toBe(false);
    expect(firesAtZeroOrThirty("*/7 * * * *")).toBe(true);
    expect(firesAtZeroOrThirty("11 * * * *")).toBe(false);
  });

  it("every built-in ritual's expression fires at neither minute 0 nor minute 30", () => {
    expect(rituals.length).toBeGreaterThan(0);
    const offenders = rituals
      .filter((r) => firesAtZeroOrThirty(r.cron))
      .map((r) => `${r.id}: "${r.cron}"`);
    expect(offenders).toEqual([]);
  });

  it("every quoted five-field expression in a file that calls the cron helper fires at neither minute 0 nor minute 30, the listed exceptions aside", () => {
    const files = [...helperCallerFiles(), ...EXTRA_FILES];
    expect(files).toContain("src/rituals/scheduler.ts");
    // A cron-helper file or expression added or removed changes these counts: read it, then update them.
    expect(files.length).toBe(18);
    const offenders: string[] = [];
    let seen = 0;
    for (const file of files) {
      for (const expr of quotedExpressions(file)) {
        seen++;
        const excepted = EXCEPTIONS.some((e) => e.file === file && e.expr === expr);
        if (firesAtZeroOrThirty(expr) && !excepted) offenders.push(`${file}: "${expr}"`);
      }
    }
    expect(seen).toBe(32);
    expect(offenders).toEqual([]);
  });

  it.each(EXCEPTIONS)("exception $expr in $file ($reason) still matches an expression there", ({ file, expr }) => {
    expect(quotedExpressions(file)).toContain(expr);
  });

  it("the evening chain keeps its order: skill-evolution, day-narrative, nightly-close, evolution-log", () => {
    expectInOrder(
      ["skill-evolution", "day-narrative", "nightly-close", "evolution-log"].map(
        (id): [string, string] => [id, ritualCron(id)],
      ),
    );
  });

  it("the night chain keeps its order: overnight-tuning, autonomous-improvement, memory-consolidation, jme-consolidate", () => {
    expectInOrder([
      ["overnight-tuning", ritualCron("overnight-tuning")],
      ["autonomous-improvement", schedulerCron("autonomous-improvement")],
      ["memory-consolidation", schedulerCron("memory-consolidation")],
      ["jme-consolidate", schedulerCron("jme-consolidate")],
    ]);
  });

  it("skill-evolution's one retry still starts before day-narrative, and day-narrative's one retry before evolution-log", () => {
    const delay = /const RITUAL_RETRY_DELAY_MS = (\d+) \* 60_000;/.exec(read("src/rituals/scheduler.ts"));
    if (!delay) throw new Error("RITUAL_RETRY_DELAY_MS is no longer written as <minutes> * 60_000");
    const retryMinutes = Number(delay[1]);
    expect(clockOf(ritualCron("skill-evolution")) + retryMinutes).toBeLessThan(
      clockOf(ritualCron("day-narrative")),
    );
    expect(clockOf(ritualCron("day-narrative")) + retryMinutes).toBeLessThan(
      clockOf(ritualCron("evolution-log")),
    );
  });

  it("the drift monitor's four cadences start within one alert-bundling window", () => {
    const schedulerText = read("src/lib/s3/scheduler.ts");
    const minutes = ["hourly", "every_4h", "nightly", "weekly"].map((cadence) => {
      const m = new RegExp(`\\b${cadence}: "([^"]+)"`).exec(schedulerText);
      if (!m) throw new Error(`no ${cadence} expression in the drift scheduler`);
      const set = minutesOf(m[1].split(" ")[0]);
      expect(set.size, cadence).toBe(1);
      return [...set][0];
    });
    const window = /export const BURST_WINDOW_MS = (\d+) \* 60_000;/.exec(read("src/lib/s3/burst.ts"));
    if (!window) throw new Error("BURST_WINDOW_MS is no longer written as <minutes> * 60_000");
    expect(Math.max(...minutes) - Math.min(...minutes)).toBeLessThan(Number(window[1]));
  });
});
