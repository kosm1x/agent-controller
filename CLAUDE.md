# CLAUDE.md

Index. Full text per section: `docs/CLAUDE-REFERENCE.md`.

**Start every session by reading `docs/ROADMAP.md`** (one page: Beta tests, active bets, session log) and end it by adding a Session log row there.

## Quick Context

Unified AI agent orchestrator. Routes tasks by complexity to 5 runner types (fast, nanoclaw, heavy, swarm, a2a). Single TypeScript process, Hono HTTP, SQLite.

## Loop vocabulary (V9 W5)

**Prompt → Context → Harness → Loop.** Prompt = the instruction text; Context = what the model sees (KB, scope, memory); Harness = tools, gates, ledger, sandbox around the call; Loop = plan/execute/verify/retry across calls. Thesis: the harness and loop are the lever, not the model weights — when a result is wrong, look for the layer to fix before reaching for a model swap.

## Claude Code model roles (this CLI, not Jarvis)

`.claude/settings.json` runs the main session on **Fable** and every subagent on **Opus** (`CLAUDE_CODE_SUBAGENT_MODEL` + `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`, which overrides agent `model:` pins such as `inherit`/`sonnet` and the per-call `model` parameter). On the VPS the same keys live in `~/.claude/settings.json`; this file covers cloud sessions and sessions started in this directory. Jarvis's own model routing (`src/inference/claude-sdk.ts`, Prometheus tiers) is unrelated — do not touch it for this.

- **Fable (main session) plans and orchestrates**: read enough to understand the task, write the plan, split it into self-contained briefs, dispatch them, and judge the results. It does not write production code or tests itself.
- **Opus (subagents) does everything else**: implementation, tests, `typecheck`/`test` runs, fixing failures, and auditing/review. Give each brief the goal, the files, the relevant invariants from this file, and the done-check (`npm run typecheck` plus vitest scoped to the changed test files; the pre-commit hook is the one full-suite run).
- Audit is a separate Opus subagent from the one that wrote the change. Fable decides what ships from the audit findings; a fix goes back to an Opus subagent.
- Override for one session: `claude --model <alias>` or `/model`.

## Development

```bash
npm run typecheck    # tsc --noEmit — must be zero errors
npm test             # vitest run — all tests must pass
npm run dev          # tsx watch (hot reload)
npm run build        # tsc → dist/
npm run tune:baseline:dry  # run free eval (scope + classification)
npm run tune:run:dry       # mock overnight loop (3 experiments)
npm run eval:gate -- --run # model-swap gate: score vs per-case references (about $15 to $19 at list prices, ~25 min)
```

- Always run `typecheck` + `test` after changes before reporting completion.
- **Lint gate (CI only, operator ruling 2026-12-19)**: the `lint` job runs three typed rules against forgotten waits (`no-floating-promises`, `no-misused-promises`, `await-thenable`) over `src` and `scripts`, with no baseline — one finding fails the run. Mark a deliberate fire-and-forget with `void`; an exemption is one `eslint-disable-next-line <rule> -- <reason>` (no reason = the run fails). The linter's two packages live in `lint/` with their own lockfile and are NEVER installed on this host (`lint/node_modules` must not exist in the checkout). The full rule set is not adopted. `lint/eslint.config.mjs` is placed by the operator: an agent session hands over the new text and does not write the file. → §Development
- Jarvis's `git_commit` / `jarvis_dev action=pr` commit with `--no-verify` on `jarvis/*` branches by design — do not "fix" this back; CI gates.
- **Before ANY model-id, system-prompt, or tool-description change**, run `npm run eval:gate -- --run` and do not ship on a FAIL (exit 1).

## Invariants

Rules only; mechanism + history → §Invariants.

| Invariant | Rule |
| --- | --- |
| Inference | Claude Agent SDK primary when `INFERENCE_PRIMARY_PROVIDER=claude-sdk`; OpenAI-compat when `=openai`. `INFERENCE_SDK_LASTLINE_ENABLED=true` arms the `fallback` provider as a LOUD last line only after both SDK legs fail (journal line + `inference.lastline` trace + real model in the ledger; never on budget/abort/refusal or after a side-effecting tool; `onlyProvider` pins it — never a silent leak, queue 4ai). Runners spawn via `spawnSandbox()` (`SANDBOX_BACKEND`). Never bypass the seam in a runner. |
| Deps | The two Anthropic SDKs are EXACT-pinned (no caret); `@alibaba-group/opensandbox` EXACT-pinned 0.1.11. Do not add deps without discussion. |
| Schema | NEW column adds/drops go in the append-only `SCHEMA_MIGRATIONS` list — never as bare ALTER probes in the init body. `deploy.sh` ABORTS on an unexpected schema signature (`MC_SKIP_MIGRATION_GATE=1` to override). **Never reset the DB without explicit user approval.** |
| Budget | `budgetEnabled`/`budgetEnforce` default false; limits NEVER block/throttle a dispatch. Do not describe them as "binding." Operator ruling 2026-07-13: hard-cap enforcement is CLOSED — do not propose arming it. |
| Ritual failures | A new ritual/cron with its own catch should call `recordRitualFailure(id, err, phase)` so its death isn't silent. |
| Cron | Never call `cron.schedule` directly — use `scheduleCron(id, expr, fn, opts)` from `src/lib/cron.ts`. `cron.validate` is fine to call directly. |
| Delivered text | Every LLM-derived send passes `sanitizeDeliverable` at the router seams. Do not route LLM text through `raw`, and do not add a new send path that bypasses the filter. Extend it with a corpus-replay fixture, never with a wider regex alone. |
| Sticky scope | A reply that asks the user to activate a tool (`detectScopeMiss`) is NEVER delivered. Do not add prompt text that tells the model to ask the user for a keyword. Extend the detector only with a corpus-replay fixture. |
| Provenance | `src/lib/v8-4/numbers.ts` is the ONE claim detector. Evidence = `EVIDENCE_TOOL_RE` allow-list — never `readOnlyHint`. A new READ tool that produces figures by observing the world ⇒ add it to `EVIDENCE_TOOL_RE`; a tool that reads back the agent's own stored text (`ritual_read`, `memory_search`) is not evidence and stays out; a new WRITE/CREATE tool ⇒ add its key to `writeTargetKeys`/`createdKeys` in `registry.ts` and gate it with `checkArtifactProvenance`. New harness-appended lines go in `ledger-lines.ts`. |
| Singletons | `getDatabase()`, `toolRegistry`, `eventBus`, `config` — use the existing singletons. Never instantiate duplicates. |
| Provider quirks | Model-specific request shaping lives in `src/inference/` (`adapter-openai.ts` for the OpenAI-compat path, `claude-sdk.ts` for the SDK path); shared types in `adapter.ts`. Model ids as data (pricing, benchmark fallbacks) live with their owner; a model-family check outside `src/inference/` carries a comment saying why. |
| Write-guard | Single `/root/claude/` allow-list — do NOT re-introduce a per-repo enumeration. The one write allow-list is `getAllowWritePrefixes` in `write-boundary.ts` (file_write/file_edit/file_delete and shell_exec all decide write position through `checkWriteBoundary`); `git.ts` `ALLOWED_CWD_PREFIXES` is a separate list for git working directories. Jarvis's mission-control git work happens ONLY in the linked worktree `/root/claude/mission-control-jarvis`; the primary checkout is operator-session territory. |
| Package managers | `shell_exec` and `task_gates.check_cmd` children get `src/tools/builtin/pm-shim/` FIRST on PATH (dependency trust audit 2026-09-16): installs, registry/auth changes and registry execution (`npx <uncached>`, `uvx`, `bunx`, `corepack`) are operator-only — except pip inside a venv (2026-10-21, queue 4ae): `PIP_REQUIRE_VIRTUALENV=1` in the shell_exec/check_cmd env (`PIP_VENV_ENV`, set by `withPmShimPath`) makes pip refuse outside a venv on every entry point that reads the env (`--isolated` is the exception); the text gate refuses `--isolated` (anywhere), `--break-system-packages` after pip, `--user`/`--target`/`-t`/`--prefix`/`--root` (and optparse prefixes) before the verb or after `install|download|wheel` only, `pip config`, a `PIP_*` name per `PIP_ENV_NAME_RE` (incl. `env -uPIP_X`), and — fixed-shape, no shell model — `xargs|parallel|-exec|-execdir|-ok|-okdir` before pip in its segment, a `$ * ? [ { }` word after pip in its segment (quoted too), `.|source|read|declare|typeset|local|export|for|select|set --` before the last pip anchor, `alias` anywhere with pip, an `unset`/`export`/`env -u` operand holding `$`/a quote/a backtick in a command with pip, and a shell write to `pip.conf`/`pip.ini` (attached redirect operators stripped: `>>pip.conf`) (audit doc §13 lists the residue: script files, an interpreter alias of a venv pip, `ensurepip --user|--root`); system pip by bare name still lands on the shim; the shim passes read-only verbs to the real binary; the string gate refuses the spellings that would remove the shim (`PATH=`, `env -i`, `sudo`, login shells, a manager binary path or bare name as the argument of any non-read command (a `<dir>/python[3]` or `<dir>/pip[3]` path is exempt from this rule when no copy word other than pip's own verb is in the segment — operator ruling 2026-10-21, pip: queue 4ae; the verb and copy rules still see it) — also behind the standard wrappers `env|timeout|nice|nohup|stdbuf|flock|watch|xargs|…`; an unlisted wrapper binary hides what follows at this layer; a redirection is not a word — tokenizers split on `<`/`>` like bash) and checks `npm run <script>` bodies. Open as spelled and documented in the audit doc: a shell glob naming the binary (`cp /usr/bin/np? zz` — no glob rule, 3-strike stop R6–R8), a detached `>& 2` or spaced `<<- TAG` before the command (3-strike stop R12–R14), a path assembled at run time inside an interpreter, `find -exec cp {}`. Do not add a glob parser or a redirection span table to the string gate; the rename class is the structural closer's job (queue). Do not remove the PATH prefix, add an off switch, or widen the allow-list without the audit doc; `npm run build` must keep copying the directory (`shell_exec` and `check_cmd` fail closed without it). |
| MCP env | MCP env is names-only: every server (service or record) spawns with the SDK default env + declared names; `{...process.env}` is a lock-test failure. Record servers: listed credential references + non-secret literals only; the service env never reaches a record child. Record-derived scope groups: the gate scores the derived regex group, and under `--run` its classifier-prompt line too (`scope_prompt`: every active scope case replayed through `classifyScopeGroups` with the live prompt, one call per active scope case (43 on 2026-10-17), 0.15 of the composite, plus a subscore floor `SCOPE_PROMPT_EPSILON`) |
| Operator gate | Operator-only scripts and mc-ctl RW subcommands refuse outside an operator context (login session scope or an operator unit); tasks run inside `mission-control.service` and are refused by the cgroup login-session allow-list (residual: interpreter write to `cgroup.procs` while `ProtectControlGroups=no`; operator drop-in queued; a copy of `deploy.sh` with the gate line edited out is covered by neither layer, queue 3c). |

## Testing

Tests: `src/**/*.test.ts` (vitest, colocated with source).

- Mock `infer`/`inferWithTools` via `vi.mock("../inference/adapter.js")` — never call real LLM in tests
- The test setup (`vitest.setup-env.ts`) enforces this suite-wide and does the same for the network: a test that reaches the model entry point, or opens a connection to another machine, gets an error at the caller AND is failed by a check after the test (a caller may swallow the error). Hand the code a stand-in, or a listener on `127.0.0.1`. Never loosen the setup or its helpers under `src/test-utils/` to make a test pass; child processes and workers are not covered.
- Mock `getDatabase` when testing components that touch SQLite
- Every new type field must have assertions in existing tests (cascading type changes break silently)
- **Lock tests** (`src/lib/*.lock.test.ts`) hold counts that only go down: silent catch blocks, console calls, `process.env` reads outside config, functions over 100/200/500 lines, unreferenced exports, import cycles. Never raise a lock or its json to fit a change — a lock that asks to be raised is a design question. New code logs through `createLogger("<module>")` (`src/lib/logger.ts`), never a new `console.*` call; a catch that neither logs nor rethrows carries a `// best-effort: <reason>` line. Some tests read source files as TEXT: do not reflow lines a change does not need, and search the test tree for a file's name before a marking or rewording pass. → §Testing
- **Agent-run test runs are fenced (operator ruling 2026-11-08, queue 4ca)**: every vitest invocation by an agent (audits, mutation runs, bisects, scoped runs) is launched as `systemd-run --scope -p MemoryMax=6G -p MemorySwapMax=0 --quiet -- npx vitest run <scoped path>`. Why: on 11-07 a qa-auditor mutant raised `OPEN_WORK_SCAN_LIMIT` to 1e9 and one synchronous insert loop (`open-work.test.ts:282`) grew to 14.5 GB of native better-sqlite3 memory before the kernel killed it; `--max-old-space-size`, `testTimeout` and `maxWorkers` cannot stop that, only a process ceiling does. Scoping rules unchanged: never a bare run, never `src/`; `--poolOptions.forks.singleFork` breaks the suite (prometheus double-register), use `--no-file-parallelism` for sequential runs.
- **One heavy run at a time on the VPS (operator alert 2026-11-14)**: the same command first checks that no test runner and no typecheck is running — counted by program name (`ps -o comm=`), never by command-line text, which also matches the shells that wait — and that the 1-minute load is below 2.5, all chained with `&&` to the fenced run; wait with ONE background loop that sleeps between checks. A commit (its hook runs the whole suite and the typecheck on the working tree) waits until no other agent has an uncommitted or temporary edit in the tree, and is followed by a quiet gap.

## Agent Design Principles

Five Anthropic workflow patterns → §Agent Design Principles. Rules:

- Always prefer the simplest runner that can solve the task. Never default to Prometheus when a single LLM call with tools suffices.
- **nanoclaw is mission-control-only.** Four-layer guard; Layer 2 is HOST code and Layer 3 runs INSIDE the container from the host build mounted over the image → `deploy.sh` carries both (it rebuilds the image only when the lockfile changed).
- ACI: tool definitions are prompts. Every new tool sets all 4 hints and **MUST get a Rule-of-Two row** in `src/tools/rule-of-two.ts`. Enums over free strings; every tool `parameters` property has a `description` (it becomes the SDK schema's `.describe()` text).
- **The day-log is the only record of work done** — NEVER `NorthStar/` or the `tasks` table. Do NOT re-wire NorthStar/tasks as a work-source. Silence ≠ stall (`stall_exempt: true`).
- Honest done (V8.4): "Done" is a CLAIM. Route every completion path through `applyCompletionLedger` — never invent a second "done" decision. New write tool ⇒ `declareReadbackGate` hook + verifier + `readback-wiring.test.ts` case. Ledger lines only via `isLedgerLine` — never a hand-typed prefix list.
- No unbounded loops — ever. Sole exception: operator `/loop <tarea>` on Telegram/WhatsApp — never an env knob, never a default. Do not extend it to scheduled tasks, rituals, or container runners.
- Every decision point records a trace event (`emitTraceEvent` → `task_trace_events`), read with `mc-ctl trace <task_id>`; the dashboard SSE stream carries event-bus events, not trace events.

## Admin CLI

`mc-ctl` — bash admin tool at project root. → §Admin CLI

Common: `status`, `stats`, `tasks --status=X` / `task <id>`, `logs 50`, `db "SELECT ..."`, `briefing-gate`, `judgments [id]`, `audit-claim <metric> --window=24h --stratify-by=bank`, `gates <task_id>|summary|status-sources|set-ritual`, `sandboxes`, `usability [days]`, `schedule-resume <id>`, `project <slug>`, `project-create <slug> --name … --repo … [--dry-run]`. Purpose of each → §Admin CLI.

Before quoting any aggregate metric (utility %, cache-hit ratio, latency, cost, success rate) run `mc-ctl audit-claim` and incorporate any warnings. Exit codes: `0` verified, `1` warnings present (do NOT report as-is), `2` insufficient n, `3` error.

## Infrastructure

Harness recipe, cutover/revert scripts, scope classifier, JME, Hindsight → §Infrastructure.

- **Deploy**: source edits have **NO effect** until deployed — the service runs compiled JS from `dist/`, not source.
  ```bash
  ./scripts/deploy.sh          # check + build + restart + verify (preferred; OPERATOR-RUN — the mc-guard hook denies Claude executing it)
  # refuses BEFORE building on: uncommitted code (--allow-dirty), a commit whose checks are not green (gh, asked of the repository's own home only, 30 s: a ci run among them, each workflow's newest run success; unreadable refuses too; --skip-ci for emergencies, ci= in the provenance line), host node_modules ≠ lockfile, running tasks (--drain N / --force), a task store it cannot read or find (--force; both checked again before the restart);
  # FAILS after the restart on a fatal or error-level journal line from the new process, or a journal it cannot read;
  # snapshots data/mc.db to backups/pre-migrate-v<N>-<commit>-<epoch>.db when a migration will run (consumes that day's mc-<date>.db; the deploy does not prune them; the backup tool's sweep, when that tool is called, deletes files older than 7 days in that folder); FAILED on a restart loop, health ≠ 200 or a lost channel
  npm run build && systemctl restart mission-control   # manual
  ```
  The deploy keeps the build that was live (one copy, `dist-kept/kept/`, git-ignored) when its own `deploy-record` says its deploy ended OK or WARNING; `./scripts/deploy.sh --rollback` (operator-run, only `--force` may go with it) exchanges it with `dist/` in one system call and restarts with the same checks. It refuses a kept build whose deploy did not finish, or made with another `package-lock.json` than the one in the checkout now or one not known (re-deploy the earlier commit instead), or when the schema version changed since (an unreadable version counts as changed; `--force` overrides; it names the pre-migrate snapshot); every hint about a later `--rollback` gives that same answer. The database is NOT switched back. After `--rollback` the checkout still holds the newer commit, so a plain deploy would build that commit again: fix or revert it first. A manual build and restart is kept by the next deploy as if it had been deployed, under the commit and lockfile of the older deploy's records left in `dist/` (use the deploy); the first deploy with this change keeps the build that is live then.
  After deploy, always verify: `systemctl is-active mission-control` → `journalctl -u mission-control --since '30 sec ago'` → test one affected endpoint/workflow.
- **`public/` is live without a deploy**: the running service serves the dashboard folder straight from the working tree, so a saved change there is in production at once. Replace a file by ONE atomic rename of a checked copy (`node --check` for a script); never make a temporary or fault edit of a served file.
- **Risky / never-run paths**: debut with a `scripts/validate-*.ts` harness, NOT against live state; gate real spend behind `--run`.
- **tsx cache**: `rm -rf /tmp/tsx-0/ && systemctl restart mission-control` when live behavior ≠ source.
- **Deferred tools**: **A tool at the head of a scope group's call distribution must not be `deferred: true`**; re-run `npx tsx scripts/validate-tool-search.ts --run` after changing any `deferred` flag.
- **Database**: `data/mc.db` holds Jarvis memories — **NEVER delete or reset** without explicit user approval. Additive DDL (`sqlite3 ./data/mc.db < ddl.sql`) is operator-run: mc-guard denies non-readonly `sqlite3` from Claude's shell (reads use `sqlite3 -readonly`). All DB access goes through `getDatabase()` — no raw `sqlite3` CLI in tools.
- **Managed namespaces**: when adding a new tool whose authority is non-FS, add the prefix to `MANAGED_NAMESPACES` (`src/db/jarvis-reindex.ts`) so its wipes can't be undone by the hourly walk.
- **JME**: never re-await `embed()` bare on the chat hot path.
- **Hindsight**: DEMOTED; `HINDSIGHT_RECALL_ENABLED=false` + `HINDSIGHT_ENABLED=false` are the defaults.
- **mission-control knobs** (drop-ins under `mission-control.service.d/`): `GOAL_TIMEOUT_MS=300000`, `ORCHESTRATOR_TIMEOUT_MS=900000`, `SCOPE_CLASSIFIER_TIMEOUT_MS` (default 8000). After setting any knob prove the CONSUMER (`grep -rn "config\.<field>" src`); env presence is not evidence. `EnvironmentFile=` beats `Environment=` drop-ins.

## Patterns

Recipes → §Patterns. Rules:

- **New tool**: `defineTool()`; failure returns are `{error}` JSON, never `"Error:"` strings or `success:false`; Rule-of-Two row; group in `CLASSIFIER_SYSTEM_PROMPT` + `VALID_GROUPS`, verified with ONE live chat turn; description needs a `DO NOT USE WHEN:` section naming only registered tools.
- **Batch tool**: iterate the single-item function — do NOT bypass its invariants; cap 50 checked BEFORE any work.
- **New runner**: Chat tasks never reach the score-based path — wire a messaging-branch check behind a `MESSAGING_*_ESCALATION` kill switch. `task.completed` `result` is the raw OBJECT; don't "fix" a serialization path assuming a string.
- **MCP server**: a bridge needing mc env vars MUST list their NAMES in `envNames` (values come from the service env by name). Never put secret values directly in `mcp-servers.json` (the repo is public).
- **Drive copy format**: the Obsidian mirror of a KB file is produced ONLY by `toObsidianContent` (`src/db/drive-sync.ts`); DB content, the disk mirror, FTS and embeddings never carry the sync block. A file's own leading YAML (exact `---` at offset 0, closed within 200 lines, strict line grammar) is MERGED into one block: sync-owned keys (title, qualifier, priority, section, parent, tags, condition, path, updated) win and the file's entry survives as `source_<key>`, tags are unioned, anything the grammar rejects stays in the body under the sync block with a warning and nothing is dropped. `updated` is the row's `updated_at` (pass `updatedAt` in `DriveMetadata` from every caller) so the output is a fixed point; wikilinks run on the body only. Plain-text `description:`/`estado:` lines without fences are body text, never lifted. A format change reaches existing Drive files only through `POST /api/admin/drive-reformat?prefix=<folder>/&limit=N` (operator, one folder per batch).
- **System prompt sections**: `buildJarvisSystemPrompt` returns `{stable, variable}`; byte-stable blocks (identity, core, cohort, always-inject profile + projects) go in P1/P2 BEFORE `CACHE_BREAK_MARKER`, anything that reads the message (scored facts, enrichment, scope-conditional sections) goes in P3/P4 after it. A new block or a moved one is proven by whole-stable-half byte identity across two messages with equal tools (builder AND `handleInbound`), by every call site of the changed signature (main, scope-rerun `buildDescription`, worker, external), and by the ledger (`cache_creation_tokens`/task before vs after) — the eval gate probes the EXTERNAL builder and cannot see profile/projects.
- **Prometheus**: `plan()`/`replan()`/`reflect()` return `{…, usage}` — always destructure; SDK calls go through `queryClaudeSdkTiered`, NOT `queryClaudeSdkComplexWithFallback` directly. Kill switch `PROMETHEUS_ECONOMY_MODEL=false` (systemd drop-in, not `.env`).

## Git

- Remote: `https://github.com/kosm1x/agent-controller.git` (HTTPS)
- **No SSH keys on this VPS — HTTPS + `gh` CLI only.** Run `gh auth status` before
  the first push; never switch the remote to SSH. (Operator + Jarvis share this
  worktree's `.git`; commits land on local `main`.)
