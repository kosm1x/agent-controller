/**
 * Worker-thread entry of the command text check (shell-check-runner.ts starts
 * it): a message `{ id, command, cwd }` is answered with one reply of the same id,
 * holding the check's verdict or the message of what the check threw.
 */
import { parentPort } from "node:worker_threads";
import { validateShellCommand } from "./shell-check.js";

export type CheckRequest = { id: number; command: string; cwd?: string };
export type CheckReply = { id: number; verdict: { allowed: boolean; reason?: string } } | { id: number; thrown: string };

export function answer(request: CheckRequest): CheckReply {
  try {
    return { id: request.id, verdict: validateShellCommand(request.command, { cwd: request.cwd }) };
  } catch (err) {
    return { id: request.id, thrown: err instanceof Error ? err.message : String(err) };
  }
}

const port = parentPort;
if (port) port.on("message", (request: CheckRequest) => port.postMessage(answer(request)));
