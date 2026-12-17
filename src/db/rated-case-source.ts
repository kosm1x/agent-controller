/**
 * The task a rated eval case (`mined_test_cases.source = 'flywheel'`) came
 * from, from its case id and origin field. One rule for both readers: the
 * paid check's context rebuild (src/tuning/probe-context.ts) and the
 * retention sweeps (src/db/retention.ts), which keep the rows that rebuild
 * reads while the case is active. No imports, so either side can load it.
 */

const AUTO_RATED_CASE_PREFIX = "flywheel-auto-";
const AUTO_RATED_ORIGIN_PREFIX = "flywheel:excelente:";
const HAND_RATED_ORIGIN_PREFIX = "flywheel:task:";

/**
 * - hand-made from a task (`mined_from` = `flywheel:task:<taskId>`): that id;
 * - automatic (`flywheel-auto-<taskId>`, `mined_from` NULL or
 *   `flywheel:excelente:…`): the id in the case id;
 * - anything else, or an empty id: null.
 * Prefixes match exactly, letter case included.
 */
export function ratedCaseTaskId(
  caseId: string,
  minedFrom: string | null,
): string | null {
  if (minedFrom?.startsWith(HAND_RATED_ORIGIN_PREFIX)) {
    return minedFrom.slice(HAND_RATED_ORIGIN_PREFIX.length) || null;
  }
  const automatic =
    minedFrom === null || minedFrom.startsWith(AUTO_RATED_ORIGIN_PREFIX);
  if (automatic && caseId.startsWith(AUTO_RATED_CASE_PREFIX)) {
    return caseId.slice(AUTO_RATED_CASE_PREFIX.length) || null;
  }
  return null;
}
