/**
 * What is held about a topic, store by store, and the delete of ONE listed
 * row. No model call, no embedding call and no recall log row; only
 * `forgetFact` and `forgetExchange` write.
 *
 * The SQL condition on the raw column only narrows the rows. Whether a row
 * matches, the counts and the previews all come from its scrubbed text, so a
 * topic that occurs only inside a withheld value finds and counts nothing.
 */

import { getDatabase, writeWithRetry } from "../db/index.js";
import { searchFiles } from "../db/jarvis-fs.js";
import { factDisplayValue, getUserFacts } from "../db/user-facts.js";
import { errMsg } from "../lib/err-msg.js";
import { createLogger } from "../lib/logger.js";
import { scrubSecrets } from "../lib/secret-refs.js";
import { mexDayTag } from "../lib/timezone.js";
import { clearVectorCache } from "./sqlite-backend.js";

const log = createLogger("memory-held");

const PREVIEW_CHARS = 160;
const PREVIEW_LEAD = 40;
/** Rows a query may match before its count is a lower bound: scrubbing each one holds the service's one thread. */
const ROW_CAP = 300;
/** A shorter topic matches too much to vouch for the row a delete names. */
export const MIN_TOPIC_CHARS = 3;
/** The bank the operator's forget command keeps too (scripts/forget.ts). */
const KEPT_BANK = "mc-system";
/** Takes the current time in milliseconds. */
const LIVE_FACT = "(expires_at IS NULL OR expires_at > ?)";

/** Stored bank value to the word the memory search tool uses for it. */
const BANK_WORDS: ReadonlyMap<string, string> = new Map([
  ["mc-operational", "operational"],
  ["mc-jarvis", "jarvis"],
  ["mc-system", "system"],
]);

type Unavailable = { error: "unavailable" };
/** `more` = how many further rows match beyond the ones shown; a lower bound when `more_capped`. */
type Page<T> = { shown: T[]; more: number; more_capped?: true };

export type Held = {
  profile: Page<{ category: string; key: string; day: string; preview: string }> | Unavailable;
  facts: Page<{ id: number; day: string; category: string; preview: string }> | Unavailable;
  exchanges: Page<{ id: number; day: string; bank: string; preview: string }> | Unavailable;
  notes: { shown: Array<{ path: string; title: string; snippet: string }> } | Unavailable;
  archived: { facts: number; exchanges: number; capped?: true } | Unavailable;
};

/** The letters A to Z in lower case; every other character as it is (the same length). */
const fold = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** The same rule in SQL: the database's lower() folds the letters A to Z only. */
const holdsSql = (column: string): string => `instr(lower(CAST(${column} AS TEXT)), ?) > 0`;

/** Whether a text holds `needle` (already folded). */
const holds = (text: string, needle: string): boolean => fold(text).includes(needle);

type Matches<R> = { rows: R[]; capped: boolean };

/**
 * The rows of one query whose scrubbed text holds `needle` (already folded), with that
 * text in place of the raw one. One row past the cap is read, to know that there are more.
 */
function readMatches<R extends { text: string }>(sql: string, needle: string, ...before: number[]): Matches<R> {
  const read = getDatabase()
    .prepare(`${sql} LIMIT ${ROW_CAP + 1}`)
    .all(...before, needle) as R[];
  const rows = read
    .map((r) => ({ ...r, text: scrubSecrets(r.text) }))
    .filter((r) => holds(r.text, needle));
  return { rows, capped: read.length > ROW_CAP };
}

/** A one-line cut of a text that is already scrubbed, from shortly before the first match. */
function previewOf(scrubbed: string, needle: string): string {
  const start = Math.max(0, fold(scrubbed).indexOf(needle) - PREVIEW_LEAD);
  return scrubbed
    .slice(start, start + PREVIEW_CHARS)
    .replace(/\r\n|[\r\n]/g, " ")
    .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, ""); // half of a character the cut split
}

const dayOf = (stored: string | number): string => mexDayTag(stored).trim();

function page<R, T>({ rows, capped }: Matches<R>, perStore: number, show: (row: R) => T): Page<T> {
  return {
    shown: rows.slice(0, perStore).map(show),
    more: Math.max(0, rows.length - perStore),
    ...(capped && { more_capped: true as const }),
  };
}

function heldProfile(needle: string, perStore: number): Held["profile"] {
  const rows = getUserFacts()
    .map((f) => {
      const display = factDisplayValue(f);
      return {
        category: scrubSecrets(f.category),
        key: scrubSecrets(f.key),
        value: scrubSecrets(display),
        withheld: display !== f.value,
        updatedAt: f.updated_at,
      };
    })
    .filter((f) => [f.category, f.key, f.value].some((t) => fold(t).includes(needle)))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return page({ rows, capped: false }, perStore, (f) => ({
    category: f.category,
    key: f.key,
    day: dayOf(f.updatedAt),
    // A placeholder names the key, so a match can fall inside it: shown from its start, not cut to the match.
    preview: f.withheld ? f.value.slice(0, PREVIEW_CHARS) : previewOf(f.value, needle),
  }));
}

function heldFacts(needle: string, perStore: number): Held["facts"] {
  const matches = readMatches<{ id: number; ts: number; category: string | null; text: string }>(
    `SELECT id, ts, category, CAST(fact_text AS TEXT) AS text FROM jme_facts
     WHERE ${LIVE_FACT} AND ${holdsSql("fact_text")}
     ORDER BY ts DESC, id DESC`,
    needle,
    Date.now(),
  );
  return page(matches, perStore, (r) => ({
    id: r.id,
    day: dayOf(r.ts),
    category: scrubSecrets(r.category ?? ""),
    preview: previewOf(r.text, needle),
  }));
}

function heldExchanges(needle: string, perStore: number): Held["exchanges"] {
  const matches = readMatches<{ id: number; bank: string; created_at: string; text: string }>(
    `SELECT id, bank, created_at, CAST(content AS TEXT) AS text FROM conversations
     WHERE ${holdsSql("content")}
     ORDER BY created_at DESC, id DESC`,
    needle,
  );
  return page(matches, perStore, (r) => ({
    id: r.id,
    day: dayOf(r.created_at),
    bank: BANK_WORDS.get(r.bank) ?? "other",
    preview: previewOf(r.text, needle),
  }));
}

function heldNotes(topic: string, perStore: number): Held["notes"] {
  return {
    shown: searchFiles(topic, perStore).map(({ path, title, snippet }) => ({
      path: scrubSecrets(path),
      title: scrubSecrets(title),
      snippet: scrubSecrets(snippet),
    })),
  };
}

function heldArchived(needle: string): Held["archived"] {
  const facts = readMatches(
    `SELECT CAST(fact_text AS TEXT) AS text FROM jme_facts_archive WHERE ${holdsSql("fact_text")}`,
    needle,
  );
  const expired = readMatches(
    `SELECT CAST(fact_text AS TEXT) AS text FROM jme_facts WHERE expires_at <= ? AND ${holdsSql("fact_text")}`,
    needle,
    Date.now(),
  );
  const exchanges = readMatches(
    `SELECT CAST(content AS TEXT) AS text FROM conversations_archive WHERE ${holdsSql("content")}`,
    needle,
  );
  return {
    facts: facts.rows.length + expired.rows.length,
    exchanges: exchanges.rows.length,
    ...([facts, expired, exchanges].some((m) => m.capped) && { capped: true as const }),
  };
}

/** One store's entry; a store that fails is named in the log and does not lose the others. */
function guarded<T>(store: keyof Held, read: () => T): T | Unavailable {
  try {
    return read();
  } catch (err) {
    log.warn({ store, err: errMsg(err) }, "held: store could not be read");
    return { error: "unavailable" };
  }
}

/** What each store holds about `topic`, newest first, at most `perStore` rows shown per store. */
export function listHeld(topic: string, perStore: number): Held {
  const trimmed = topic.trim();
  const needle = fold(trimmed);
  return {
    profile: guarded("profile", () => heldProfile(needle, perStore)),
    facts: guarded("facts", () => heldFacts(needle, perStore)),
    exchanges: guarded("exchanges", () => heldExchanges(needle, perStore)),
    notes: guarded("notes", () => heldNotes(trimmed, perStore)),
    archived: guarded("archived", () => heldArchived(needle)),
  };
}

type Count = number | Unavailable;

export type HeldCounts = {
  profile: Count;
  facts: Count;
  exchanges: Count;
  notes: Count;
  archived: { facts: number; exchanges: number } | Unavailable;
  capped?: true;
};

/** `listHeld` as numbers only; with `capped` they are lower bounds. */
export function countHeld(topic: string): HeldCounts {
  const { profile, facts, exchanges, notes, archived } = listHeld(topic, ROW_CAP);
  const count = (store: { shown: unknown[]; more?: number } | Unavailable): Count =>
    "error" in store ? store : store.shown.length + (store.more ?? 0);
  const capped =
    [profile, facts, exchanges].some((s) => "more_capped" in s) ||
    "capped" in archived ||
    count(notes) === ROW_CAP; // notes carry no `more`: a full page can hide further ones
  return {
    profile: count(profile),
    facts: count(facts),
    exchanges: count(exchanges),
    notes: count(notes),
    archived: "error" in archived ? archived : { facts: archived.facts, exchanges: archived.exchanges },
    ...(capped && { capped: true as const }),
  };
}

export type Forgotten =
  | { status: "not_found"; day: null }
  | { status: "protected" | "topic_no_match" | "forgotten"; day: string };

type StoredRow = { text: string; stored: string | number; bank?: string };

/**
 * Deletes the row `read` finds if it may go and `topic` still lists it (its raw text and
 * its scrubbed text both hold the topic): an id can be given to a new row once its own is
 * deleted. The checks and the delete are one write transaction, so the row deleted is the
 * row checked.
 */
function forgetRow(topic: string, read: () => StoredRow | undefined, remove: () => { changes: number }): Forgotten {
  const needle = fold(topic.trim());
  const checkAndRemove = getDatabase().transaction((): Forgotten => {
    const row = read();
    if (!row) return { status: "not_found", day: null };
    const day = dayOf(row.stored);
    if (row.bank === KEPT_BANK) return { status: "protected", day };
    const listed = holds(row.text, needle) && holds(scrubSecrets(row.text), needle);
    if (needle.length < MIN_TOPIC_CHARS || !listed) {
      return { status: "topic_no_match", day };
    }
    return remove().changes === 1 ? { status: "forgotten", day } : { status: "not_found", day: null };
  });
  return writeWithRetry(() => checkAndRemove.immediate());
}

/** Deletes one live extracted fact. Nothing goes to the archive or the tombstones. */
export function forgetFact(id: number, topic: string): Forgotten {
  const db = getDatabase();
  return forgetRow(
    topic,
    () =>
      db
        .prepare(`SELECT CAST(fact_text AS TEXT) AS text, ts AS stored FROM jme_facts WHERE id = ? AND ${LIVE_FACT}`)
        .get(id, Date.now()) as StoredRow | undefined,
    () => db.prepare("DELETE FROM jme_facts WHERE id = ?").run(id),
  );
}

/** Deletes one stored exchange and its vector row. */
export function forgetExchange(id: number, topic: string): Forgotten {
  const db = getDatabase();
  const outcome = forgetRow(
    topic,
    () =>
      db
        .prepare("SELECT CAST(content AS TEXT) AS text, created_at AS stored, bank FROM conversations WHERE id = ?")
        .get(id) as StoredRow | undefined,
    () => {
      // By name, not left to the cascade.
      db.prepare("DELETE FROM conversation_embeddings WHERE conversation_id = ?").run(id);
      return db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
    },
  );
  if (outcome.status === "forgotten") clearVectorCache();
  return outcome;
}
