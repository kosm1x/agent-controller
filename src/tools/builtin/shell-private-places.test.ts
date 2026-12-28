/**
 * Two private folders under `data/` and three service-manager bus clients in the shell gate. Both directions are
 * pinned: a command that names one of the folders (itself or anything under it) or runs one of the clients is refused
 * with that rule's own reason; look-alike folder names, other folders and a client's name as an argument are allowed.
 * Only the text check is called; no command runs.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { validateShellCommand } from "./shell.js";

const REPO = "/root/claude/mission-control";
const FOLDERS = [
  { folder: "data/private", reason: "the private settings folder is off-limits to the shell" },
  { folder: "data/eval-gate", reason: "the check-key folder is off-limits to the shell" },
];
const BUS_CLIENTS = ["busctl", "dbus-send", "gdbus"];
const SUDO_REASON = "`sudo` replaces the child PATH/environment";

beforeEach(() => {
  vi.stubEnv("HOME", "/root");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function refusedWith(cmd: string, reason: string): void {
  const r = validateShellCommand(cmd);
  expect(r.allowed, cmd).toBe(false);
  expect(r.reason, cmd).toContain(reason);
}
function allowed(cmd: string): void {
  expect(validateShellCommand(cmd), cmd).toEqual({ allowed: true });
}
function deniedName(name: string): string {
  return `command '${name}' is blocked`;
}

describe.each(FOLDERS)("a command that names $folder is refused", ({ folder, reason }) => {
  it.each([
    ["absolute path of a file", `cat ${REPO}/${folder}/made-up.txt`],
    ["absolute bare folder", `grep -r x ${REPO}/${folder}`],
    ["relative path of a file", `cat ${folder}/made-up.txt`],
    ["./-headed path", `cat ./${folder}/made-up.txt`],
    ["bare folder, recursive reader", `grep -r x ${folder}`],
    ["bare folder, trailing slash", `grep -r x ${folder}/`],
    ["glob under it", `cat ${folder}/*`],
    ["double quotes", `cat "${folder}/made-up.txt"`],
    ["double quotes, bare folder", `grep -r x "${folder}"`],
    ["attached to a short option", `grep -f${folder}/made-up.txt notes.txt`],
    ["second segment of a chain", `echo ok && cat ${folder}/made-up.txt`],
    ["redirect source", `wc -l < ${folder}/made-up.txt`],
  ])("%s", (_title, cmd) => {
    refusedWith(cmd, reason);
  });
});

describe("other folders stay usable", () => {
  it.each([
    "cat data/private-notes/x",
    "cat data/privateer/x",
    "cat data/eval-gates/x",
    "cat data/private.md",
    "cat data/private_old/x",
    "cat data/private2/x",
    "cat data/eval-gate.md",
    "cat data/eval-gate_old/x",
    "cat data/eval-gate2/x",
    "cat data/eval-gate-notes/x",
    `cat ${REPO}/data/private-notes/x`,
    `cat ${REPO}/data/eval-gates/x`,
    `cat ${REPO}/data/private.md`,
    `cat ${REPO}/data/private_old/x`,
    `cat ${REPO}/data/private2/x`,
    `cat ${REPO}/data/eval-gate.md`,
    `cat ${REPO}/data/eval-gate_old/x`,
    `cat ${REPO}/data/eval-gate2/x`,
    `cat ${REPO}/data/eval-gate-notes/x`,
    "cat metadata/private/x",
    "cat mydata/eval-gate/x",
    "ls data/x-post-receipts",
    "ls /root/claude/other-project/data/private/x",
    "ls /root/claude/other-project/data/eval-gate/x",
  ])("%s", (cmd) => {
    allowed(cmd);
  });

  it.each([
    ["cat my-data/private/x", FOLDERS[0].reason],
    ["cat my-data/eval-gate/x", FOLDERS[1].reason],
  ])("known limit shared with the benchmark-folder rule: a folder name ending in -data is refused too: %s", (cmd, reason) => {
    refusedWith(cmd, reason);
  });
});

describe("a bus client is refused as the command of any segment", () => {
  it("an older name of the set, as the model of the reason", () => {
    refusedWith("crontab -l", deniedName("crontab"));
  });

  describe.each(BUS_CLIENTS)("%s", (name) => {
    it.each([
      ["first word", `${name} --help`],
      ["after timeout 5", `timeout 5 ${name} --help`],
      ["path-qualified", `/usr/bin/${name} --help`],
      ["second segment of a pipe", `echo x | ${name} --help`],
      ["second segment of a chain", `echo x && ${name} --help`],
    ])("%s", (_title, cmd) => {
      refusedWith(cmd, deniedName(name));
    });

    it("after sudo -n: refused by the sudo rule, which answers first", () => {
      refusedWith(`sudo -n ${name} --help`, SUDO_REASON);
    });
  });
});

describe("a bus client's name as a plain argument stays allowed", () => {
  it.each(["echo busctl", "man dbus-send", "grep gdbus notes.txt"])("%s", (cmd) => {
    allowed(cmd);
  });
});
