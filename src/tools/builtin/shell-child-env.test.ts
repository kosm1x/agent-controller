/**
 * The environment handed to a shell_exec child: a variable is left out when its name looks secret or when its value
 * holds a credential shape, and every other variable keeps its exact value. No command is run here.
 *
 * Invented credentials are assembled at run time from short pieces, so the file holds no key-shaped literal. The
 * checks compare to true or false, so a failure never prints the value of a real variable.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { buildScrubbedEnv } from "./shell.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Whether the child gets the variable after it is set to `value` here. */
function childGets(name: string, value: string): boolean {
  vi.stubEnv(name, value);
  return name in buildScrubbedEnv();
}

describe("a credential under an ordinary name does not reach the child", () => {
  it("a JSON list of sites with an app_password field is removed", () => {
    const sites = [{ url: "https://site.example", username: "editor", app_password: "aB3d".repeat(6) }];
    expect(childGets("ZZ_MM40_SITES", JSON.stringify(sites))).toBe(false);
  });

  it("a value with a known token shape is removed", () => {
    expect(childGets("ZZ_MM40_NOTE", "gh" + "p_" + "Ab3".repeat(12))).toBe(false);
  });
});

describe("ordinary variables reach the child unchanged", () => {
  it.each(["PATH", "HOME"])("%s", (name) => {
    expect(typeof process.env[name]).toBe("string");
    expect(buildScrubbedEnv()[name] === process.env[name]).toBe(true);
  });

  it.each([
    ["a site address without credentials", "https://site.example/path?page=2"],
    ["a JSON list without a secret field", JSON.stringify([{ url: "https://site.example", username: "editor" }])],
    ["forty hex characters", "3f2a9c1d".repeat(5)],
    ["an empty string", ""],
  ])("%s", (_what, value) => {
    vi.stubEnv("ZZ_MM40_PLAIN", value);
    expect(buildScrubbedEnv().ZZ_MM40_PLAIN).toBe(value);
  });
});

it("a secret-looking name is removed even with a harmless value", () => {
  expect(childGets("ZZ_MM40_TOKEN", "off")).toBe(false);
});
