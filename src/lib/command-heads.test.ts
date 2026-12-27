import { describe, expect, it } from "vitest";
import { commandHeads } from "./command-heads.js";

describe("commandHeads", () => {
  it("keeps a known word, without its folder and leading assignments", () => {
    expect(commandHeads("ls -la notes")).toBe("ls");
    expect(commandHeads("A=1 /usr/bin/ls notes")).toBe("ls");
  });

  it("an unknown word becomes the placeholder", () => {
    expect(commandHeads("zz-invented --flag secretword")).toBe("?");
  });

  it("gives one word per segment of a chained command, each once", () => {
    expect(commandHeads("cd notes && ls | wc -l; ls")).toBe("cd ls wc");
  });

  it("keeps at most four distinct words, the first ones", () => {
    expect(commandHeads("cd a; ls; wc b; sort c; uniq d; cut e")).toBe("cd ls wc sort");
  });
});
