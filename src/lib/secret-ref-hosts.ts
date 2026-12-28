/**
 * Records where a stored credential is sent: one trace event for every
 * credential reference a tool call carries, saying whether its destination is
 * the site the credential was first used with. Recording only: it refuses
 * nothing, and a failure here never reaches the tool call.
 *
 * Reads the arguments BEFORE substitution, so it sees names, never values. Of
 * a destination only the host name is kept. The site of each name is one JSON
 * object (name -> host) in one `safeguard_state` row.
 */

import { getDatabase } from "../db/index.js";
import { createLogger } from "./logger.js";
import { traceSecretRefUsed, type SecretRefBinding } from "./secret-ref-trace.js";
import { TEMPLATE_TOOLS } from "./secret-refs.js";

const log = createLogger("secret-ref-hosts");

const SITES_KEY = "secret_ref_sites";
const COMMAND_TOOL = "shell_exec";
/** The template tools whose `url` argument is the destination. */
const URL_TOOLS: ReadonlySet<string> = new Set([
  "http_fetch",
  "browser__goto",
  "playwright__browser_navigate",
]);

/** The longest a DNS host name can be. */
const MAX_HOST_CHARS = 253;

const TEMPLATE_REF_RE = /\{\{(SECRET_\w+)\}\}/g;
const COMMAND_REF_RE = /\$(?:(SECRET_\w+)|\{(SECRET_\w+)\})/g;

function refNames(text: string, pattern: RegExp): Set<string> {
  return new Set([...text.matchAll(pattern)].map((m) => m[1] ?? m[2]));
}

/** The host name of the call's `url`; undefined when none is known before substitution. */
function destinationHost(tool: string, args: Record<string, unknown>): string | undefined {
  const { url } = args;
  if (!URL_TOOLS.has(tool) || typeof url !== "string" || !URL.canParse(url)) return undefined;
  const { username, password, hostname } = new URL(url);
  // Filled in, a reference in the user part can move the host. The parser
  // writes its braces as %7B there.
  if ((username + password).includes("%7B%7BSECRET_")) return undefined;
  const host = hostname.toLowerCase();
  return host === "" || host.length > MAX_HOST_CHARS || host.includes("{{") ? undefined : host;
}

function readSites(): Record<string, string> {
  const row = getDatabase()
    .prepare("SELECT value FROM safeguard_state WHERE key = ?")
    .get(SITES_KEY) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as Record<string, string>) : {};
}

/** One plain write: a busy database must not hold the tool call through retries. */
function writeSites(sites: Record<string, string>): void {
  getDatabase()
    .prepare(
      `INSERT OR REPLACE INTO safeguard_state (key, value, updated_at)
       VALUES (?, ?, datetime('now'))`,
    )
    .run(SITES_KEY, JSON.stringify(sites));
}

/** Notes every credential reference in a call's arguments as sent by the model. Never throws. */
export function noteSecretRefUse(
  tool: string,
  args: Record<string, unknown>,
  /** The task the call is attributed to; read only when no context has one. */
  taskIdHint?: string,
): void {
  const trace = (ref: string, binding: SecretRefBinding, host?: string, site?: string): void =>
    traceSecretRefUsed(tool, ref, binding, host, site, taskIdHint);
  try {
    const text = JSON.stringify(args);
    if (!text.includes("SECRET_")) return;
    if (tool === COMMAND_TOOL) {
      for (const ref of refNames(String(args.command), COMMAND_REF_RE)) {
        trace(ref, "command");
      }
      return;
    }
    if (!TEMPLATE_TOOLS.has(tool)) return;
    const refs = refNames(text, TEMPLATE_REF_RE);
    const host = destinationHost(tool, args);
    if (host === undefined) {
      for (const ref of refs) trace(ref, "no_host");
      return;
    }
    const sites = readSites();
    for (const ref of refs) {
      const site = sites[ref];
      if (site === undefined) {
        sites[ref] = host;
        writeSites(sites);
        trace(ref, "first", host);
      } else if (site === host) {
        trace(ref, "same", host);
      } else {
        trace(ref, "other", host, site);
      }
    }
  } catch (err) {
    // The kind of error only: its message could quote an argument.
    log.warn(
      { tool, error: err instanceof Error ? err.name : typeof err },
      "secret reference use not recorded",
    );
  }
}
