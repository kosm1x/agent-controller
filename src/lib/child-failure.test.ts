import { describe, it, expect } from "vitest";
import { childFailureKind } from "./child-failure.js";

const withFields = (base: Error, fields: Record<string, unknown>) =>
  Object.assign(base, fields);

describe("childFailureKind", () => {
  const rows: Array<[string, unknown, string]> = [
    ["a null rejection", null, "other"],
    ["an undefined rejection", undefined, "other"],
    ["a plain string rejection", "spawn went wrong", "other"],
    [
      "ENOENT from a spawn",
      withFields(new Error("x"), { code: "ENOENT", syscall: "spawn pdftotext" }),
      "missing",
    ],
    [
      "ENOENT from mkdtemp",
      withFields(new Error("x"), { code: "ENOENT", syscall: "mkdtemp" }),
      "other",
    ],
    [
      "an integer exit code",
      withFields(new Error("x"), { code: 3, killed: false, signal: null }),
      "exit 3",
    ],
    [
      "killed with code null",
      withFields(new Error("x"), { code: null, killed: true, signal: "SIGTERM" }),
      "timeout",
    ],
    [
      "killed with an integer exit code",
      withFields(new Error("x"), { code: 143, killed: true, signal: null }),
      "timeout",
    ],
    [
      "the output cap without killed",
      withFields(new RangeError("x"), {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      }),
      "output-cap",
    ],
    [
      "the output cap with killed",
      withFields(new RangeError("x"), {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        killed: true,
        signal: "SIGTERM",
      }),
      "output-cap",
    ],
    [
      "a signal without killed",
      withFields(new Error("x"), { code: null, killed: false, signal: "SIGKILL" }),
      "signal",
    ],
    ["a SyntaxError", new SyntaxError("x"), "unreadable-answer"],
  ];

  it.each(rows)("%s", (_label, err, expected) => {
    expect(childFailureKind(err)).toBe(expected);
  });

  it("the kind never carries the error's message, command, arguments, path or output", () => {
    const planted = "plantedword";
    const fields = {
      cmd: `pdftotext /tmp/${planted}.pdf`,
      spawnargs: [`/tmp/${planted}.pdf`],
      path: `/tmp/${planted}`,
      stdout: planted,
      stderr: planted,
    };
    const kinds = [
      withFields(new Error(planted), { ...fields, code: "ENOENT", syscall: `spawn ${planted}` }),
      withFields(new Error(planted), { ...fields, code: 1 }),
      withFields(new Error(planted), { ...fields, code: null, killed: true }),
      withFields(new Error(planted), { ...fields, code: null, signal: planted }),
      withFields(new Error(planted), { ...fields, code: planted }),
      withFields(new SyntaxError(planted), fields),
    ].map((e) => childFailureKind(e));
    expect(kinds.map((k) => k.includes(planted))).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(kinds).toEqual([
      "missing",
      "exit 1",
      "timeout",
      "signal",
      "other",
      "unreadable-answer",
    ]);
  });
});
