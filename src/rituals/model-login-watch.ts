/**
 * Model-login expiry watch (2026-09-19).
 *
 * With INFERENCE_PRIMARY_PROVIDER=claude-sdk every model call authenticates
 * through the claude.ai login in ~/.claude/.credentials.json. That login ends
 * ~29 days after `/login`: the refresh POST then returns `invalid_grant`, the
 * CLI blanks `refreshToken` on disk, and every SDK call on the host fails
 * until the operator runs `claude /login` (outages 2026-07-17 and 2026-09-19 —
 * the second failed the 13:00 UTC PM rebalance). The file states the end date
 * (`refreshTokenExpiresAt`); nothing read it.
 *
 * Hourly: warn the operator inside the last 72 h, and when the login is
 * already dead. One message per state per 24 h. A live login whose end date
 * is later than the stored one is confirmed with one message. Reads ONLY
 * `refreshToken === ""` and `refreshTokenExpiresAt` — token values are never
 * logged, sent or stored.
 *
 * State kept across restarts (table `model_login_watch`, numbers only): the
 * end date last seen and, per warning, when it was sent and for which end
 * date. A stored send time counts only for the same state and the same end
 * date, so an old row cannot hold back a warning. When the state cannot be
 * read or written the watch falls back to its in-memory throttle: a lost
 * state can repeat a message after a restart, never hold a warning back.
 * Without a stored end date there is nothing to compare, so no confirmation
 * is sent then.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { getDatabase } from "../db/index.js";
import { errMsg } from "../lib/err-msg.js";
import { getRouter } from "../messaging/index.js";
import { RITUALS_TIMEZONE } from "./config.js";
import { formatFire } from "./cron-next.js";

const WARN_WINDOW_MS = 72 * 3_600_000;
const RENOTIFY_MS = 24 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

export type LoginState =
  | { kind: "ok"; expiresAt: number }
  | { kind: "expiring"; expiresAt: number }
  | { kind: "dead" }
  /** No claude.ai login on disk, or a CLI that does not stamp the end date. */
  | { kind: "unknown" };

export function classifyLogin(creds: unknown, now: number): LoginState {
  const oauth = (creds as { claudeAiOauth?: Record<string, unknown> } | null)
    ?.claudeAiOauth;
  if (!oauth) return { kind: "unknown" };
  if (oauth.refreshToken === "") return { kind: "dead" };
  const expiresAt = oauth.refreshTokenExpiresAt;
  if (typeof expiresAt !== "number") return { kind: "unknown" };
  if (expiresAt <= now) return { kind: "dead" };
  return {
    kind: expiresAt - now <= WARN_WINDOW_MS ? "expiring" : "ok",
    expiresAt,
  };
}

export function formatLoginMessage(state: LoginState, _now: number): string {
  if (state.kind === "dead") {
    return "🔴 La sesión de Jarvis con su modelo de IA terminó. Jarvis puede no responder o responder peor hasta que la renueves. Hazlo cuanto antes, aunque siga respondiendo: en la terminal del servidor escribe `claude /login` y sigue los pasos que aparecen.";
  }
  if (state.kind === "expiring") {
    const when = formatFire(new Date(state.expiresAt), RITUALS_TIMEZONE);
    return `🟡 La sesión de Jarvis con su modelo de IA termina el ${when} (tu hora local). Después, Jarvis puede no responder o responder peor hasta que la renueves. Hazlo antes de esa hora: escribe \`claude /login\` en la terminal del servidor y sigue los pasos que aparecen.`;
  }
  return "";
}

export function formatRenewedMessage(expiresAt: number, now: number): string {
  const when = formatFire(new Date(expiresAt), RITUALS_TIMEZONE);
  // Carries the step itself: the expiry warning may be throttled for up to 24 h.
  if (expiresAt - now <= WARN_WINDOW_MS) {
    return `🟢 La sesión de Jarvis con su modelo de IA se renovó, pero solo dura hasta el ${when} (tu hora local). Después, Jarvis puede no responder. Renuévala otra vez antes de esa hora: escribe \`claude /login\` en la terminal del servidor y sigue los pasos que aparecen.`;
  }
  return `🟢 La sesión de Jarvis con su modelo de IA se renovó y dura hasta el ${when} (tu hora local). No tienes que renovarla ahora: te llegará un aviso cuando falten ${WARN_WINDOW_MS / DAY_MS} días o menos, o si termina antes.`;
}

/** The watch's durable numbers. Both methods may throw. */
export interface LoginWatchStore {
  load(): Record<string, number>;
  /** Writes all the given values in one transaction. */
  save(values: Record<string, number>): void;
}

export interface LoginWatchDeps {
  readCreds?: () => Promise<unknown>;
  send?: (text: string) => Promise<void>;
  now?: () => number;
  store?: LoginWatchStore;
}

export interface LoginWatchSummary {
  state: LoginState["kind"];
  sent: boolean;
}

const lastNotified = new Map<LoginState["kind"], number>();
/** End date already confirmed by this process (stops a repeat when the store cannot be written). */
let confirmedEnd: number | undefined;

/** Test hook. */
export function _resetLoginWatchState(): void {
  lastNotified.clear();
  confirmedEnd = undefined;
}

const dbStore: LoginWatchStore = {
  load() {
    const db = getDatabase();
    db.exec(
      "CREATE TABLE IF NOT EXISTS model_login_watch (name TEXT PRIMARY KEY, value INTEGER NOT NULL)",
    );
    const rows = db
      .prepare("SELECT name, value FROM model_login_watch")
      .all() as { name: string; value: number }[];
    return Object.fromEntries(rows.map((r) => [r.name, r.value]));
  },
  save(values) {
    const db = getDatabase();
    const put = db.prepare(
      "INSERT INTO model_login_watch (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
    );
    db.transaction(() => {
      for (const [name, value] of Object.entries(values)) put.run(name, value);
    })();
  },
};

function endDate(creds: unknown): number | undefined {
  const end = (creds as { claudeAiOauth?: Record<string, unknown> } | null)
    ?.claudeAiOauth?.refreshTokenExpiresAt;
  return typeof end === "number" ? end : undefined;
}

function trySave(store: LoginWatchStore, values: Record<string, number>): void {
  try {
    store.save(values);
  } catch (err) {
    console.warn(`[model-login-watch] state not saved: ${errMsg(err)}`);
  }
}

/** A missing file reads as `{}` (→ `unknown`: the host may authenticate by
 *  token env instead) — not an hourly ritual failure. */
export async function readLoginFile(
  path = join(homedir(), ".claude", ".credentials.json"),
): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  // A parse failure gets a fixed message: the parser's own can quote the file's text.
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("login file is not valid JSON");
  }
}

async function defaultSend(text: string): Promise<void> {
  const router = getRouter();
  if (!router) {
    throw new Error("messaging router unavailable — cannot deliver notice");
  }
  // Same zero-delivery rule as the alert poller: nothing sent = throw, so the
  // throttle is not stamped and the next tick retries.
  const { sent, failed } = await router.sendBriefingToOwner(text, {
    raw: true,
  });
  if (sent === 0) {
    throw new Error(
      `login notice not delivered to any operator channel (failed=${failed})`,
    );
  }
}

export async function runModelLoginWatch(
  deps: LoginWatchDeps = {},
): Promise<LoginWatchSummary> {
  const now = (deps.now ?? Date.now)();
  const creds = await (deps.readCreds ?? readLoginFile)();
  const state = classifyLogin(creds, now);
  const end = endDate(creds);
  const store = deps.store ?? dbStore;
  const send = deps.send ?? defaultSend;
  let saved: Record<string, number> | undefined;
  try {
    saved = store.load();
  } catch (err) {
    console.warn(`[model-login-watch] state not read: ${errMsg(err)}`);
  }
  let sent = false;
  if (state.kind === "dead" || state.kind === "expiring") {
    const last = lastNotified.get(state.kind);
    const stampAt = saved?.[`${state.kind}_sent_at`];
    const throttled =
      (last !== undefined && now - last < RENOTIFY_MS) ||
      (end !== undefined &&
        stampAt !== undefined &&
        saved?.[`${state.kind}_sent_end`] === end &&
        stampAt <= now &&
        now - stampAt < RENOTIFY_MS);
    if (!throttled) {
      await send(formatLoginMessage(state, now));
      lastNotified.set(state.kind, now);
      sent = true;
      if (end !== undefined) {
        trySave(store, {
          [`${state.kind}_sent_at`]: now,
          [`${state.kind}_sent_end`]: end,
        });
      }
    }
  } else {
    lastNotified.clear();
  }
  // A later end date on a live login is a new login: confirm it once, and
  // store it only after the send went out. Otherwise store it silently.
  const seen = saved?.end_seen;
  if (saved !== undefined && end !== undefined && end !== seen) {
    if (
      seen !== undefined &&
      end > seen &&
      state.kind !== "dead" &&
      end !== confirmedEnd
    ) {
      await send(formatRenewedMessage(end, now));
      confirmedEnd = end;
      sent = true;
    }
    trySave(store, { end_seen: end });
  }
  return { state: state.kind, sent };
}
