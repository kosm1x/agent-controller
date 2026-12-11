/**
 * v7.7 Spine 3 Phase 2 — S5 skill_save lifecycle.
 *
 * `skillSave(...)` is the operator-facing entry point for writing a new
 * skill version. Flow:
 *
 *   1. Run critic gate (`runSkillCritic`) on the parsed frontmatter + body.
 *   2. On `verdict='pass'`: write a `skill_versions` row + update the
 *      parent `skills` row's metadata via `pointSkillAtVersion`.
 *   3. On `verdict='fail'`: return `{ok:false, kind:'critic_failed', critique}`
 *      WITHOUT writing. Caller decides whether to revise + retry.
 *   4. Operator override path (`forceOperatorOverride: true`): write the
 *      row anyway with `critic_verdict='fail_returned_anyway'`. The
 *      `created_by` stays under the caller's value (default 'operator'):
 *      the Phase 1 schema CHECK on `skill_versions.created_by` does not
 *      include 'operator-override' (see comment in the override block
 *      below + queue item S5-P2-I1). `'fail_returned_anyway'` is
 *      unreachable except via this override path, so the verdict alone
 *      is the unambiguous marker visible in `mc-ctl skill-health`.
 *   5. Drift on existing (skill_id, version) returns `{ok:false, kind:'drift'}`
 *      — operator must bump version to register new body.
 *
 * Anti-mission compliance: this function GATES authoring; it does not
 * author. The caller provides frontmatter + body; the critic grades; the
 * lifecycle persists.
 *
 * No retry loop here. Spec §8's "3 producer revisions max" refers to a
 * producer agent revising in response to critique. Phase 2's lifecycle
 * just returns the critique to the caller; a Phase 4+ producer-agent
 * helper may wrap this in a retry loop.
 */

import { getDatabase } from "../db/index.js";
import { createLogger } from "../lib/logger.js";
import {
  runSkillCritic,
  SkillCriticOptions,
  SkillCriticResult,
} from "./critic.js";
import { embedAndStoreSkill } from "./embedding.js";
import type { ParsedSkillFile } from "./frontmatter.js";
import {
  compareSemver,
  CreatedBy,
  CriticVerdictColumn,
  currentSkillVersion,
  ensureSkillRow,
  pointSkillAtVersion,
  recordVersion,
} from "./storage.js";
import { errMsg } from "../lib/err-msg.js";

const log = createLogger("skills:lifecycle");

export interface SkillSaveOptions {
  /**
   * Who is writing this skill. Drives `skill_versions.created_by`.
   * Default 'operator'. `skillRevise` defaults it to `refiner`, and the
   * note tool's SKILL.md registration (`registerSkillFile`) passes
   * `refiner`; no production caller passes `discovery`.
   */
  createdBy?: Exclude<CreatedBy, "boot-scan">;

  /**
   * Operator override: write the version row even if the critic says
   * fail (or errors). The row's `critic_verdict` is stamped
   * 'fail_returned_anyway'; `created_by` stays under the caller's
   * value (default 'operator'). The verdict alone is the unambiguous
   * override marker — see the comment near the override block in
   * `skillSave` for the Phase 1 schema-CHECK reason.
   *
   * Pre-V8.3 perimeter: this is the only override path. Operator-only.
   */
  forceOperatorOverride?: boolean;

  /**
   * Body path in jarvis_files (`skills/<name>/SKILL.md`). Recorded on
   * the parent `skills` row's body_path column on initial insert. Null
   * for in-memory / discovery-extracted submissions that have no file.
   */
  bodyPath?: string | null;

  /** Critic invocation options forwarded to `runSkillCritic`. */
  critic?: SkillCriticOptions;
}

export type SkillSaveResult =
  | {
      ok: true;
      skillId: string;
      versionId: number;
      criticVerdict: CriticVerdictColumn;
      critique: string;
      critic: SkillCriticResult;
    }
  | {
      ok: false;
      kind:
        | "critic_failed"
        | "critic_error"
        | "drift"
        | "unchanged"
        | "version_not_higher";
      critique: string;
      /** Present on `drift`. The first 8 chars of the existing body sha. */
      existingShaPrefix?: string;
      /**
       * Present on `critic_failed` / `critic_error`. The raw critic
       * result so the caller can inspect cost/latency/error flags.
       */
      critic?: SkillCriticResult;
    };

/**
 * Save a skill version. See module-level comment for full flow.
 */
export async function skillSave(
  parsed: ParsedSkillFile,
  options: SkillSaveOptions = {},
): Promise<SkillSaveResult> {
  // Versions only move up (DB trigger `skills_version_monotonic`). Refuse a
  // lower version before the paid critic call; an equal version falls
  // through to the unchanged/drift outcomes below.
  const { name, version } = parsed.frontmatter;
  const current = currentSkillVersion(name);
  if (current !== null && compareSemver(version, current) < 0) {
    return {
      ok: false,
      kind: "version_not_higher",
      critique: `version ${version} is lower than the current version ${current} of "${name}". Use a version higher than ${current}.`,
    };
  }

  const critic = await runSkillCritic(parsed, options.critic ?? {});

  // Infrastructure failures are distinct from content failures. Caller
  // may choose to retry; lifecycle treats them as non-write events.
  if (critic.error) {
    if (!options.forceOperatorOverride) {
      return {
        ok: false,
        kind: "critic_error",
        critique: critic.critique,
        critic,
      };
    }
    // Override on critic_error: still write, but record critic_verdict
    // as 'fail_returned_anyway' (we don't know the verdict; assume worst).
  } else if (critic.verdict === "fail" && !options.forceOperatorOverride) {
    return {
      ok: false,
      kind: "critic_failed",
      critique: critic.critique,
      critic,
    };
  }

  const skillId = ensureSkillRow(parsed.frontmatter, options.bodyPath ?? null);

  // Operator-override marker is carried via critic_verdict, NOT created_by.
  // The Phase 1 schema CHECK constraint on `skill_versions.created_by` lacks
  // an 'operator-override' value, and SQLite can't add it without destructive
  // table re-create (forbidden without operator approval). Since
  // 'fail_returned_anyway' is unreachable except via override, the signal is
  // unambiguous. Tracked as S5-P2-I1 for v8.0 schema-reset cleanup.
  const isOverride =
    options.forceOperatorOverride &&
    (critic.verdict === "fail" || critic.error);
  const createdBy: CreatedBy = options.createdBy ?? "operator";
  const criticVerdict: CriticVerdictColumn = isOverride
    ? "fail_returned_anyway"
    : "pass";
  const criticCritique = critic.critique || null;

  // Record + point atomically: a higher version registered by a concurrent
  // writer during the critic call makes the pointer move fail the
  // `skills_version_monotonic` trigger, and the version row rolls back with it.
  let outcome: ReturnType<typeof recordVersion>;
  try {
    outcome = getDatabase().transaction(() => {
      const recorded = recordVersion({
        skillId,
        fm: parsed.frontmatter,
        body: parsed.body,
        createdBy,
        criticVerdict,
        criticCritique,
      });
      if (recorded.kind === "inserted") {
        pointSkillAtVersion(skillId, parsed.frontmatter, recorded.versionId);
        // Operator ruling 2026-12-05: a saved version switches a switched-off
        // skill back on with fresh use and success counts.
        getDatabase()
          .prepare(
            "UPDATE skills SET active = 1, use_count = 0, success_count = 0 WHERE skill_id = ? AND active = 0",
          )
          .run(skillId);
      }
      return recorded;
    })();
  } catch (err) {
    if (!errMsg(err).includes("SKILL_VERSION_NOT_HIGHER")) throw err;
    const now = currentSkillVersion(name);
    return {
      ok: false,
      kind: "version_not_higher",
      critique: `a higher version of "${name}" (${now}) was registered meanwhile. Use a version higher than ${now}.`,
    };
  }

  if (outcome.kind === "drift") {
    return {
      ok: false,
      kind: "drift",
      critique: `body_sha256 drift on version ${parsed.frontmatter.version}: existing ${outcome.existingSha.slice(0, 8)}…. Bump frontmatter \`version\` to register the new body.`,
      existingShaPrefix: outcome.existingSha.slice(0, 8),
      critic,
    };
  }

  if (outcome.kind === "unchanged") {
    return {
      ok: false,
      kind: "unchanged",
      critique:
        "skill version already registered with identical body; no write performed.",
      critic,
    };
  }

  // v7.7 Spine 3 Phase 3: re-embed the description on every accepted
  // save. Best-effort — embed() returns null on API failure; the row
  // stays unembedded until the next `mc-ctl skills backfill-embeddings`
  // run or the next save with a working embedder. Anti-mission compliant:
  // uses operator-supplied description, does NOT synthesize content.
  // R1-W2 fold: log the null-return case at info level so an operator
  // reading `mc-ctl skill-health` later can distinguish "never embedded
  // by design" (operator opt-out) from "every save coincidentally hit
  // an outage" (operator-actionable).
  try {
    const embedded = await embedAndStoreSkill(skillId, parsed.frontmatter);
    if (!embedded) {
      log.info(
        { skillId, name: parsed.frontmatter.name },
        "embedding skipped (embed returned null — check EMBEDDING_KEY/EMBEDDING_PROVIDER)",
      );
    }
  } catch (err) {
    // Defensive — embedAndStoreSkill swallows network errors already,
    // but any throw must not flip an accepted save into a failure.
    log.warn(
      { err: errMsg(err) },
      "embedding update failed (non-fatal)",
    );
  }

  return {
    ok: true,
    skillId,
    versionId: outcome.versionId,
    criticVerdict,
    critique: critic.critique,
    critic,
  };
}

/**
 * Revise an existing skill. Same flow as `skillSave` semantically — the
 * caller produces a new `(frontmatter, body)` pair (typically with a
 * bumped `version`) and we re-run the critic + persist. Provided as a
 * separate named function so call sites are explicit about intent;
 * spec §7 lists `skill_save` and `skill_revise` as distinct surfaces.
 *
 * `createdBy` defaults to 'refiner' for revisions vs 'operator' for saves.
 */
export async function skillRevise(
  parsed: ParsedSkillFile,
  options: SkillSaveOptions = {},
): Promise<SkillSaveResult> {
  return skillSave(parsed, {
    ...options,
    createdBy: options.createdBy ?? "refiner",
  });
}
