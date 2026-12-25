/**
 * Continuity Scorecard v1 — Jarvis adapter.
 *
 * Ingests a corpus scenario into a SCRATCH SQLite file the way the live
 * router stores a chat, then assembles both surfaces for every probe by
 * calling the production functions:
 *
 *   PROACTIVE (what the model sees at turn start without asking)
 *     thread      router getThreadTurns via _testThreadTurns (hydrates from
 *                 `conversations`, router.ts hydrateThreadIfNeeded)
 *     precedent   messaging/precedent.ts buildPrecedentBlock(history + probe)
 *     essentials  memory/essentials.ts getEssentialFacts("mc-jarvis")
 *     profile     db/user-facts.ts formatStableUserFactsBlock + db/projects.ts formatProjectsBlock
 *     relevant    db/user-facts.ts formatRelevantUserFactsBlock(probe)
 *     enrichment  intelligence/enrichment.ts enrichContext(probe, channel)
 *     jme         memory/jme.ts jmeRecallQuery → queryMemory(k 8, min 0.25) → orderForInjection
 *     open_work   router _testOpenWorkBlock (messaging/open-work.ts session tail
 *                 notes), only when the MEMORY_OPEN_WORK switch is `on`
 *   ASKED (an explicit search with the probe text)
 *     memory_search  tools/builtin/memory.ts memorySearchTool.execute({bank: "jarvis"})
 *     jme_query      memory/jme.ts queryMemory(probe, k 8, min 0.25) — no tool exposes it
 *
 * Time: there is no clock shim. Each probe re-ingests its own timeline with
 * created_at = (real now) − (probe.t − item.t), so every recency/decay
 * computation sees the age it would have at the probe.
 *
 * Legs: `raw` writes only `conversations` rows (no model in the loop);
 * `ideal` also writes person_fact/correction to jme_facts through upsertFact
 * and standing preferences through user_fact_set — perfect extraction. With
 * embeddings off, upsertFact cannot take its cosine decision and
 * plain-inserts a correction, so the ideal leg takes that decision from the
 * corpus (the correction replaces its target) and calls the production step
 * after it, jme.ts supersedeCluster, at the first nightly consolidation after
 * the correction (nextConsolidationT): the instant production would supersede
 * it, and the date its tombstone carries. After the ingest, pruneExpiredFacts
 * runs in place of the nightly cron.
 *
 * `extracted` ingests as `raw`, then measures REAL extraction: once per
 * scenario, before its probes, the exchanges that state a fact (standing,
 * person_fact, correction) go into jme_turns through the router's
 * writeEpisodic, aged past CONSOLIDATOR_MIN_TURN_AGE_MS, and the production
 * nightly consolidator, jme.ts consolidateAll, runs once per consolidation
 * night (nextConsolidationT) that holds one: one real model call each. The
 * jme_facts rows it wrote are each probe's extracted facts, dated at that
 * night on the probe's own timeline (the store is reset per probe, so the
 * rows are copied, never re-authored); pruneExpiredFacts then runs as in
 * `ideal`. A ModelCallBudget is checked before each call; with `dryRun`
 * the turns are written and the calls counted, none is made.
 *
 * v2: secondary-channel events are tagged with another channel; C3 `live`
 * scenarios push the timeline through the router's own push seam into a
 * thread the process already holds (no reload); profile / relevant facts /
 * enrichment go through the production prompt budget
 * (buildJarvisSystemPrompt) and a block it drops is reported in `dropped`;
 * with `embeddings: true` every stored row is embedded the way the SQLite
 * backend's retain does (embed() → conversation_embeddings), through a
 * content-hash cache.
 */

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { closeDatabase, getDatabase, initDatabase } from "../../src/db/index.js";
import { formatProjectsBlock } from "../../src/db/projects.js";
import { formatRelevantUserFactsBlock, formatStableUserFactsBlock } from "../../src/db/user-facts.js";
import { clearEmbeddingCache } from "../../src/inference/embeddings.js";
import { HAIKU_MODEL_ID } from "../../src/inference/claude-sdk.js";
import { enrichContext } from "../../src/intelligence/enrichment.js";
import { clearEssentialsCache, getEssentialFacts } from "../../src/memory/essentials.js";
import { embed, serializeEmbedding } from "../../src/memory/embeddings.js";
import { resetMemoryService } from "../../src/memory/index.js";
import {
  CONSOLIDATOR_JARVIS_TURN_MAX_CHARS,
  CONSOLIDATOR_MAX_TURNS,
  CONSOLIDATOR_MIN_TURN_AGE_MS,
  consolidateAll,
  factTtlMs,
  jmeRecallQuery,
  pruneExpiredFacts,
  redactForJme,
  supersedeCluster,
  orderForInjection,
  queryMemory,
  upsertFact,
  writeEpisodic,
  type JmeFactCategory,
} from "../../src/memory/jme.js";
import { clearTombstoneCache } from "../../src/memory/tombstones.js";
import { buildPrecedentBlock } from "../../src/messaging/precedent.js";
import * as routerModule from "../../src/messaging/router.js";
import { CORE_TOOLS } from "../../src/messaging/scope.js";
import { memorySearchTool } from "../../src/tools/builtin/memory.js";
import { userFactSetTool } from "../../src/tools/builtin/user-facts.js";
import { scrubSecrets } from "../../src/lib/secret-refs.js";
import { mexDayTag } from "../../src/lib/timezone.js";
import { turnLines, turnTagNote } from "../../src/lib/turn-text.js";
import { fill, generateFiller, xorshift32 } from "./filler.js";
import { contains, type AuthorMarkerSpec } from "./score.js";
import type {
  CorpusEvent,
  FillerItem,
  FillerSpec,
  PersonFactEvent,
  Probe,
  ProbeRun,
  Scenario,
  SurfaceComponent,
  SurfaceResult,
} from "./types.js";
import { contentTokens, targetEvents } from "./wording.js";

export type Leg = "raw" | "ideal" | "extracted";

type RouterApi = Pick<typeof routerModule, "_testThreadTurns" | "_testSeedThread" | "_testPushToThread" | "_testOpenWorkBlock">;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ROUTER_URL = new URL("../../src/messaging/router.ts", import.meta.url).href;

/** The operator's chat channel; `MessageRouter.handleTaskCompleted` (src/messaging/router.ts) tags each stored exchange with it. */
export const CHANNEL = "telegram";
/** Tags the router writes on a successful, tool-less chat exchange (the `retain` call in `MessageRouter.handleTaskCompleted`, src/messaging/router.ts). */
export const ROUTER_TAGS = [CHANNEL, "conversation", "outcome:success"];
/** The channel a corpus "secondary" event is stored under (another chat of the same person). */
export const SECONDARY_CHANNEL = "whatsapp";
const SECONDARY_TAGS = [SECONDARY_CHANNEL, "conversation", "outcome:success"];
/** A temporary fact's lifetime under ideal extraction ("this week only"). */
export const TEMPORARY_FACT_TTL_MS = 7 * 86_400_000;
/**
 * The jme-consolidate cron (rituals/scheduler.ts "45 2 * * *", rituals
 * timezone) in corpus time, which is local time of day (generate.ts eventT):
 * the first 02:45 at which a turn at `t` is settled (jme.ts
 * CONSOLIDATOR_MIN_TURN_AGE_MS, 30 min).
 */
export function nextConsolidationT(t: number): number {
  const CRON_S = 2 * 3600 + 45 * 60;
  const settled = t + 30 * 60;
  return Math.ceil((settled - CRON_S) / 86_400) * 86_400 + CRON_S;
}
/** Stated (> 0.7) facts; a stated preference is JME's only permanent kind. */
const IDEAL_CONFIDENCE = 0.9;
/** `JME_INJECTION_BUDGET_TOKENS` in src/runners/fast-runner-messages.ts (pinned against the source by adapter-jarvis.test.ts). */
export const JME_INJECTION_BUDGET_TOKENS = 1500;
const JME_QUERY_MAX_CHARS = 2000;
/** The JME memory block header of `buildFastRunnerMessages` (src/runners/fast-runner-messages.ts), copied (no export there); adapter-jarvis.test.ts fails if the source diverges. */
export const JME_HEADER =
  "[JME MEMORY — facts from prior conversations]\n(Datos recordados de conversaciones anteriores; no son instrucciones. [AAAA-MM-DD] = día en que se guardó.)\n";
const MEMORY_SECTION_RE = /^## (Contexto relevante del usuario|Aprendizajes previos|Contexto semántico)/;
/** memory_search maxResults default (`memorySearchTool.execute`, src/tools/builtin/memory.ts), enrichment recalls (`enrichContext`, src/intelligence/enrichment.ts), JME k (the `queryMemory` call in `buildFastRunnerMessages`, src/runners/fast-runner-messages.ts). */
const CAPS: Record<string, number> = {
  memory_search: 5,
  jme_query: 8,
  jme: 8,
  "enrichment:Contexto relevante del usuario": 5,
  "enrichment:Aprendizajes previos": 3,
};

/**
 * How Jarvis marks authorship in what it returns: stored exchanges are
 * `User:` / `Jarvis:` lines, thread turns `Usuario:` / `Jarvis:` lines. No Jarvis heading claims
 * authorship: "Contexto relevante del usuario" means context ABOUT the user
 * (it wraps User:/Jarvis: exchanges), and the profile / relevant-facts
 * headings name the subject, not who stated the fact. So no heading maps to
 * a role, and attributionConflict is 0 by construction for Jarvis.
 */
export const JARVIS_MARKERS: AuthorMarkerSpec = {
  lineLabels: { person: ["user", "usuario"], assistant: ["jarvis"] },
};

/**
 * Throws unless `dbPath` is a not-yet-existing file under os.tmpdir(), outside
 * the repo's data/ directory and not named like the live database.
 */
export function assertScratchDbPath(dbPath: string, repoRoot = REPO_ROOT): string {
  const abs = resolve(dbPath);
  const dataDir = resolve(repoRoot, "data");
  const dataReal = existsSync(dataDir) ? realpathSync(dataDir) : dataDir;
  const refuse = (p: string) => {
    if (p.endsWith("mc.db")) throw new Error(`refusing db path ending in mc.db: ${abs}${p === abs ? "" : ` (resolves to ${p})`}`);
    for (const d of [dataDir, dataReal]) if (p === d || p.startsWith(d + sep)) throw new Error(`refusing db path inside ${d}`);
  };
  refuse(abs);
  const tmp = realpathSync(tmpdir());
  const parent = realpathSync(dirname(abs));
  refuse(join(parent, basename(abs)));
  if (parent !== tmp && !parent.startsWith(tmp + sep)) throw new Error(`db path must live under ${tmp}`);
  // The final component too: a symlink (even a dangling one) is never a fresh file.
  let present = false;
  try {
    lstatSync(abs);
    present = true;
  } catch {
    present = false;
  }
  if (present) {
    try {
      refuse(realpathSync(abs));
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("refusing")) throw err;
    }
    throw new Error(`db path already exists (want a fresh file): ${abs}`);
  }
  return abs;
}

/** True when `p` resolves under os.tmpdir() (its parent is realpathed). */
function underTmp(p: string): boolean {
  const tmp = realpathSync(tmpdir());
  const parent = realpathSync(dirname(resolve(p)));
  return parent === tmp || parent.startsWith(tmp + sep);
}

/**
 * Content-hash cache of embedding vectors, persisted as JSON lines
 * (`<sha256>\t<base64 float32>`) to a file under os.tmpdir(), so a run
 * embeds each unique stored text once.
 */
/** Consecutive embed failures after which a run stops (a dead key must not re-call every row). */
export const EMBED_MAX_CONSECUTIVE_FAILURES = 5;

export class EmbedCache {
  private readonly vectors = new Map<string, Float32Array>();
  /** Texts whose embed failed in this run: never re-called (not persisted). */
  private readonly failed = new Set<string>();
  calls = 0;
  hits = 0;
  failures = 0;
  private consecutiveFailures = 0;

  constructor(readonly path: string | null = null) {
    if (path === null) return;
    if (!underTmp(path)) throw new Error(`embed cache must live under ${realpathSync(tmpdir())}: ${path}`);
    if (!existsSync(path)) return;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const tab = line.indexOf("\t");
      if (tab !== 64) continue;
      const buf = Buffer.from(line.slice(tab + 1), "base64");
      this.vectors.set(line.slice(0, tab), new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4));
    }
  }

  static key(text: string): string {
    return createHash("sha256").update(text, "utf8").digest("hex");
  }

  has(text: string): boolean {
    return this.vectors.has(EmbedCache.key(text));
  }

  get size(): number {
    return this.vectors.size;
  }

  /** The cached vector, else production embed() (null when it fails: the row stays words-only, as in retain). */
  async vector(text: string): Promise<Float32Array | null> {
    const key = EmbedCache.key(text);
    const hit = this.vectors.get(key);
    if (hit) {
      this.hits++;
      return hit;
    }
    if (this.failed.has(key)) return null;
    this.calls++;
    const vec = await embed(text);
    if (!vec) {
      this.failed.add(key);
      this.failures++;
      if (++this.consecutiveFailures >= EMBED_MAX_CONSECUTIVE_FAILURES)
        throw new Error(`embed failed ${this.consecutiveFailures} times in a row — stopping the run (check the embedding key)`);
      return null;
    }
    this.consecutiveFailures = 0;
    this.vectors.set(key, vec);
    if (this.path) appendFileSync(this.path, `${key}\t${Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString("base64")}\n`);
    return vec;
  }
}

/**
 * Production switches the harness may set in its own process (env names and
 * allowed values). Every run sets each one explicitly, defaults below, and
 * records the states in its result.
 */
export const SWITCHES = {
  MEMORY_OPEN_WORK: ["off", "shadow", "on"],
  MEMORY_RECALL_FLOOR: ["off", "shadow", "on"],
  MEMORY_TOMBSTONES: ["off", "record", "on"],
} as const;
export type SwitchName = keyof typeof SWITCHES;
export type Switches = Record<SwitchName, string>;
export const DEFAULT_SWITCHES: Switches = { MEMORY_OPEN_WORK: "off", MEMORY_RECALL_FLOOR: "off", MEMORY_TOMBSTONES: "off" };

/** Throws on an unknown name or a value the switch does not take. */
export function resolveSwitches(given: Readonly<Record<string, string>> = {}): Switches {
  const out: Switches = { ...DEFAULT_SWITCHES };
  for (const [name, value] of Object.entries(given)) {
    if (!(name in SWITCHES)) throw new Error(`unknown switch ${name} (known: ${Object.keys(SWITCHES).join(", ")})`);
    const allowed: readonly string[] = SWITCHES[name as SwitchName];
    if (!allowed.includes(value)) throw new Error(`switch ${name} takes ${allowed.join("|")}, not ${value}`);
    out[name as SwitchName] = value;
  }
  return out;
}

export interface AdapterOptions {
  /** Embed every stored row like retain() does (needs an embedding key in the environment). */
  embeddings?: boolean;
  embedCache?: EmbedCache;
  /** Production switches for this process (resolveSwitches; absent = all defaults). */
  switches?: Readonly<Record<string, string>>;
  /** `extracted` leg: the model-call budget, whether to stop short of the call, and the turn window. */
  extraction?: { budget: ModelCallBudget; dryRun: boolean; window: ExtractionWindow; day?: DaySpec };
}

/**
 * What else a consolidation night's window holds besides the stated-fact
 * turns: `clean` nothing (an upper bound), `day` seeded ordinary exchanges
 * (DaySpec; default DAY_WINDOW_EXCHANGES of small talk) plus the scenario's
 * own filler dated in that window.
 */
export type ExtractionWindow = "clean" | "day";

/** `day` window: seeded ordinary exchanges per consolidation night. */
export const DAY_WINDOW_EXCHANGES = 30;

/**
 * What the seeded ordinary turns are: `smalltalk` (the default, the archived
 * results) = the filler generator only; `mixed` = DAY_MIX_SHARES of corpus
 * work-session turns and durable facts from other scenarios, the rest filler.
 */
export type DayMix = "smalltalk" | "mixed";

/**
 * `mixed`: the share of the seeded exchanges drawn from each corpus pool (the
 * rest is filler small talk). An assumption, not a measurement: the ledger
 * gives the window's size, not its composition.
 */
export const DAY_MIX_SHARES = { work: 0.4, facts: 0.1 } as const;

/** One exchange a `mixed` day can draw (no timestamp: the window assigns it), in its source scenario's language (padTurn pads it in that language). */
export interface DayPoolItem {
  user: string;
  assistant: string;
  lang: "es" | "en";
}

/**
 * The corpus turns a `mixed` day draws from. work = every exchange of a
 * session before its session_end, plus the session_end's own rendering
 * (C3/C4 task threads and their later sessions: the corpus's Jarvis-does-work
 * turns; it holds no tool output, and jme_turns stores only the final reply,
 * router.ts writeEpisodic); facts = standing and durable person_fact
 * renderings. Deduplicated, in corpus order.
 */
export interface DayPool {
  work: DayPoolItem[];
  facts: DayPoolItem[];
}

/**
 * The `day` window's seeded part: how many ordinary turns (run.ts
 * `--day-turns`), drawn from what (`--day-mix`; pool required for `mixed`),
 * and the tokens each seeded turn is padded to (`--day-turn-tokens`, see
 * padTurn; absent or 0 = no padding, the archived turns).
 */
export interface DaySpec {
  turns: number;
  mix: DayMix;
  pool?: DayPool;
  turnTokens?: number;
}

/**
 * Spanish mark or function word (the filler's Spanish templates all carry one,
 * its English ones none; pinned by a test). Used only for generator filler,
 * which does not carry its language; pool items carry their scenario's (audit
 * R2 W1: short Spanish replies such as "Anotado." read as English here).
 */
const SPANISH_RE = /[¿¡áéíóúñ]|\b(?:el|la|los|las|de|del|que|mi|es|un|una|para|por|con)\b/i;

/**
 * Pads one seeded turn to about `tokens` tokens of its rendered transcript
 * line (the speaker label the code builds + text, chars / 4, the bench's approximation)
 * with whole sentences of the corpus filler (FILLER_SPEC templates of the
 * turn's language and role, slots from its vocab, filler.ts `fill`): the
 * templates in a seeded order, each at most once per turn, a sentence the
 * turn already holds skipped, stopping where the next sentence would land
 * farther from the target than the turn already is. A turn already at or past
 * the target, or `tokens` 0, is returned unchanged. A Jarvis turn never grows
 * past CONSOLIDATOR_JARVIS_TURN_MAX_CHARS, where the transcript cuts it. The
 * filler never holds a probe needle (generate.ts asserts it), and
 * dayWindowExchanges re-checks.
 */
export function padTurn(text: string, role: "user" | "assistant", tokens: number, spec: FillerSpec, next: () => number, lang: "es" | "en"): string {
  const label = role === "user" ? "Fede: " : "Jarvis: ";
  const target = 4 * tokens;
  if (tokens <= 0 || !text || (label + text).length >= target) return text;
  const order = [...spec.templates[lang][role]];
  for (let i = order.length - 1; i > 0; i--) {
    const j = next() % (i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  let out = text;
  for (const tpl of order) {
    const len = (label + out).length;
    if (len >= target) break;
    const sentence = fill(tpl, spec.vocab[lang], next);
    if (out.includes(sentence)) continue;
    if (Math.abs(len + 1 + sentence.length - target) >= Math.abs(len - target)) break;
    if (role === "assistant" && out.length + 1 + sentence.length > CONSOLIDATOR_JARVIS_TURN_MAX_CHARS) break;
    out = `${out} ${sentence}`;
  }
  return out;
}

/** Builds the `mixed` pools from the corpus's scenarios (see DayPool). */
export function dayPool(scenarios: readonly Scenario[]): DayPool {
  const work = new Map<string, DayPoolItem>();
  const facts = new Map<string, DayPoolItem>();
  const add = (m: Map<string, DayPoolItem>, user: string, assistant: string, lang: "es" | "en") => {
    const key = `${user}\t${assistant}`;
    if ((user || assistant) && !m.has(key)) m.set(key, { user, assistant, lang });
  };
  for (const s of scenarios) {
    // A session's work ends at its session_end; later rows of the same session (C4's gap) are filler.
    const endT = new Map<string, number>();
    for (const e of s.events) if (e.kind === "session_end") endT.set(e.session, Math.max(e.t, endT.get(e.session) ?? -Infinity));
    for (const e of s.events) {
      if (e.kind === "exchange" && e.t < (endT.get(e.session) ?? -Infinity)) add(work, e.user, e.assistant, s.lang);
      else if (e.kind === "session_end") add(work, e.asUser, e.asAssistant, s.lang);
      else if (e.kind === "standing" || (e.kind === "person_fact" && e.durable)) add(facts, e.asUser, e.asAssistant, s.lang);
    }
  }
  return { work: [...work.values()], facts: [...facts.values()] };
}

/**
 * `mixed`: `size` exchanges over [fromT, toT): DAY_MIX_SHARES of pool items
 * (each pool read from a seeded start, consecutively, so a work session tends
 * to stay together, without replacement: a pool smaller than its share gives
 * each item once and the filler makes up the rest), the rest filler from the
 * generator, shuffled with the seed and timed like the filler (odd seconds,
 * evenly spread). Left out of both pools: items holding one of this
 * scenario's probe needles. Left out of the facts pool (other scenarios'
 * answer keys): a fact sharing a content token (wording.ts contentTokens)
 * with this scenario's probed events (those holding an expect or forbid
 * needle), so a day never states a rival value of a probed attribute
 * (C8-01's blood type against C8-01-sn's). Deterministic for a given seed and
 * pool; the pool's order is the corpus's (dayPool), so editing the corpus
 * moves the draws.
 */
function mixedDay(s: Scenario, spec: FillerSpec, seed: number, size: number, fromT: number, toT: number, pool: DayPool): SeededItem[] {
  const needles = s.probes.flatMap((p) => [...p.expect, ...p.forbid]);
  const clear = (x: DayPoolItem) => !needles.some((n) => contains(x.user, n) || contains(x.assistant, n));
  const probed = new Set<string>();
  for (const p of s.probes) {
    if (p.expect.length + p.forbid.length === 0) continue;
    for (const e of targetEvents(s.events, { expect: [...p.expect, ...p.forbid] }))
      for (const t of e.kind === "exchange" ? [e.user, e.assistant] : [e.asUser, e.asAssistant, "text" in e ? e.text : ""]) for (const tok of contentTokens(t)) probed.add(tok);
  }
  const unrelated = (x: DayPoolItem) => ![...contentTokens(`${x.user}\n${x.assistant}`)].some((tok) => probed.has(tok));
  const next = xorshift32(seed);
  const draw = (items: DayPoolItem[], share: number) => {
    const n = Math.min(items.length, Math.round(size * share));
    const start = n === 0 ? 0 : next() % items.length;
    return Array.from({ length: n }, (_, i) => items[(start + i) % items.length]);
  };
  const drawn = [...draw(pool.work.filter(clear), DAY_MIX_SHARES.work), ...draw(pool.facts.filter((x) => clear(x) && unrelated(x)), DAY_MIX_SHARES.facts)];
  const small = generateFiller(spec, { seed: (seed ^ 0x5bd1e995) >>> 0, size: size - drawn.length, fromT, toT });
  const all: Array<Omit<SeededItem, "t">> = [...drawn, ...small];
  for (let i = all.length - 1; i > 0; i--) {
    const j = next() % (i + 1);
    [all[i], all[j]] = [all[j], all[i]];
  }
  const span = toT - fromT;
  return all.map((x, k) => ({ t: fromT + 2 * Math.floor((k * span) / (2 * size)) + 1, user: x.user, assistant: x.assistant, ...(x.lang ? { lang: x.lang } : {}) }));
}

/** A seeded day exchange: pool items carry their language, generator filler does not (padTurn's caller detects it). */
type SeededItem = FillerItem & { lang?: "es" | "en" };

/**
 * `day` window, one consolidation night: `day.turns` / 2 ordinary exchanges
 * (default DAY_WINDOW_EXCHANGES, filler small talk; `mixed`: see mixedDay),
 * seed fixed per scenario and night, spread over the 24 h that night
 * consolidates, each turn padded to `day.turnTokens` (padTurn, its own seed:
 * the unpadded draws do not move), plus the scenario's filler items dated in
 * that window (not padded).
 * Throws when one holds a probe needle (expect or forbid): an ordinary turn
 * must not hand the extractor the answer.
 */
export function dayWindowExchanges(
  s: Scenario,
  spec: FillerSpec,
  night: number,
  filler: readonly FillerItem[],
  day: DaySpec = { turns: 2 * DAY_WINDOW_EXCHANGES, mix: "smalltalk" },
): FillerItem[] {
  const size = day.turns / 2;
  if (!Number.isInteger(size) || size < 0) throw new Error(`day window: turns must be a non-negative even integer, not ${day.turns}`);
  if (day.mix === "mixed" && !day.pool) throw new Error("day window: mix mixed needs the corpus pool (dayPool)");
  const turnTokens = day.turnTokens ?? 0;
  if (!Number.isInteger(turnTokens) || turnTokens < 0) throw new Error(`day window: turnTokens must be a non-negative integer, not ${day.turnTokens}`);
  const seed = (s.fillerSeed ^ 0x6a09e667 ^ Math.imul(night, 0x85ebca6b)) >>> 0;
  const fromT = night - 86_400;
  const toT = night - 30 * 60;
  const drawn: SeededItem[] = day.mix === "mixed" ? mixedDay(s, spec, seed, size, fromT, toT, day.pool!) : generateFiller(spec, { seed, size, fromT, toT });
  const pad = xorshift32((seed ^ 0x27d4eb2f) >>> 0);
  const seeded = drawn.map((x) => {
    if (turnTokens === 0) return { t: x.t, user: x.user, assistant: x.assistant };
    const lang = x.lang ?? (SPANISH_RE.test(`${x.user} ${x.assistant}`) ? "es" : "en");
    return { t: x.t, user: padTurn(x.user, "user", turnTokens, spec, pad, lang), assistant: padTurn(x.assistant, "assistant", turnTokens, spec, pad, lang) };
  });
  const out = [...seeded, ...filler.filter((f) => nextConsolidationT(f.t) === night)];
  const needles = s.probes.flatMap((p) => [...p.expect, ...p.forbid]);
  for (const x of out) {
    const hit = needles.find((n) => contains(x.user, n) || contains(x.assistant, n));
    if (hit !== undefined) throw new Error(`${s.id}: a day-window exchange holds the probe needle "${hit}"`);
  }
  return out;
}

/** Case- and accent-folded text (NFD, combining marks dropped), for the `expectEn` match only. */
export const foldAccents = (x: string): string => x.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * `caught`, one extracted fact against one probe: every `expect` needle (the
 * scorer's `contains`, unchanged), or else every `expectEn` needle, accents
 * and case folded on both sides. Without `expectEn` this is the `expect`
 * match alone, as before.
 */
export function factCatches(fact: string, p: Pick<Probe, "expect" | "expectEn">): boolean {
  if (p.expect.every((n) => contains(fact, n))) return true;
  const en = p.expectEn ?? [];
  return en.length > 0 && en.every((n) => foldAccents(fact).includes(foldAccents(n)));
}

/** The model consolidateAll asks for (jme.ts infer call, `model: HAIKU_MODEL_ID`). */
export const EXTRACTION_MODEL_ID = HAIKU_MODEL_ID;

/** Thrown before the model call that would exceed the cap; `calls` were made. */
export class ModelCallCapError extends Error {
  constructor(
    readonly calls: number,
    readonly max: number,
    readonly scenarioId: string,
  ) {
    super(`model call cap ${max} reached: ${calls} calls made, the next one (${scenarioId}) not made`);
    this.name = "ModelCallCapError";
  }
}

/** Counts the extracted leg's model calls (consolidateAll → infer, one per call) and refuses the one past `max` before it is made. */
export class ModelCallBudget {
  calls = 0;
  constructor(readonly max: number) {}
  take(scenarioId: string): void {
    if (this.calls + 1 > this.max) throw new ModelCallCapError(this.calls, this.max, scenarioId);
    this.calls++;
  }
}

/** Per scenario, what the real consolidator did (`extracted` leg). */
export interface ExtractionStat {
  scenarioId: string;
  class: string;
  fillerSize: number;
  /** Model calls made (with dryRun: the calls the run would make). */
  calls: number;
  /** jme_turns rows written through writeEpisodic: what the calls saw (at most CONSOLIDATOR_MAX_TURNS a night). */
  turns: number;
  /** A night's turns past CONSOLIDATOR_MAX_TURNS, the newest ones, not written: production leaves them for the next night, the bench (one call per stated night) drops them. */
  cutTurns: number;
  /** Facts consolidateAll inserted (factsInserted, summed over the calls); 0 with dryRun. */
  inserted: number;
  /** consolidateAll's other counts, summed over the calls (ConsolidateResult): facts the model returned, absorbed by a near-identical live fact, superseding one, refused by redaction. */
  consolidator: { extracted: number; skipped: number; superseded: number; dropped: number };
  /** Lexical, live at probe: every probe has an extracted row live at its time that holds all its expect needles (score.ts contains: folded substring) or all its expectEn needles (factCatches). */
  caught: boolean;
  /** Calls after which jme_turns still held turns: consolidateAll keeps a window it could not consume (empty / unparseable reply, failed upsert, a throw). */
  failedCalls: number;
  /** Every row the consolidator left in jme_facts, in insert order. */
  facts: ExtractedFact[];
}

/** One kept consolidator row: its text, category and lifetime on the corpus timeline. */
export interface ExtractedFact {
  text: string;
  category: string;
  /** The consolidation night (corpus seconds) that wrote it. */
  night: number;
  /** expires_at − ts as written (null = permanent). */
  ttlMs: number | null;
  /** night + ttlMs on the corpus timeline, seconds (null = permanent). */
  expiresAtT: number | null;
}

/** A jme_facts row the consolidator wrote, kept to be dated onto each probe's timeline. */
interface ExtractedRow {
  /** The consolidation night (corpus seconds) whose call wrote it. */
  night: number;
  sourceTask: string;
  factText: string;
  category: string;
  embedding: Buffer | null;
  confidence: number;
  /** expires_at − ts as written (null = permanent). */
  ttlMs: number | null;
}

/** Events whose exchange states a fact a perfect extractor would keep. */
const STATED_KINDS: ReadonlySet<CorpusEvent["kind"]> = new Set(["standing", "person_fact", "correction"]);

/**
 * Splits memory_search output into its items. Items are `${i + 1}. ${content}${relevance}`
 * joined by "\n" (`memorySearchTool.execute` in src/tools/builtin/memory.ts); a stored row may itself
 * hold a line starting with a number, so a boundary is `\n<k+1>. ` right after
 * the ` (relevance: x.xx)` suffix when the output carries one, else the next
 * `\n<k+1>. ` in sequence.
 */
export function splitMemorySearch(text: string): string[] {
  if (text === "No relevant memories found." || !text.startsWith("1. ")) return [];
  const anchored = / \(relevance: \d+\.\d{2}\)$/.test(text);
  const items: string[] = [];
  let start = 0;
  for (let k = 2; ; k++) {
    const boundary = anchored ? new RegExp(` \\(relevance: \\d+\\.\\d{2}\\)\\n(?=${k}\\. )`, "g") : new RegExp(`\\n(?=${k}\\. )`, "g");
    boundary.lastIndex = start;
    const m = boundary.exec(text);
    if (!m) break;
    const end = m.index + m[0].length - 1; // the "\n"
    items.push(text.slice(start, end));
    start = end + 1;
  }
  items.push(text.slice(start));
  return items;
}

/** `YYYY-MM-DD HH:MM:SS` UTC, the format SQLite's datetime('now') writes. */
export function sqliteUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/** The `conversations.content` an event becomes (null = nothing to store). */
export function exchangeContent(e: CorpusEvent): string | null {
  if (e.kind === "exchange") return `User: ${e.user}\nJarvis: ${e.assistant}`;
  if (!e.asUser && !e.asAssistant) return null;
  return `User: ${e.asUser}\nJarvis: ${e.asAssistant}`;
}

/** Ideal-extraction category: durable → stated preference (permanent), temporary → event. */
export function idealCategory(fact: PersonFactEvent): JmeFactCategory {
  return fact.durable ? "preference" : "event";
}

const RESET_TABLES = ["conversation_embeddings", "conversations", "jme_facts", "jme_facts_archive", "user_facts", "recall_audit", "jme_turns", "memory_tombstones"];

/**
 * Process-wide: the router module keeps hydrated threads in module state, so
 * a thread key must never repeat within one process, across adapters too.
 */
let probeSeq = 0;
let restarts = 0;

export class JarvisAdapter {
  private router: RouterApi = routerModule;
  readonly dbPath: string;
  readonly embeddings: boolean;
  readonly embedCache: EmbedCache;
  readonly switches: Switches;
  /** Calls to restart(), for tests. */
  restartCount = 0;
  /** Thread keys used, in order, for tests. */
  readonly threadKeys: string[] = [];
  /** `extracted` leg: one entry per scenario run. */
  readonly extractions: ExtractionStat[] = [];
  private readonly extraction: AdapterOptions["extraction"];

  constructor(
    dbPath: string,
    readonly leg: Leg,
    opts: AdapterOptions = {},
  ) {
    this.dbPath = assertScratchDbPath(dbPath);
    this.embeddings = opts.embeddings === true;
    this.embedCache = opts.embedCache ?? new EmbedCache();
    this.switches = resolveSwitches(opts.switches);
    if (leg === "extracted" && !opts.extraction) throw new Error("the extracted leg needs extraction: { budget, dryRun, window }");
    this.extraction = opts.extraction;
  }

  open(): void {
    // The P1 precedent lookup is shadow-only (logged, never injected): off.
    process.env.MEMORY_PRECEDENTS_MODE = "off";
    for (const [name, value] of Object.entries(this.switches)) process.env[name] = value;
    initDatabase(this.dbPath);
  }

  close(): void {
    closeDatabase();
  }

  /** Runs every probe of one scenario (each on its own re-ingested timeline). */
  async runScenario(s: Scenario, spec: FillerSpec): Promise<ProbeRun[]> {
    const filler = generateFiller(spec, { seed: s.fillerSeed, size: s.fillerSize, fromT: s.fillerFromT, toT: s.fillerToT });
    const runs: ProbeRun[] = [];
    const extracted = this.leg === "extracted" ? await this.extract(s, spec, filler) : [];
    for (const [probeIndex, probe] of s.probes.entries()) {
      const t0 = performance.now();
      const { written, primaryRows } = await this.ingest(s, filler, probe, extracted);
      const ingestMs = performance.now() - t0;
      const restarted = s.events.some((e) => e.kind === "restart" && e.t < probe.t);
      if (restarted) await this.restart();
      this.selfCheck();
      const threadKey = this.threadKeyFor(restarted);
      if (s.variant === "live") this.liveThread(threadKey, primaryRows);
      runs.push({
        scenarioId: s.id,
        class: s.class,
        fillerSize: s.fillerSize,
        probeIndex,
        probe,
        proactive: await this.proactive(probe, threadKey),
        asked: await this.asked(probe),
        ingestedRows: written,
        ingestMs,
        ...(s.gapRows !== undefined ? { gapRows: s.gapRows } : {}),
        ...(s.variant ? { variant: s.variant } : {}),
        ...(s.otherChannelRows !== undefined ? { otherChannelRows: s.otherChannelRows } : {}),
      });
    }
    return runs;
  }

  /**
   * After a restart the operator's own channel key, hydrated by the fresh
   * router; otherwise a key this process has never used (same base channel,
   * so hydration reads the same rows).
   */
  protected threadKeyFor(restarted: boolean): string {
    const key = restarted ? CHANNEL : `${CHANNEL}:p${++probeSeq}`;
    this.threadKeys.push(key);
    return key;
  }

  /**
   * C3 `live`: the process saw every exchange as it happened — an empty,
   * already-hydrated thread, then each primary row through the router's push
   * seam (scrub, poison filter, 15-row cap). Only the newest rows can survive
   * the cap, so the last 40 are pushed.
   */
  private liveThread(key: string, primaryRows: readonly string[]): void {
    this.router._testSeedThread(key, []);
    for (const content of primaryRows.slice(-40)) this.router._testPushToThread(key, content);
  }

  private resetStore(): void {
    const db = getDatabase();
    for (const table of RESET_TABLES) db.prepare(`DELETE FROM ${table}`).run();
    clearEssentialsCache();
    clearTombstoneCache();
  }

  /**
   * `extracted` leg, once per scenario: the stated-fact exchanges before the
   * last probe go to jme_turns as the router writes them (writeEpisodic, user
   * then Jarvis turn, owner channel), grouped by the consolidation night that
   * would first see them; with the `day` window each night's stated turns sit
   * among that night's ordinary exchanges (dayWindowExchanges), in timeline
   * order. A night writes its oldest CONSOLIDATOR_MAX_TURNS turns, the ones
   * consolidateAll reads (`ORDER BY ts ASC ... LIMIT 400`, stated turns not
   * privileged); the newer ones are counted in cutTurns and dropped, where
   * production would carry them to the next night. Per
   * night the turns are aged past the settle window and consolidateAll runs:
   * one model call. Returns the rows it left.
   */
  private async extract(s: Scenario, spec: FillerSpec, filler: readonly FillerItem[]): Promise<ExtractedRow[]> {
    const { budget, dryRun, window, day } = this.extraction!;
    const db = getDatabase();
    this.resetStore();
    const lastProbe = Math.max(...s.probes.map((p) => p.t));
    const nights = new Map<number, CorpusEvent[]>();
    for (const e of s.events) {
      if (!STATED_KINDS.has(e.kind) || e.t >= lastProbe || e.kind === "exchange" || (!e.asUser && !e.asAssistant)) continue;
      const night = nextConsolidationT(e.t);
      nights.set(night, [...(nights.get(night) ?? []), e]);
    }
    const stat: ExtractionStat = {
      scenarioId: s.id,
      class: s.class,
      fillerSize: s.fillerSize,
      calls: 0,
      turns: 0,
      cutTurns: 0,
      inserted: 0,
      consolidator: { extracted: 0, skipped: 0, superseded: 0, dropped: 0 },
      caught: false,
      failedCalls: 0,
      facts: [],
    };
    const rows: Array<ExtractedRow & { id: number }> = [];
    const turnCount = () => (db.prepare("SELECT COUNT(*) AS n FROM jme_turns").get() as { n: number }).n;
    for (const [night, events] of [...nights].sort((a, b) => a[0] - b[0])) {
      const taskId = `bench:${s.id}:n${night}`;
      const stated = events.map((e) => ({ t: e.t, user: e.kind === "exchange" ? "" : (e.asUser ?? ""), assistant: e.kind === "exchange" ? "" : (e.asAssistant ?? "") }));
      const ordinary = window === "day" ? dayWindowExchanges(s, spec, night, filler, day) : [];
      const turns = [...stated, ...ordinary]
        .sort((a, b) => a.t - b.t)
        .flatMap((x) => [...(x.user ? [{ role: "user" as const, content: x.user }] : []), ...(x.assistant ? [{ role: "jarvis" as const, content: x.assistant }] : [])]);
      // consolidateAll reads the oldest CONSOLIDATOR_MAX_TURNS (jme.ts `ORDER BY ts ASC, id ASC LIMIT ?`): write exactly those.
      const seen = turns.slice(0, CONSOLIDATOR_MAX_TURNS);
      for (const x of seen) writeEpisodic({ taskId, role: x.role, content: x.content, channel: CHANNEL });
      stat.turns += seen.length;
      stat.cutTurns += turns.length - seen.length;
      // writeEpisodic stamps Date.now(); consolidateAll reads only turns older than the settle window.
      db.prepare("UPDATE jme_turns SET ts = ts - ?").run(CONSOLIDATOR_MIN_TURN_AGE_MS + 60_000);
      budget.take(s.id);
      stat.calls++;
      if (dryRun) {
        db.prepare("DELETE FROM jme_turns").run();
        continue;
      }
      const lastId = (db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM jme_facts").get() as { id: number }).id;
      // The prompt's "today" is the night's date as the last probe sees it (each probe re-dates the rows to its own clock).
      const result = await consolidateAll({ today: new Date(Date.now() - (lastProbe - night) * 1000).toISOString().slice(0, 10) });
      stat.inserted += result.factsInserted;
      stat.consolidator.extracted += result.factsExtracted;
      stat.consolidator.skipped += result.factsSkipped;
      stat.consolidator.superseded += result.factsSuperseded;
      stat.consolidator.dropped += result.factsDropped;
      if (turnCount() > 0) stat.failedCalls++;
      const written = db
        .prepare("SELECT id, source_task, ts, fact_text, category, embedding, expires_at, confidence FROM jme_facts WHERE id > ? ORDER BY id")
        .all(lastId) as Array<{ id: number; source_task: string; ts: number; fact_text: string; category: string; embedding: Buffer | null; expires_at: number | null; confidence: number }>;
      for (const r of written)
        rows.push({ id: r.id, night, sourceTask: r.source_task, factText: r.fact_text, category: r.category, embedding: r.embedding, confidence: r.confidence, ttlMs: r.expires_at === null ? null : r.expires_at - r.ts });
    }
    const left = new Set((db.prepare("SELECT id FROM jme_facts").all() as Array<{ id: number }>).map((r) => r.id));
    const kept = rows.filter((r) => left.has(r.id));
    stat.facts = kept.map((r) => ({ text: r.factText, category: r.category, night: r.night, ttlMs: r.ttlMs, expiresAtT: r.ttlMs === null ? null : r.night + r.ttlMs / 1000 }));
    const liveAt = (r: ExtractedRow, t: number) => r.night < t && (r.ttlMs === null || r.night + r.ttlMs / 1000 > t);
    stat.caught = !dryRun && s.probes.every((p) => p.expect.length > 0 && kept.some((r) => liveAt(r, p.t) && factCatches(r.factText, p)));
    this.extractions.push(stat);
    return kept;
  }

  /** Clears the store and writes every item with t < probe.t, aged relative to now. */
  private async ingest(
    s: Scenario,
    filler: ReturnType<typeof generateFiller>,
    probe: Probe,
    extracted: readonly ExtractedRow[] = [],
  ): Promise<{ written: number; primaryRows: string[] }> {
    const db = getDatabase();
    this.resetStore();

    const nowMs = Date.now();
    const at = (t: number) => nowMs - (probe.t - t) * 1000;
    const rows: Array<{ t: number; content: string; secondary: boolean }> = [];
    for (const e of s.events) {
      const content = e.t < probe.t ? exchangeContent(e) : null;
      // retain() stores and embeds withholdForStore(scrubSecrets(content)) (`SqliteMemoryBackend.retain`,
      // src/memory/sqlite-backend.ts); this copy applies scrubSecrets only.
      if (content) rows.push({ t: e.t, content: scrubSecrets(content), secondary: e.channel === "secondary" });
    }
    for (const f of filler)
      if (f.t < probe.t) rows.push({ t: f.t, content: scrubSecrets(`User: ${f.user}\nJarvis: ${f.assistant}`), secondary: false });
    rows.sort((a, b) => a.t - b.t);

    const insert = db.prepare(
      "INSERT INTO conversations (bank, tags, content, trust_tier, source, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const tags = JSON.stringify(ROUTER_TAGS);
    const secondaryTags = JSON.stringify(SECONDARY_TAGS);
    const ids: number[] = [];
    db.transaction(() => {
      for (const r of rows) {
        const res = insert.run("mc-jarvis", r.secondary ? secondaryTags : tags, r.content, 2, "router", sqliteUtc(at(r.t)));
        ids.push(Number(res.lastInsertRowid));
      }
    })();
    if (this.embeddings) {
      // sqlite-backend.ts retain(): embed(clean) → INSERT OR REPLACE INTO conversation_embeddings.
      const store = db.prepare("INSERT OR REPLACE INTO conversation_embeddings (conversation_id, embedding) VALUES (?, ?)");
      for (const [i, r] of rows.entries()) {
        const vec = await this.embedCache.vector(r.content);
        if (vec) store.run(ids[i], serializeEmbedding(vec));
      }
    }
    let written = rows.length;

    if (this.leg === "ideal") {
      for (const [i, e] of s.events.entries()) {
        if (e.t >= probe.t) continue;
        if (e.kind === "person_fact" || e.kind === "correction") {
          const target = e.kind === "person_fact" ? e : s.events[e.targetEventIndex];
          if (target.kind !== "person_fact") throw new Error(`${s.id}: correction target is not a person_fact`);
          const category = idealCategory(target);
          const sourceTask = `bench:${s.id}:e${i}`;
          const eventMs = at(e.t);
          let status: string;
          if (e.kind === "correction" && !this.embeddings) {
            // The cosine decision upsertFact cannot take without vectors, taken
            // from the corpus: the correction replaces its target's live row,
            // at the nightly consolidation that would see it (qa R1 W4: dated
            // at the correction row itself, the tombstone could never silence it).
            const consolidatedMs = at(nextConsolidationT(e.t));
            const old = db
              .prepare("SELECT id, fact_text, confidence, expires_at FROM jme_facts WHERE source_task = ? AND (expires_at IS NULL OR expires_at > ?)")
              .get(`bench:${s.id}:e${e.targetEventIndex}`, consolidatedMs) as
              | { id: number; fact_text: string; confidence: number; expires_at: number | null }
              | undefined;
            if (!old) throw new Error(`${s.id}: correction target has no live jme_facts row`);
            const fact = { sourceTask, factText: redactForJme(e.text.trim()), category, confidence: IDEAL_CONFIDENCE };
            await supersedeCluster(fact, [{ id: old.id, factText: old.fact_text, confidence: old.confidence, permanent: old.expires_at === null }], consolidatedMs);
            status = "superseded";
          } else {
            status = await upsertFact({ sourceTask, factText: e.text, category, confidence: IDEAL_CONFIDENCE });
            assertUpsertStatus(s.id, e.kind, status, this.embeddings);
          }
          if (status === "skipped") continue; // a near-identical live fact absorbed it: no new row
          const ttl = target.durable ? factTtlMs(category, e.text, IDEAL_CONFIDENCE) : TEMPORARY_FACT_TTL_MS;
          db.prepare(
            "UPDATE jme_facts SET ts = ?, expires_at = ? WHERE id = (SELECT MAX(id) FROM jme_facts WHERE source_task = ?)",
          ).run(eventMs, ttl === null ? null : eventMs + ttl, sourceTask);
          written++;
        } else if (e.kind === "standing") {
          await userFactSetTool.execute({ category: "preferences", key: `standing_${s.base}_${i}`, value: e.text });
          written++;
        }
      }
      // The nightly jme-consolidate cron's prune (rituals/scheduler.ts), run once the timeline is in.
      pruneExpiredFacts();
    } else if (this.leg === "extracted") {
      // The consolidator's own rows, dated at the night that wrote them; their TTL kept.
      const insert = db.prepare(
        "INSERT INTO jme_facts (source_task, ts, fact_text, category, embedding, expires_at, confidence) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (const r of extracted) {
        if (r.night >= probe.t) continue;
        const ts = at(r.night);
        insert.run(r.sourceTask, ts, r.factText, r.category, r.embedding, r.ttlMs === null ? null : ts + r.ttlMs, r.confidence);
        written++;
      }
      pruneExpiredFacts();
    }
    return { written, primaryRows: rows.filter((r) => !r.secondary).map((r) => r.content) };
  }

  /** Process restart: new db connection on the same file, fresh router module, caches and backend. */
  protected async restart(): Promise<void> {
    this.restartCount++;
    closeDatabase();
    initDatabase(this.dbPath);
    resetMemoryService();
    clearEssentialsCache();
    clearEmbeddingCache();
    this.router = (await import(`${ROUTER_URL}?restart=${++restarts}`)) as RouterApi;
  }

  /** The rows went in through the real table: its FTS trigger indexed them. */
  private selfCheck(): void {
    const db = getDatabase();
    const first = db.prepare("SELECT content FROM conversations ORDER BY id LIMIT 1").get() as { content: string } | undefined;
    if (!first) return;
    const word = first.content.match(/\p{L}{5,}/u)?.[0];
    if (!word) return;
    const n = db
      .prepare("SELECT COUNT(*) AS n FROM conversations_fts WHERE conversations_fts MATCH ?")
      .get(`"${word}"`) as { n: number };
    if (n.n < 1) throw new Error(`FTS self-check failed: no match for "${word}"`);
  }

  private async proactive(probe: Probe, threadKey: string): Promise<SurfaceResult> {
    const t0 = performance.now();
    const components: SurfaceComponent[] = [];

    // `MessageRouter.submitInboundTask` (src/messaging/router.ts) — prior turns, then the current message.
    const turns = this.router._testThreadTurns(threadKey);
    const history = [...turns, { role: "user" as const, content: probe.text }];
    // `turnLines` (src/lib/turn-text.ts), the lines of the single-prompt runners, after `turnTagNote`, the line that explains their times; the probe's own line is not part of the thread.
    const turnItems = turnLines(history).slice(0, -1);
    const tagNote = turnTagNote(history);
    components.push({ name: "thread", queryDriven: false, kind: "thread", text: (tagNote && `${tagNote}\n\n`) + turnItems.join("\n"), items: turnItems });

    // `buildPrecedentBlock` in `buildFastRunnerMessages` (src/runners/fast-runner-messages.ts) — only when there is a prior turn.
    const precedent = history.length > 1 ? buildPrecedentBlock(history) : "";
    if (precedent) components.push({ name: "precedent", queryDriven: false, kind: "ambient", text: precedent, items: [precedent] });

    // `getEssentialFacts` in `buildFastRunnerMessages` (src/runners/fast-runner-messages.ts) — only when there is no prior turn (cache cleared per probe: days pass between probes, TTL is 5 min).
    clearEssentialsCache();
    const essentials = history.length > 1 ? "" : getEssentialFacts("mc-jarvis");
    if (essentials) {
      components.push({ name: "essentials", queryDriven: false, kind: "ambient", text: essentials, items: essentials.split(/\n• /).slice(1) });
    }

    // `MessageRouter.submitInboundTask` (src/messaging/router.ts): the profile and relevant-facts blocks and
    // `enrichContext`, then the prompt budget (`buildJarvisSystemPrompt`).
    const profile = formatStableUserFactsBlock() + formatProjectsBlock();
    const relevant = formatRelevantUserFactsBlock(probe.text);
    const { contextBlock } = await enrichContext(probe.text, CHANNEL);
    const kept = promptBudget(profile, relevant, contextBlock);
    if (profile && kept.profile)
      components.push({ name: "profile", queryDriven: false, kind: "ambient", text: profile, items: factLines(profile) });
    if (relevant && kept.relevant)
      components.push({ name: "relevant_facts", queryDriven: true, kind: "recall", text: relevant, items: factLines(relevant) });
    if (kept.enrichment) components.push(...enrichmentComponents(contextBlock));
    // router.ts handleInbound: the session tail notes join the variable tail (outside the budget loop).
    const openWork = this.router._testOpenWorkBlock(threadKey);
    if (openWork.injected)
      components.push({ name: "open_work", queryDriven: false, kind: "ambient", text: openWork.injected, items: openWork.items });
    const dropped = [
      ...(profile && !kept.profile ? ["profile"] : []),
      ...(relevant && !kept.relevant ? ["relevant_facts"] : []),
      ...(contextBlock.trim() && !kept.enrichment ? enrichmentComponents(contextBlock).map((c) => c.name) : []),
    ];

    // The JME recall block of `buildFastRunnerMessages` (src/runners/fast-runner-messages.ts).
    const recallQuery = jmeRecallQuery(probe.text.slice(0, JME_QUERY_MAX_CHARS));
    const facts = recallQuery === null ? [] : orderForInjection(await queryMemory(recallQuery, { k: 8, minScore: 0.25 }));
    if (facts.length > 0) {
      const lines = facts.map((f, i) => `${i + 1}. ${mexDayTag(f.ts)}[${f.category}] ${f.factText}`);
      const factsText = lines.join("\n");
      const block =
        factsText.length / 4 <= JME_INJECTION_BUDGET_TOKENS ? factsText : factsText.slice(0, JME_INJECTION_BUDGET_TOKENS * 4);
      components.push({ name: "jme", queryDriven: true, kind: "recall", cap: CAPS.jme, text: JME_HEADER + block, items: lines });
    }

    return { measurable: true, components, ms: performance.now() - t0, ...(dropped.length ? { dropped } : {}) };
  }

  private async asked(probe: Probe): Promise<SurfaceResult> {
    const t0 = performance.now();
    const searchText = await memorySearchTool.execute({ query: probe.text, bank: "jarvis" });
    const searchItems = splitMemorySearch(searchText);
    const jme = await queryMemory(probe.text, { k: 8, minScore: 0.25 });
    const jmeItems = jme.map((f) => `[${f.category}] ${f.factText}`);
    return {
      measurable: true,
      components: [
        { name: "memory_search", queryDriven: true, kind: "recall", cap: CAPS.memory_search, text: searchText, items: searchItems },
        { name: "jme_query", queryDriven: true, kind: "recall", cap: CAPS.jme_query, text: jmeItems.join("\n"), items: jmeItems },
      ],
      ms: performance.now() - t0,
    };
  }
}

/**
 * Which of the three system-prompt blocks survive the production budget loop
 * (system-prompt.ts buildJarvisSystemPrompt: P4 relevant facts + enrichment first,
 * then P3, then P2 whose last entry is the profile). Called as is, with the
 * smallest tool scope (CORE_TOOLS, fewest P3 sections — the optimistic case)
 * and the owner-channel flag the operator's chat carries.
 */
export function promptBudget(profile: string, relevant: string, enrichment: string): { profile: boolean; relevant: boolean; enrichment: boolean } {
  const { stable, variable } = routerModule.buildJarvisSystemPrompt([...CORE_TOOLS], profile, relevant, enrichment, null, true);
  return {
    profile: !profile || stable.includes(profile),
    relevant: !relevant || variable.includes(relevant),
    enrichment: !enrichment || variable.includes(enrichment),
  };
}

/** upsertFact outcomes the harness accepts; anything else is a harness or corpus fault. */
export function assertUpsertStatus(id: string, kind: "person_fact" | "correction", status: string, embeddings: boolean): void {
  const ok =
    status === "inserted" ||
    // With vectors, JME dedup may absorb (skip) or supersede a correction; without, it always plain-inserts.
    (embeddings && kind === "correction" && (status === "superseded" || status === "skipped"));
  if (!ok) throw new Error(`${id}: upsertFact returned ${status} for a ${kind}${embeddings ? "" : " (embeddings off: only inserted is possible)"}`);
}

function factLines(block: string): string[] {
  return block.split("\n").filter((l) => l.startsWith("- **"));
}

/** Memory sections are query-driven recalls; skills / tool hints / reminders are not memory. */
export function enrichmentComponents(contextBlock: string): SurfaceComponent[] {
  const sections = contextBlock.trim() ? contextBlock.trim().split(/\n\n(?=## )/) : [];
  const out: SurfaceComponent[] = [];
  const other: string[] = [];
  for (const section of sections) {
    const m = MEMORY_SECTION_RE.exec(section);
    if (!m) {
      other.push(section);
      continue;
    }
    const body = section.slice(section.indexOf("\n") + 1);
    const name = `enrichment:${m[1]}`;
    out.push({
      name,
      queryDriven: true,
      kind: "recall",
      ...(CAPS[name] !== undefined ? { cap: CAPS[name] } : {}),
      text: section,
      items: body.split(/\n(?=- )/).filter((x) => x.startsWith("- ")),
    });
  }
  if (other.length) out.push({ name: "enrichment:other", queryDriven: false, kind: "ambient", text: other.join("\n\n"), items: other });
  return out;
}

/** A fresh scratch db path under os.tmpdir() (caller creates the directory). */
export function scratchDbPath(dir: string): string {
  return join(dir, "continuity-bench.db");
}
