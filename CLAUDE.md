# CLAUDE.md

This file holds the rules. The full text per section (mechanism, history, recipes) is in `docs/CLAUDE-REFERENCE.md`; read the matching section before working in an area.

Start every session by reading `docs/ROADMAP.md` (one page: Beta tests, active bets, session log) and end it by adding a Session log row there (skill `session-close`).

## Quick Context

Unified AI agent orchestrator ("Jarvis"). Routes tasks by complexity to 5 runner types (fast, nanoclaw, heavy, swarm, a2a). Single TypeScript process, Hono HTTP, SQLite.

Loop vocabulary (V9 W5): Prompt = the instruction text; Context = what the model sees (KB, scope, memory); Harness = tools, gates, ledger, sandbox around the call; Loop = plan/execute/verify/retry across calls. The harness and loop are the lever, not the model weights: when a result is wrong, look for the layer to fix before reaching for a model swap.

## Claude Code model roles (this CLI, not Jarvis)

`.claude/settings.json` runs the main session on Fable and every subagent on Opus (`CLAUDE_CODE_SUBAGENT_MODEL` + `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`, which overrides agent `model:` pins and the per-call `model` parameter). These rules are repeated here because cloud sessions do not get the user-level files. Jarvis's own model routing (`src/inference/claude-sdk.ts`, Prometheus tiers) is unrelated; do not touch it for this.

- The main session (Fable) plans, writes self-contained briefs, dispatches them and judges the results. It does not write production code or tests itself.
- Subagents (Opus) do everything else: implementation, tests, typecheck and test runs, fixing failures, audits. A brief gives the goal, the files, the invariants from this file that apply, and the done-check (`npm run typecheck` plus vitest scoped to the changed test files).
- The audit goes to a different Opus subagent from the one that wrote the change. The main session decides what ships from the findings; a fix goes back to an Opus subagent.
- Override for one session: `claude --model <alias>` or `/model`.

## Development

```bash
npm run typecheck    # tsc --noEmit, zero errors
npm run dev          # tsx watch (hot reload)
npm run build        # tsc → dist/
npm run tune:baseline:dry  # free eval (scope + classification)
npm run tune:run:dry       # mock overnight loop (3 experiments)
npm run eval:gate -- --run # model-swap gate: score vs per-case references (about $15 to $19 at list prices, ~25 min)
```

- Before reporting completion, run `npm run typecheck` and the scoped tests for what you changed (command under Testing). `npm test` is the full suite: leave it to the pre-commit hook and CI, because it runs the VPS out of memory.
- Before any model-id, system-prompt or tool-description change ships, run `npm run eval:gate -- --run`, and do not ship on a FAIL (exit 1). Steps and exit codes: skill `eval-gate`.
- **Lint gate (CI only, operator ruling 2026-12-19)**: the `lint` job runs three typed rules against forgotten waits (`no-floating-promises`, `no-misused-promises`, `await-thenable`) over `src` and `scripts`, with no baseline, so one finding fails the run. Mark a deliberate fire-and-forget with `void`; an exemption is one `eslint-disable-next-line <rule> -- <reason>` (no reason fails the run). The linter's two packages live in `lint/` with their own lockfile and are never installed on this host (`lint/node_modules` must not exist in the checkout). The full rule set is not adopted. The operator places `lint/eslint.config.mjs`: an agent session hands over the new text and does not write the file.
- Jarvis's `git_commit` / `jarvis_dev action=pr` commit with `--no-verify` on `jarvis/*` branches by design, because CI gates them. Do not "fix" this back.

## Invariants

| Invariant | Rule |
| --- | --- |
| Inference | Claude Agent SDK is primary when `INFERENCE_PRIMARY_PROVIDER=claude-sdk`; OpenAI-compat when `=openai`. `INFERENCE_SDK_LASTLINE_ENABLED=true` arms the `fallback` provider as a loud last line, only after both SDK legs fail (journal line, `inference.lastline` trace, real model in the ledger; never on budget, abort or refusal, or after a side-effecting tool; pinned by `onlyProvider` so it cannot leak silently). Runners spawn via `spawnSandbox()` (`SANDBOX_BACKEND`); never bypass that seam in a runner. |
| Deps | The two Anthropic SDKs are exact-pinned (no caret); `@alibaba-group/opensandbox` is exact-pinned at 0.1.11. Do not add deps without discussion. |
| Schema | New column adds/drops go in the append-only `SCHEMA_MIGRATIONS` list, never as bare ALTER probes in the init body: `deploy.sh` aborts on an unexpected schema signature (`MC_SKIP_MIGRATION_GATE=1` overrides). |
| Budget | `budgetEnabled`/`budgetEnforce` default false; limits never block or throttle a dispatch, so do not describe them as "binding". Operator ruling 2026-07-13: hard-cap enforcement is closed; do not propose arming it. |
| Ritual failures | A new ritual/cron with its own catch calls `recordRitualFailure(id, err, phase)` so its death isn't silent. |
| Cron | Schedule through `scheduleCron(id, expr, fn, opts)` from `src/lib/cron.ts`, never `cron.schedule` directly. `cron.validate` is fine to call directly. |
| Delivered text | Every LLM-derived send passes `sanitizeDeliverable` at the router seams. Do not route LLM text through `raw` or add a send path that bypasses the filter. Extend it with a corpus-replay fixture, never with a wider regex alone. |
| Sticky scope | A reply that asks the user to activate a tool (`detectScopeMiss`) is never delivered. Do not add prompt text that tells the model to ask the user for a keyword. Extend the detector only with a corpus-replay fixture. |
| Provenance | `src/lib/v8-4/numbers.ts` is the one claim detector. Evidence is the `EVIDENCE_TOOL_RE` allow-list, never `readOnlyHint`. A new read tool that produces figures by observing the world goes in `EVIDENCE_TOOL_RE`; a tool that reads back the agent's own stored text (`ritual_read`, `memory_search`) is not evidence and stays out. A new write/create tool adds its key to `writeTargetKeys`/`createdKeys` in `registry.ts` and is gated with `checkArtifactProvenance`. New harness-appended lines go in `src/lib/v8-4/ledger-lines.ts`. |
| Singletons | Use the existing `getDatabase()`, `toolRegistry`, `eventBus`, `config`; never instantiate duplicates. |
| Provider quirks | Model-specific request shaping lives in `src/inference/` (`adapter-openai.ts` for the OpenAI-compat path, `claude-sdk.ts` for the SDK path; shared types in `adapter.ts`). Model ids as data (pricing, benchmark fallbacks) live with their owner; a model-family check outside `src/inference/` carries a comment saying why. |
| Write-guard | One `/root/claude/` allow-list: `getAllowWritePrefixes` in `write-boundary.ts`. file_write/file_edit/file_delete and shell_exec all decide write position through `checkWriteBoundary`. Do not re-introduce a per-repo enumeration. `ALLOWED_CWD_PREFIXES` in `git.ts` is a separate list for git working directories. Jarvis's mission-control git work happens only in the linked worktree `/root/claude/mission-control-jarvis`; the primary checkout is operator-session territory. |
| Package managers | In `shell_exec` and `task_gates.check_cmd` children, installs, registry/auth changes and registry execution (`npx <uncached>`, `uvx`, `bunx`, `corepack`) are operator-only, except pip inside a venv (operator ruling 2026-10-21, queue 4ae). Three things hold this: `src/tools/builtin/pm-shim/` first on PATH; `PIP_REQUIRE_VIRTUALENV=1` in the child env (`PIP_VENV_ENV`, set by `withPmShimPath`), which makes pip itself refuse outside a venv; and a string gate that refuses spellings that would remove the shim or take pip out of its venv. Read `docs/planning/dependency-trust-audit-2026-09-16.md` (§5, §11–§13: exact refusals, exemptions, known open spellings) before touching any of them. Without that doc, do not remove the PATH prefix or the pip variable, add an off switch or widen the allow-list. Do not add a glob parser or a redirection span table to the string gate: both were stopped after three failed attempts (R6–R8, R12–R14), and the rename class belongs to the structural closer (queue). `npm run build` must keep copying the shim directory, because `shell_exec` and `check_cmd` fail closed without it. |
| MCP env | MCP env is names-only: every server (service or record) spawns with the SDK default env + declared names; `{...process.env}` is a lock-test failure. Record servers get listed credential references + non-secret literals only; the service env never reaches a record child. For record-derived scope groups the eval gate scores the derived regex group and, under `--run`, its classifier-prompt line too (`scope_prompt`: one `classifyScopeGroups` call per active scope case with the live prompt, 0.15 of the composite, plus the subscore floor `SCOPE_PROMPT_EPSILON`). |
| Operator gate | Operator-only scripts and mc-ctl RW subcommands refuse outside an operator context (login session scope or an operator unit). Tasks run inside `mission-control.service`, so the cgroup login-session allow-list refuses them. |

## Testing

Tests are `src/**/*.test.ts` (vitest, colocated with source).

- **Agent runs are fenced (operator ruling 2026-11-08, queue 4ca)**: on the VPS an agent launches every vitest run (audits, mutation runs, bisects, scoped runs) as `systemd-run --scope -p MemoryMax=6G -p MemorySwapMax=0 --quiet -- npx vitest run <scoped path>`. On 11-07 one mutant looped a synchronous insert to 14.5 GB of native better-sqlite3 memory; `--max-old-space-size`, `testTimeout` and `maxWorkers` cannot stop that, only a process ceiling does.
- Keep the path scoped: never a bare run, never `src/`. For sequential runs use `--no-file-parallelism`; `--poolOptions.forks.singleFork` breaks the suite (prometheus double-register).
- **One heavy run at a time on the VPS (operator alert 2026-11-14)**: chain with `&&`, in the same command as the fenced run, a check that no test runner and no typecheck is running and that the 1-minute load is below 2.5. Count by program name (`ps -o comm=`), not command-line text, which also matches the shells that wait. Wait with one background loop that sleeps between checks.
- A commit's hook runs the typecheck and the whole suite on the working tree (when TypeScript, dependencies or the schema are staged), so commit only when no other agent has an uncommitted or temporary edit in the tree, and leave a quiet gap after it.
- Mock `infer`/`inferWithTools` via `vi.mock("../inference/adapter.js")`; tests never call a real LLM. Mock `getDatabase` when testing components that touch SQLite.
- `vitest.setup-env.ts` enforces this suite-wide, and the same for the network: a test that reaches the model entry point or another machine gets an error at the caller and is also failed after the test, because a caller may swallow the error. Hand the code a stand-in, or a listener on `127.0.0.1`. Never loosen the setup or its helpers under `src/test-utils/` to make a test pass. Child processes and workers are not covered.
- Every new type field gets assertions in existing tests, because cascading type changes break silently.
- **Lock tests** (`src/lib/*.lock.test.ts`) hold counts that only go down: silent catch blocks, console calls, `process.env` reads outside config, functions over 100/200/500 lines, unreferenced exports, import cycles. Never raise a lock or its json to fit a change; a lock that asks to be raised is a design question. New code logs through `createLogger("<module>")` (`src/lib/logger.ts`), not a new `console.*` call; a catch that neither logs nor rethrows carries a `// best-effort: <reason>` line.
- Some tests read source files as text: do not reflow lines a change does not need, and search the test tree for a file's name before a marking or rewording pass.

## Agent Design Principles

- Prefer the simplest runner that can solve the task; do not default to Prometheus when a single LLM call with tools suffices.
- **nanoclaw is mission-control-only** (four-layer guard). Layer 2 is host code and Layer 3 runs inside the container from the host build mounted over the image, so `deploy.sh` carries both; it rebuilds the image only when the lockfile changed.
- ACI: tool definitions are prompts. Every new tool sets all 4 hints and gets a Rule-of-Two row in `src/tools/rule-of-two.ts`. Prefer enums over free strings; every tool `parameters` property has a `description`, because it becomes the SDK schema's `.describe()` text.
- **The day-log is the only record of work done**, never `NorthStar/` or the `tasks` table; do not re-wire either as a work-source. Silence is not a stall (`stall_exempt: true`).
- Honest done (V8.4): "Done" is a claim. Route every completion path through `applyCompletionLedger`; never invent a second "done" decision. A new write tool needs a `declareReadbackGate` hook, a verifier and a `readback-wiring.test.ts` case. Recognise ledger lines only via `isLedgerLine`, never a hand-typed prefix list.
- No unbounded loops. The sole exception is the operator's `/loop <tarea>` on Telegram/WhatsApp; it is never an env knob or a default, and does not extend to scheduled tasks, rituals or container runners.
- Every decision point records a trace event (`emitTraceEvent` → `task_trace_events`), read with `mc-ctl trace <task_id>`. The dashboard SSE stream carries event-bus events, not trace events.

## Admin CLI

`mc-ctl` is the bash admin tool at the project root. `./mc-ctl help` lists the subcommands; the reference, §Admin CLI, explains the common ones and which are operator-only.

Before quoting any aggregate metric (utility %, cache-hit ratio, latency, cost, success rate) run `mc-ctl audit-claim <utility|cache-hit|latency|cost> --window=24h --stratify-by=<col>` (`bank` for utility and latency, `agent_type` or `model` for cache-hit and cost) and incorporate its warnings. Exit codes: `0` verified, `1` warnings present (do not report as-is), `2` insufficient n, `3` error.

## Infrastructure

- **Deploy is operator-run.** Source edits have no effect until deployed, because the service runs compiled JS from `dist/`. `./scripts/deploy.sh` checks, builds, restarts and verifies; this repository's mc-guard hook denies it, and a service restart, in a session started here. Hand the operator the line. Prefer it to a manual `npm run build && systemctl restart mission-control`, which the next deploy's kept build would record under the wrong commit and lockfile. What it refuses on, its flags and the database snapshot: reference, §Deployment flow.
- **Way back**: `./scripts/deploy.sh --rollback` (operator-run, only `--force` may go with it) swaps in the previously live build and restarts. It does not switch the database back, and it refuses when the kept build's deploy did not finish, when `package-lock.json` changed since (for both, re-deploy the earlier commit; `--force` does not help), when the schema version changed since, or while tasks are running (`--force` overrides these last two, together). The checkout still holds the newer commit afterwards, so fix or revert it before a plain deploy builds it again.
- **After a deploy, verify in this order**: `systemctl is-active mission-control`, then `journalctl -u mission-control --since '30 sec ago'`, then one affected endpoint or workflow.
- **`public/` is live without a deploy**: the running service serves the dashboard folder straight from the working tree, so a saved change is in production at once. Replace a file by one atomic rename of a checked copy (`node --check` for a script); never make a temporary or fault edit of a served file.
- **Validating a risky / never-run path**: debut it with a `scripts/validate-*.ts` harness, not against live state, and gate real spend behind `--run`.
- **tsx cache**: when `npm run dev` or a tsx-run script behaves differently from its source, clear `/tmp/tsx-0/`. The live service does not use tsx.
- **Deferred-head rule**: a tool at the head of a scope group's call distribution must not be `deferred: true`. Re-run `npx tsx scripts/validate-tool-search.ts --run` after changing any `deferred` flag.
- **Database**: `data/mc.db` holds Jarvis's memories. Never delete or reset it without explicit user approval. From a shell it is read-only (`sqlite3 -readonly`; mc-guard denies the rest); additive DDL (`sqlite3 ./data/mc.db < ddl.sql`) is operator-run. Code reaches the DB through `getDatabase()`, never a raw `sqlite3` CLI in a tool.
- **Managed namespaces**: a new tool whose authority is non-FS adds its prefix to `MANAGED_NAMESPACES` (`src/db/jarvis-reindex.ts`), so its wipes can't be undone by the hourly walk.
- **JME**: never re-await `embed()` bare on the chat hot path.
- **Hindsight** is demoted; `HINDSIGHT_RECALL_ENABLED=false` + `HINDSIGHT_ENABLED=false` are the defaults.
- **Knobs** (drop-ins under `mission-control.service.d/`): `GOAL_TIMEOUT_MS=300000`, `ORCHESTRATOR_TIMEOUT_MS=900000`, `SCOPE_CLASSIFIER_TIMEOUT_MS` (default 8000). After setting any knob, prove the consumer (`grep -rn "config\.<field>" src`), because env presence is not evidence. `EnvironmentFile=` beats `Environment=` drop-ins.

## Patterns

Recipes are in the reference, §Patterns.

- **New tool**: `defineTool()`; failures return `{error}` JSON, never `"Error:"` strings or `success:false`; Rule-of-Two row; group in `CLASSIFIER_SYSTEM_PROMPT` + `VALID_GROUPS`, verified with one live chat turn; the description has a `DO NOT USE WHEN:` section naming only registered tools.
- **Batch tool**: iterate the single-item function so its invariants still apply; cap 50, checked before any work.
- **New runner**: chat tasks never reach the score-based path, so wire a messaging-branch check behind a `MESSAGING_*_ESCALATION` kill switch. `task.completed` `result` is the raw object; don't "fix" a serialization path assuming a string.
- **MCP server**: a bridge needing mc env vars lists their names in `envNames` (values come from the service env by name). Never put secret values in `mcp-servers.json`, because the repo is public.
- **Drive copy format**: only `toObsidianContent` (`src/db/drive-sync.ts`) produces the Obsidian mirror of a KB file; DB content, the disk mirror, FTS and embeddings never carry the sync block.
  - A file's own leading YAML (exact `---` at offset 0, closed within 200 lines, strict line grammar) is merged into one block: sync-owned keys (title, qualifier, priority, section, parent, tags, condition, path, updated) win and the file's entry survives as `source_<key>`; tags are unioned. Anything the grammar rejects stays in the body under the sync block with a warning; nothing is dropped. Plain-text `description:`/`estado:` lines without fences are body text, never lifted.
  - `updated` is the row's `updated_at` (pass `updatedAt` in `DriveMetadata` from every caller), so the output is a fixed point. Wikilinks run on the body only.
  - A format change reaches existing Drive files only through `POST /api/admin/drive-reformat?prefix=<folder>/&limit=N` (operator, one folder per batch).
- **System prompt sections**: `buildJarvisSystemPrompt` returns `{stable, variable}`. Byte-stable blocks (identity, core, cohort, always-inject profile + projects) go in P1/P2 before `CACHE_BREAK_MARKER`; anything that reads the message (scored facts, enrichment, scope-conditional sections) goes in P3/P4 after it. Prove a new or moved block by all three:
  - whole-stable-half byte identity across two messages with equal tools (builder and `handleInbound`);
  - every call site of the changed signature (main, scope-rerun `buildDescription`, worker, external);
  - the ledger (`cache_creation_tokens`/task before vs after). The eval gate probes the external builder and cannot see profile/projects.
- **Prometheus**: `plan()`/`replan()`/`reflect()` return `{…, usage}`, so always destructure. SDK calls go through `queryClaudeSdkTiered`, not `queryClaudeSdkComplexWithFallback` directly. Kill switch `PROMETHEUS_ECONOMY_MODEL=false` (systemd drop-in, not `.env`).

## Git

- Remote: `https://github.com/kosm1x/agent-controller.git`. Use HTTPS with the `gh` CLI only; never switch the remote to SSH. Run `gh auth status` before the first push.
- The linked worktree shares this checkout's `.git`, so Jarvis's branches and commits show up here; commits land on local `main`.
