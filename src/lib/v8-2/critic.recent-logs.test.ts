/**
 * recall_check also returns the newest matching day-logs, by date.
 * Real in-memory store; every text here is invented.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { runRecallCheck } from "./critic.js";
import { recentDayLogMatch } from "./recent-day-logs.js";

const ADDED =
  "\nnewest matching day-logs not listed above (newest first, by date, not by score): ";

beforeEach(() => {
  initDatabase(":memory:");
});
afterEach(() => {
  closeDatabase();
});

let nextId = 0;
function note(path: string, content: string): void {
  getDatabase()
    .prepare(
      `INSERT INTO jarvis_files (id, path, title, content) VALUES (?,?,?,?)`,
    )
    .run(`n${nextId++}`, path, "Untitled", content);
}

/** Notes that repeat `text` often, so they take the best-scored rows. */
function strongNotes(count: number, text: string): void {
  for (let i = 0; i < count; i++) {
    note(`kb/strong-${i}.md`, `${text} `.repeat(8));
  }
}

const dayLog = (date: string): string => `logs/day-logs/${date}.md`;

/** A long note with `text` once: more padding means a worse score. */
function weakNote(path: string, text: string, padding = 60): void {
  note(path, `${text} ${"filler ".repeat(padding)}`);
}

/** The paths of the best-scored part and of the added part. */
function parts(out: string): { top: string[]; added: string[] } {
  const [first, second] = out.split(ADDED);
  const paths = (json: string): string[] =>
    (JSON.parse(json) as { path: string }[]).map((r) => r.path);
  return {
    top: paths(first.slice(first.indexOf("): ") + 3)),
    added: second === undefined ? [] : paths(second),
  };
}

describe("runRecallCheck: newest matching day-logs", () => {
  it("case 1: lists day-logs that the five best rows leave out, newest first", () => {
    strongNotes(7, "zorbaline");
    weakNote(dayLog("2031-02-10"), "zorbaline", 80);
    weakNote(dayLog("2031-03-05"), "zorbaline", 120);
    weakNote(dayLog("2030-12-31"), "zorbaline", 40);
    const { top, added } = parts(runRecallCheck(getDatabase(), "zorbaline"));
    expect(top).toHaveLength(5);
    expect(top.filter((p) => p.startsWith("logs/day-logs/"))).toEqual([]);
    expect(added).toEqual([
      dayLog("2031-03-05"),
      dayLog("2031-02-10"),
      dayLog("2030-12-31"),
    ]);
  });

  it("case 2: lists only the three newest", () => {
    strongNotes(5, "zorbaline");
    weakNote(dayLog("2031-01-03"), "zorbaline", 90);
    weakNote(dayLog("2031-01-01"), "zorbaline", 50);
    weakNote(dayLog("2031-01-05"), "zorbaline", 130);
    weakNote(dayLog("2031-01-02"), "zorbaline", 70);
    weakNote(dayLog("2031-01-04"), "zorbaline", 110);
    const { added } = parts(runRecallCheck(getDatabase(), "zorbaline"));
    expect(added).toEqual([
      dayLog("2031-01-05"),
      dayLog("2031-01-04"),
      dayLog("2031-01-03"),
    ]);
  });

  it("case 3: a day-log among the five best rows is not listed again", () => {
    strongNotes(4, "zorbaline");
    note(dayLog("2031-01-09"), "zorbaline ".repeat(8));
    weakNote(dayLog("2031-01-08"), "zorbaline");
    weakNote(dayLog("2031-01-07"), "zorbaline");
    weakNote(dayLog("2031-01-06"), "zorbaline");
    const { top, added } = parts(runRecallCheck(getDatabase(), "zorbaline"));
    expect(top).toContain(dayLog("2031-01-09"));
    expect(added).toEqual([
      dayLog("2031-01-08"),
      dayLog("2031-01-07"),
      dayLog("2031-01-06"),
    ]);
  });

  it("case 4: with no matching day-log the result is the best rows alone", () => {
    strongNotes(2, "zorbaline");
    weakNote(dayLog("2031-01-01"), "something else");
    const db = getDatabase();
    const rows = db
      .prepare(
        `SELECT path, title,
                snippet(jarvis_files_fts, 1, '[', ']', '…', 12) AS snippet,
                bm25(jarvis_files_fts) AS score
           FROM jarvis_files_fts WHERE jarvis_files_fts MATCH ?
           ORDER BY score LIMIT 5`,
      )
      .all('"zorbaline"');
    expect(rows).toHaveLength(2);
    expect(runRecallCheck(db, "zorbaline")).toBe(
      `top 2 (lexical bm25, lower=closer): ${JSON.stringify(rows)}`,
    );
  });

  it("case 5: a query of short words matches day-logs by the exact phrase", () => {
    strongNotes(5, "blue kiln");
    weakNote(dayLog("2031-01-01"), "the blue kiln");
    weakNote(dayLog("2031-01-02"), "the blue door");
    weakNote(dayLog("2031-01-03"), "the kiln");
    const { top, added } = parts(runRecallCheck(getDatabase(), "Blue kiln"));
    expect(top.filter((p) => p.startsWith("logs/day-logs/"))).toEqual([]);
    expect(added).toEqual([dayLog("2031-01-01")]);
  });

  it("case 6: beside a long word, the short words do not match day-logs", () => {
    strongNotes(5, "plan for zorbaline");
    weakNote(dayLog("2031-01-01"), "about zorbaline");
    weakNote(dayLog("2031-01-02"), "the plan for lunch");
    const { top, added } = parts(
      runRecallCheck(getDatabase(), "plan for zorbaline"),
    );
    expect(top.filter((p) => p.startsWith("logs/day-logs/"))).toEqual([]);
    expect(added).toEqual([dayLog("2031-01-01")]);
  });

  it("case 7: a note in the day-log folder without a date name is never listed", () => {
    strongNotes(5, "zorbaline");
    weakNote("logs/day-logs/summary.md", "zorbaline");
    weakNote("logs/day-logs/2031-01-02-extra.md", "zorbaline");
    weakNote("logs/day-logs/old/2031-01-03.md", "zorbaline");
    weakNote(dayLog("2031-01-01"), "zorbaline");
    const { top, added } = parts(runRecallCheck(getDatabase(), "zorbaline"));
    expect(top.filter((p) => p.startsWith("logs/day-logs/"))).toEqual([]);
    expect(added).toEqual([dayLog("2031-01-01")]);
  });

  it("case 8: a listed day-log's snippet carries no stored value", async () => {
    const { invalidateSecretRefs } = await import("../secret-refs.js");
    const SEC = "pw-" + "q".repeat(14); // synthetic, runtime-assembled
    const db = getDatabase();
    db.prepare(
      "INSERT INTO user_facts (category, key, value) VALUES (?, ?, ?)",
    ).run("projects", "demo_ftp_password", SEC);
    strongNotes(5, "zorbaline");
    weakNote(dayLog("2031-01-01"), `zorbaline login uses ${SEC} today`);
    invalidateSecretRefs();
    try {
      const out = runRecallCheck(db, "zorbaline");
      const added = out.split(ADDED)[1];
      expect(added).toContain(dayLog("2031-01-01"));
      expect(added).toContain("[oculto");
      expect(out).not.toContain(SEC);
    } finally {
      invalidateSecretRefs();
    }
  });

  it("case 10: three day-logs among the best rows still leave three older ones", () => {
    const shown = ["2031-01-09", "2031-01-08", "2031-01-07"].map(dayLog);
    strongNotes(2, "zorbaline");
    for (const path of shown) note(path, "zorbaline ".repeat(8));
    weakNote(dayLog("2031-01-02"), "zorbaline");
    weakNote(dayLog("2031-01-03"), "zorbaline");
    weakNote(dayLog("2031-01-01"), "zorbaline");
    const { top, added } = parts(runRecallCheck(getDatabase(), "zorbaline"));
    expect(top).toHaveLength(5);
    expect(top).toEqual(expect.arrayContaining(shown));
    expect(added).toEqual([
      dayLog("2031-01-03"),
      dayLog("2031-01-02"),
      dayLog("2031-01-01"),
    ]);
    expect(added.filter((p) => shown.includes(p))).toEqual([]);
  });

  it("case 11: a dated name with more characters after .md is never listed", () => {
    strongNotes(5, "zorbaline");
    weakNote("logs/day-logs/2031-01-02.md.bak", "zorbaline");
    weakNote("logs/day-logs/2031-01-03.mdx", "zorbaline");
    weakNote(dayLog("2031-01-01"), "zorbaline");
    const { added } = parts(runRecallCheck(getDatabase(), "zorbaline"));
    expect(added).toEqual([dayLog("2031-01-01")]);
  });
});

describe("recentDayLogMatch", () => {
  it("case 9: keeps accented words whole and lower-cased", () => {
    expect(recentDayLogMatch("Ñandúes Órbita")).toBe('"ñandúes" OR "órbita"');
  });

  it("case 9: counts digits as part of a word", () => {
    expect(recentDayLogMatch("zorba2031 x9")).toBe('"zorba2031"');
    expect(recentDayLogMatch("203155")).toBe('"203155"');
  });

  it("case 9: returns the empty string when there is no word", () => {
    expect(recentDayLogMatch("")).toBe("");
    expect(recentDayLogMatch(' -- "*" ')).toBe("");
  });

  it("case 9: six letters are kept, five are not", () => {
    expect(recentDayLogMatch("abcdef abcde")).toBe('"abcdef"');
    expect(recentDayLogMatch("abcde, vwxyz")).toBe('"abcde vwxyz"');
  });
});
