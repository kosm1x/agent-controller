---
name: eval-gate
description: Run the model-swap eval gate before shipping any model-id, system-prompt or tool-description change, and act on its verdict. Use whenever a diff touches a model id, a prompt module, or a tool's description/schema text.
---

# Eval gate

A model-id, system-prompt or tool-description change does not ship on a FAIL. Background and limits are in the header comment of `scripts/eval-gate.ts` and `docs/CLAUDE-REFERENCE.md` (Development section).

## Where it can run

Only on the VPS: the gate reads the live service's environment from `/proc/<pid>` and scores against a snapshot of `data/mc.db`. In a cloud session even the dry run fails (`Cannot open database because the directory does not exist`). There, finish the change and write "eval:gate owed (VPS, operator-run)" in the PR description and the ROADMAP session log row, so nobody merges it as gated.

## Steps (VPS)

1. Confirm the change is in scope: `git diff` touches a model id (`src/inference/`, env defaults), a prompt (`prompt_modules`, system-prompt builders) or a tool description / Zod `.describe()` text. Refactors that leave those strings byte-identical do not need the gate; say which strings you compared.
2. Free check first: `npm run eval:gate` (dry). Exit 3 is expected; it only proves the harness loads.
3. Real run, which spends money (about $15 to $19 at list prices, ~25 minutes): `npm run eval:gate -- --run`. Do not run it in a loop or in parallel.
4. Read the exit code and act on it as described below.

## Exit codes of a real run

**`0` PASS**: no regression on the shared cases, meaning those with a stored per-case reference, the same definition, and active today. Both sides are scored with the scorer's formula and today's weights: the candidate's composite on those cases ≥ the references' composite on the same cases − epsilon, and the scope_prompt subscore ≥ its reference − the prompt epsilon (10). Cases without a reference, or whose definition changed, are scored and listed, never judged, so a newly rated or mined case cannot fail the run. Record the shared-case score, the reference score and the shared / new counts in the PR / status row. When the run prints that the baseline gained references, `src/tuning/eval-baseline.json` changed: commit it.

**`1` FAIL**: do not ship. Report the shared-case score, the reference score and which shared cases flipped; the fix goes back to an implementer. A FAIL writes nothing. Exit `1` with a stack trace and no score line is a harness error instead (a throw while snapshotting the DB happens outside the script's catch), not a FAIL.

**`2` error, not a verdict**: fix the harness problem and rerun; never report it as a pass. Each refusal names its own fix.

- Before any spend:
  - an unknown flag, a value flag without `=value` (`--probe-rounds 3`), or the retired `--probe-system` flag;
  - a baseline that is missing, unreadable, captured under another `scoringVersion`, or without its tool_selection population ids;
  - a baseline that holds no per-case references yet (it needs the operator's first capture);
  - an append onto an unreadable, malformed or other-scoring baseline file;
  - a case the baseline probed is now excluded: scoping or the registry moved the scored population, so fix it or re-capture (checked with a free mock pass, and again after the run);
  - too few cases shared between the references and today's population (re-checked after the run);
  - a problem with the local definition key (`data/eval-gate/definition-key`): missing, unreadable or malformed while the baseline was made with a key; not the key the references were made with; open to group or others; a failed create; or a path that is not git-ignored.
- After the run:
  - any tool_selection probe or scope_prompt call errored. This is an inference problem, not a regression: rerun when healthy. A capture writes nothing;
  - a capture (`--update-baseline` or `--reset-baseline`) probed no tool_selection case or fewer than half the active ones (nothing written);
  - no cases, or an error inside the run.

**`4` experiment run** (`--cases-file` / a non-default `--probe-rounds`): scored, no verdict, baseline untouched. These flags refuse `--update-baseline` and `--reset-baseline`.

## References are the operator's

- Only the operator captures or rebuilds references, on a tree whose model-visible text equals the live build; both are paid. `--run --update-baseline` adds references for cases that have none and never overwrites an unchanged one (a case whose definition changed is re-referenced); `--run --reset-baseline` rebuilds all of them.
- A default compare that PASSes (no epsilon flag, not an experiment) also adds references for its new cases from the same run; commit the file. A FAIL, an exit 2, an experiment or an epsilon flag writes nothing.
- Never pass a capture flag to make a FAIL go away, and never widen `--epsilon` to get a PASS.
- The local definition key is never committed, printed or pasted anywhere. When a refusal says to copy it from another checkout, copy the file (mode 600), never its contents.

## Know what a PASS proves

A PASS rules out a gross tool-adherence collapse, not a subtle single-tool regression. Say that when you report it.

- Only the `tool_selection` cases move on a model swap (the scope and classification cases are deterministic). Quote the `tool_selection` counts the run prints (probed, excluded, unreachable slots) rather than remembered numbers.
- Only expected tools offered to the probe are scored; a case with none offered is excluded, so a falling probed count is a finding in itself.
- Scope accuracy currently rests on the hand-written cases only (the mined scope cases are inactive).
- New and removed cases since the baseline are printed as counts and are not an error.
- Nightly `tune_runs` scores are not comparable across the 2026-10-04 scoring change.
