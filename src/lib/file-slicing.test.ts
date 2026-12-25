/**
 * Unit tests for the file-slicing helpers used by file_read /
 * jarvis_file_read (Session 114, Tier B large-file fix).
 */

import { describe, it, expect } from "vitest";
import {
  parseLineRanges,
  extractLineRanges,
  buildOutline,
  buildTail,
  countLines,
} from "./file-slicing.js";

describe("parseLineRanges", () => {
  it("parses single 'N-M' range", () => {
    expect(parseLineRanges("1-200")).toEqual([{ start: 1, end: 200 }]);
  });

  it("parses single line 'N' as a single-element range", () => {
    expect(parseLineRanges("42")).toEqual([{ start: 42, end: 42 }]);
  });

  it("parses comma-separated multi-range with whitespace tolerance", () => {
    expect(parseLineRanges("1-50, 200-250")).toEqual([
      { start: 1, end: 50 },
      { start: 200, end: 250 },
    ]);
  });

  it("rejects empty string", () => {
    expect(() => parseLineRanges("")).toThrow(/non-empty/);
  });

  it("rejects non-numeric input", () => {
    expect(() => parseLineRanges("garbage")).toThrow(/'N-M' or 'N'/);
  });

  it("rejects zero / negative line numbers", () => {
    expect(() => parseLineRanges("0-10")).toThrow(/>= 1/);
  });

  it("rejects end < start", () => {
    expect(() => parseLineRanges("100-50")).toThrow(/end < start/);
  });
});

describe("extractLineRanges", () => {
  const sample = "L1\nL2\nL3\nL4\nL5";

  it("returns the requested slice", () => {
    const r = extractLineRanges(sample, [{ start: 2, end: 4 }]);
    expect(r.slice).toBe("L2\nL3\nL4");
    expect(r.totalLines).toBe(5);
    expect(r.sliceLines).toBe(3);
    expect(r.clamped).toBe(false);
  });

  it("dedupes overlapping ranges", () => {
    const r = extractLineRanges(sample, [
      { start: 1, end: 3 },
      { start: 2, end: 4 },
    ]);
    expect(r.slice).toBe("L1\nL2\nL3\nL4");
    expect(r.sliceLines).toBe(4);
  });

  it("clamps out-of-range end to total line count", () => {
    const r = extractLineRanges(sample, [{ start: 1, end: 999 }]);
    expect(r.slice).toBe("L1\nL2\nL3\nL4\nL5");
    expect(r.clamped).toBe(true);
  });

  it("returns empty string when start > totalLines", () => {
    const r = extractLineRanges(sample, [{ start: 100, end: 200 }]);
    expect(r.slice).toBe("");
    expect(r.sliceLines).toBe(0);
  });

  it("caps at MAX_LINES_PER_REQUEST and signals via lineCapped (qa W7)", () => {
    const big = Array.from({ length: 3000 }, (_, i) => `L${i + 1}`).join("\n");
    const r = extractLineRanges(big, [{ start: 1, end: 3000 }]);
    expect(r.sliceLines).toBe(2000);
    expect(r.lineCapped).toBe(true);
    expect(r.clamped).toBe(false); // 3000 didn't exceed totalLines (also 3000)
  });

  it("distinguishes lineCapped from clamped (qa W7)", () => {
    const r = extractLineRanges(sample, [{ start: 1, end: 99999 }]);
    expect(r.clamped).toBe(true);
    expect(r.lineCapped).toBe(false);
  });

  it("normalizes CRLF in extracted slices (qa W4)", () => {
    const crlf = "L1\r\nL2\r\nL3\r\n";
    const r = extractLineRanges(crlf, [{ start: 1, end: 2 }]);
    // \r should not survive in the slice
    expect(r.slice).toBe("L1\nL2");
    expect(r.slice).not.toMatch(/\r/);
  });
});

describe("buildOutline", () => {
  it("collects markdown headings with 1-indexed line numbers", () => {
    const md = [
      "# Title",
      "",
      "intro",
      "",
      "## Section A",
      "body a",
      "",
      "### Subsection",
      "",
      "## Section B",
    ].join("\n");
    expect(buildOutline(md)).toEqual([
      "L1: # Title",
      "L5: ## Section A",
      "L8: ### Subsection",
      "L10: ## Section B",
    ]);
  });

  it("ignores non-heading hash patterns", () => {
    const md = "# Real heading\n#nope (no space)\n##also-no-space";
    expect(buildOutline(md)).toEqual(["L1: # Real heading"]);
  });

  it("more than 30 headings: the first 20, one line for those left out, the last 10", () => {
    const md = Array.from({ length: 50 }, (_, i) => `# H${i + 1}`).join("\n");
    const shown = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => `L${from + i}: # H${from + i}`);
    expect(buildOutline(md)).toEqual([
      ...shown(1, 20),
      "… +20 more headings between L20 and L41 (read them with lines='21-40')",
      ...shown(41, 50),
    ]);
  });

  it("exactly 30 headings are all listed; at 31 one is left out", () => {
    const md = (n: number) =>
      Array.from({ length: n }, (_, i) => `# H${i + 1}`).join("\n");
    expect(buildOutline(md(30))).toEqual(
      Array.from({ length: 30 }, (_, i) => `L${i + 1}: # H${i + 1}`),
    );
    const out = buildOutline(md(31));
    expect(out).toHaveLength(31);
    expect(out[20]).toBe(
      "… +1 more headings between L20 and L22 (read them with lines='21-21')",
    );
    expect(out[21]).toBe("L22: # H22");
  });

  it("more than 30 headings: heading-shaped lines in a fence are neither listed nor counted, at both ends", () => {
    const fence = ["```", "# fenced", "```"];
    const heads = Array.from({ length: 40 }, (_, i) => `## S${i + 1}`);
    const out = buildOutline([...fence, ...heads, ...fence].join("\n"));
    expect(out).toHaveLength(31);
    expect(out[0]).toBe("L4: ## S1");
    expect(out[20]).toBe(
      "… +10 more headings between L23 and L34 (read them with lines='24-33')",
    );
    expect(out[30]).toBe("L43: ## S40");
    expect(out.join("\n")).not.toContain("fenced");
  });

  it("many headings and many entries: both limits hold and the lines stay in file order", () => {
    // 80 sections of a heading and two entries: heading i at line 3i + 1.
    const md = Array.from({ length: 80 }, (_, i) => [
      `## S${i + 1}`,
      `- [10:00:00] **USER**: a${i + 1}`,
      `- [10:01:00] **USER**: b${i + 1}`,
    ])
      .flat()
      .join("\n");
    const out = buildOutline(md);
    const numbered = out.filter((l) => /^L\d+: /.test(l));
    const heads = numbered.filter((l) => l.includes(": ## "));
    expect(heads).toHaveLength(30);
    expect(heads[19]).toBe("L58: ## S20");
    expect(heads[20]).toBe("L211: ## S71");
    expect(numbered).toHaveLength(30 + 150);
    const nums = numbered.map((l) => Number(/^L(\d+)/.exec(l)![1]));
    expect(nums).toEqual([...nums].sort((a, b) => a - b));
    const leftOut = out.indexOf(
      "… +50 more headings between L58 and L211 (read them with lines='59-210')",
    );
    expect(out[leftOut - 1]).toBe("L60: [10:01:00] USER: b20");
    expect(out[leftOut + 1]).toBe("L62: [10:00:00] USER: a21");
    expect(out.at(-1)).toBe(
      "… +10 more timestamped entries after L225 (read them with lines='226-240')",
    );
    expect(out).toHaveLength(30 + 150 + 2);
  });

  it("returns empty array when no headings", () => {
    expect(buildOutline("just plain text\nno headings")).toEqual([]);
  });

  it("ignores heading-shaped lines inside fenced code blocks (qa W1)", () => {
    const md = [
      "# Real heading",
      "",
      "```bash",
      "# this is a shell comment, not a heading",
      "## also not a heading",
      "```",
      "",
      "## Real subheading",
      "",
      "~~~",
      "### inside tilde fence — not a heading",
      "~~~",
    ].join("\n");
    const out = buildOutline(md);
    expect(out).toEqual(["L1: # Real heading", "L8: ## Real subheading"]);
  });

  it("strips trailing CR from heading text (qa W4)", () => {
    const crlf = "# Title\r\n## Section A\r\n";
    const out = buildOutline(crlf);
    expect(out).toEqual(["L1: # Title", "L2: ## Section A"]);
    expect(out.every((h) => !h.includes("\r"))).toBe(true);
  });

  it("2026-09-06: surfaces timestamped log entries (day-log shape) with line, speaker and snippet", () => {
    const rows: string[] = ["# Day Log: 2026-09-05", ""];
    for (let i = 0; i < 40; i++) {
      const hh = String(9 + Math.floor(i / 4)).padStart(2, "0");
      const mm = String((i % 4) * 15).padStart(2, "0");
      const who = i % 2 ? "JARVIS" : "USER";
      rows.push(
        `- [${hh}:${mm}:00] **${who}**: entry ${i} ${"palabra ".repeat(12)}`,
      );
    }
    rows.push("- [19:00] nota sin hablante");
    const out = buildOutline(rows.join("\n"));
    expect(out[0]).toBe("L1: # Day Log: 2026-09-05");
    expect(out).toHaveLength(1 + 40 + 1);
    // i=11 → line 14, 11:45 — the entry the live model could not find.
    expect(out[12]).toBe(
      "L14: [11:45:00] JARVIS: entry 11 palabra palabra palabra palabra palabra palabra pal",
    );
    expect(out[41]).toBe("L43: [19:00] nota sin hablante");
  });

  it("caps timestamped entries at 150 and points past the cap", () => {
    const rows = Array.from(
      { length: 160 },
      (_, i) => `- [10:${String(i % 60).padStart(2, "0")}:00] **USER**: e${i}`,
    );
    const out = buildOutline(rows.join("\n"));
    expect(out).toHaveLength(151);
    expect(out[150]).toBe(
      "… +10 more timestamped entries after L150 (read them with lines='151-160')",
    );
  });

  it("qa-audit W2: credential-shaped entry text is masked in the outline", () => {
    const md = [
      "- [11:45:00] **USER**: AEC1XBabcdefghijklmnopqrstuvwxyz0123456789%2Babc",
      "- [09:59:10] **USER**: Usuario: fede Pswd: hunter22",
      "- [11:48:20] **JARVIS**: Perfecto — tengo ambas cookies. Las guardo.",
    ].join("\n");
    const out = buildOutline(md);
    expect(out[0]).toBe(
      "L1: [11:45:00] USER: [contenido omitido — posible credencial]",
    );
    expect(out[1]).toBe(
      "L2: [09:59:10] USER: [contenido omitido — posible credencial]",
    );
    expect(out[2]).toBe(
      "L3: [11:48:20] JARVIS: Perfecto — tengo ambas cookies. Las guardo.",
    );
    expect(out.join("\n")).not.toContain("hunter22");
    expect(out.join("\n")).not.toContain("AEC1XB");
  });

  it("qa-audit R2 W3: cookie pairs, brace GUIDs and backticked tokens are masked; a dotted URL is not", () => {
    const md = [
      "- [11:24:08] **JARVIS**: El SWID correcto es: **`{579da47e-9208-4fca-8c96-e08572bdcb57}`**",
      "- [11:50:00] **JARVIS**: Cookie: espn_s2=AEC1XBabcdefghijklmnopqrstuvwxyz0123456789; SWID={579da47e-9208-4fca-8c96-e08572bdcb57}",
      "- [11:51:00] **JARVIS**: token `AEC1XBabcdefghijklmnopqrstuvwxyz0123456789`.",
      "- [12:00:00] **JARVIS**: Doc listo: https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit",
    ].join("\n");
    const out = buildOutline(md);
    expect(out[0]).toContain("[contenido omitido — posible credencial]");
    expect(out[1]).toContain("[contenido omitido — posible credencial]");
    expect(out[2]).toContain("[contenido omitido — posible credencial]");
    expect(out[3]).toMatch(
      /^L4: \[12:00:00\] JARVIS: Doc listo: https:\/\/docs\.google\.com\/document\/d\/1AbC/,
    );
    expect(out[3]).not.toContain("omitido");
    expect(out.join("\n")).not.toContain("579da47e");
  });

  it("ignores plain bullets, non-time brackets and entries inside fences", () => {
    const md = [
      "- plain bullet",
      "- [proyecto] Plan 2027",
      "- [2026-09-05] dated, not timed",
      "```",
      "- [10:00:00] **USER**: inside a fence",
      "```",
    ].join("\n");
    expect(buildOutline(md)).toEqual([]);
  });
});

describe("buildTail", () => {
  it("starts at a line start, with that line's number, within 600 chars", () => {
    // 100 lines of 100 chars: six of them with their newlines would be 605.
    const lines = Array.from({ length: 100 }, (_, i) =>
      `r${i + 1} `.padEnd(100, "."),
    );
    const t = buildTail(lines.join("\n"));
    expect(t.from_line).toBe(96);
    expect(t.text).toBe(lines.slice(95).join("\n"));
  });

  it("keeps a line that starts exactly 600 chars before the end", () => {
    const last = `${"b".repeat(300)}\n${"c".repeat(299)}`;
    expect(last).toHaveLength(600);
    const t = buildTail(`${"a".repeat(50)}\n${last}`);
    expect(t).toEqual({ from_line: 2, text: last });
  });

  it("a last line of exactly 600 chars is whole and has no marker", () => {
    const t = buildTail(`${"a".repeat(50)}\n${"b".repeat(600)}`);
    expect(t).toEqual({ from_line: 2, text: "b".repeat(600) });
  });

  it("a last line longer than 600 chars is shown by its end, after a marker", () => {
    const t = buildTail(`first\nsecond\nSTART${"z".repeat(5000)}END\n\n`);
    expect(t).toEqual({ from_line: 3, text: `…${"z".repeat(597)}END` });
    // One char over is enough, and a one-line text is line 1.
    expect(buildTail(`A${"b".repeat(600)}`)).toEqual({
      from_line: 1,
      text: `…${"b".repeat(600)}`,
    });
  });

  it("trailing blank lines are not counted and CRLF lines keep their numbers", () => {
    const crlf = `${"x".repeat(700)}\r\nmid\r\nend\r\n\r\n`;
    expect(buildTail(crlf)).toEqual({ from_line: 2, text: "mid\r\nend" });
  });

  it("text of at most 600 chars is returned whole, from line 1", () => {
    expect(buildTail("a\nb")).toEqual({ from_line: 1, text: "a\nb" });
    expect(buildTail(" \n\n")).toEqual({ from_line: 1, text: "" });
  });
});

describe("countLines", () => {
  it("counts lines (trailing newline does not double-count)", () => {
    expect(countLines("a\nb\nc")).toBe(3);
    expect(countLines("a\nb\nc\n")).toBe(4); // empty trailing line
  });

  it("treats empty string as 1 line", () => {
    expect(countLines("")).toBe(1);
  });
});
