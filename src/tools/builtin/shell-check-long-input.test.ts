import { describe, expect, it } from "vitest";
import { validateShellCommand } from "./shell-check.js";

const RUN_LENGTH = 60_000;
const MAX_MS = 1_500;

describe("validateShellCommand on one long run of characters", () => {
  it.each([
    ["letters only", "a".repeat(RUN_LENGTH)],
    ["one dash followed by letters", "-".padEnd(RUN_LENGTH, "a")],
    ["letters and digits mixed", "a1".repeat(RUN_LENGTH / 2)],
    ["digits only", "1".repeat(RUN_LENGTH)],
    ["blanks only", " ".repeat(RUN_LENGTH)],
  ])(
    "stays fast: %s",
    (_name, run) => {
      expect(run).toHaveLength(RUN_LENGTH);
      const command = "echo " + run;
      const start = performance.now();
      const result = validateShellCommand(command);
      const elapsed = performance.now() - start;
      expect(typeof result.allowed).toBe("boolean");
      expect(elapsed).toBeLessThan(MAX_MS);
    },
    60_000,
  );
});

describe("validateShellCommand on commands of ordinary size", () => {
  it("allows a listing, a pipe and two joined commands", () => {
    for (const command of ["ls -la src", "ls src | wc -l", "echo one && echo two"]) {
      expect(validateShellCommand(command).allowed, command).toBe(true);
    }
  });

  it("refuses the word alone and allows the plain head", () => {
    expect(validateShellCommand("useradd").allowed).toBe(false);
    expect(validateShellCommand("echo a").allowed).toBe(true);
  });

  it.each([
    ["a separator, a blank, a separator", "echo a ; ; "],
    ["an escaped separator, a blank, a separator", "echo a \\; ; "],
    ["a separator, a newline, a separator", "echo a ;\n; "],
    ["a double separator, a blank, a separator", "echo a && ; "],
  ])("refuses the word as the second command after %s", (_name, head) => {
    expect(validateShellCommand(head + "useradd").allowed).toBe(false);
  });
});
