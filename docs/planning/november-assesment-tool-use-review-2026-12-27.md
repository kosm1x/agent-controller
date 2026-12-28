# November Assesment — dimension 5 (TOOL USE): review and ruling list

> Opened 2026-12-27 on the operator's instruction, while dimensions 2, 3 and 4 close by themselves on their dated reads, and reviewed the same day at `main` `f3b4e84c`; the live build is `48561878`. Read-only: nothing in `src/`, `scripts/` or the live host was changed. This file ends at the ruling list; nothing that needs a ruling is built until the operator rules.
> Parent: `docs/planning/november-assesment-2026-11-09.md` (§5 Tool use, score 7). Queue item 4pm.

## Method

Six sub-dimensions (seeing and choosing the right tool · a call that fails, hangs or returns too much · reliance on the raw shell · the checks around the work · schedules and unattended runs · tool servers, runners and skills), each worked the same way:

1. A fresh reviewer (no shared context) with the code, a pack of live measurements and the instruction to verify, extend and size — not to confirm.
2. The orchestrator ran every live count itself (read-only: numbers, names, timestamps, lengths; no stored text was read by anyone) and re-read the lines the main claims rest on. About forty re-counts; several changed the picture, and they are marked below.
3. Two separate adversarial verifiers tried to break the 35 load-bearing claims. Four were broken, 14 held as stated and 17 held only with narrower wording; the narrower wording is what stands below, and the four broken claims are listed with what replaced them.
4. A second reader then checked this document against the reports and the counts. It returned nineteen corrections and seven omissions, all folded in; five of them changed the content of a ruling.
5. Only what survived is below. A finding that was not put to the verifiers says so.

No test, typecheck, build or replay was run by anyone; every failure scenario is read from code and counted where the records allow. Numbers are for the 31 days from 2026-11-26 to 2026-12-27 unless a line says otherwise; the outcome of a finished call has only been recorded since 2026-12-21, so figures about outcomes cover six days. Calls made by background work outside a task leave no record, so the totals are a floor. Matters that belong to dimension 6 (security and privacy) are not part of this document.

### Words used

- **Scope**: the list of tools a run is offered. A fixed core is always offered; the rest comes in groups that a small classifier (or, failing that, keyword patterns) switches on for a message. A tool outside the scope is invisible to the run.
- **Tool search**: the step by which a run fetches the full form of a tool it was offered only by name.
- **Finished-call record**: the trace row written when a call returns, with its duration, size and outcome.
- **Read-back**: after a write, the harness reads the target again to see that the write is there. **Grade**: a separate judge reads the work against the task's criteria. **Plan check**: a runnable criterion a long task declares for itself. Together these rows are the task's **ledger**.
- **Card**: the approval the operator taps before a risky call runs.
- **Schedule**: a stored routine the operator created in chat. **Built-in routine**: one that ships with the system.
- **Skill**: a stored, named procedure. A **certified** skill has a tested version; only those are suggested to a run.
- **Heavy runner, swarm, sandbox runner**: the parts that handle long, multi-step tasks, as opposed to ordinary chat (the fast runner).
- **(core)**: the piece touches files the repository protects; it is built in a scratch copy and placed by the lead after the audit.

## Bottom line

**Jarvis reaches the right tool, and most writes that have a check are confirmed. What is weak is that the records flatter the result: a failed shell command counts as a success, a scheduled run that skipped its tools counts as completed, and a judge normally grades the work before the read-backs have run. The gap to an 8 is honesty of the record first, behaviour second.**

What is sound: at least 4,038 calls over 85 distinct tools in 684 tasks; a tool that was needed and not offered was detected 11 times (about 1.4 per 100 tasks) and each time triggered one re-run with a wider list (detection needs the model to say that the tool is missing, so 11 is a floor, and whether each re-run succeeded was not counted); one call went to a tool name that does not exist; 39 cards were raised, 33 were approved, 32 went on to the approved action, one stopped on an error and 6 expired; 187 of 195 read-backs confirmed the write; in the six recorded days no call ran longer than 103 seconds; the service log of 14 days holds no line about a tool server being given up. Nothing in this review found a call that did damage.

Seven findings carry the review.

1. **The system decides whether a call worked by how the reply begins, and a failed command begins like a successful one.** A shell command that exits with an error, runs into its time limit or is stopped for repeating itself is recorded as a success. The 19 shell "errors" in six days are all refusals before the command ran (mean 3 ms); every real failure sits among the 219 successes. The per-tool error figure on the health page records a success for every call that returns, so it can show only crashes. One alert watches the overall error share; failed commands are invisible to it too. A caution for the fix: a non-zero exit is not always a failure (a search that finds nothing exits non-zero), so the record needs the real ending, not a second word for "error". The assessment said the error rate was unmeasured; it is now measured, and too low.
2. **One call in five is the raw shell, and nothing records what for.** 779 of 4,038 calls (19 %); 23 % since the model change of 2026-12-22; 27 % inside scheduled runs. A classifier that reduces a command to a category already exists but runs only for one narrow case (11 rows, 10 of them "unknown"). So nobody can say how much of the shell use is reading, searching and listing files, for which better tools exist, and how much is work only the shell can do. The reviewers found real reasons to prefer it: the content search matches literal text only and shows no surrounding lines, the folder list gives no sizes or dates, no tool appends to an ordinary file on disk (the notes tool does append), and there is no tool for reading version history. The shell's own description does not point to the search, list and edit tools, and one of its examples contradicts its advice.
3. **A scheduled run that declares tools and uses none is stored as completed and delivered.** 13 of 175 scheduled runs called no tool; all 13 belong to three schedules that declare tools, and every run of those three is tool-less. Two things catch such a run today: a schedule that sends mail (a missing send raises an alert) and a schedule with a declared check (one active schedule has one). The proof that a scheduled mail went out is the name of the mail tool among the calls the model asked for, collected before any outcome; a send that returned an error would count as delivered. No send failed in the six recorded days (22 sends, 8 of them in scheduled runs), so this is a latent fault, not a live one. Tool names given when a schedule is created are not checked: 26 distinct names are declared today and one does not exist (on an inactive schedule). The model can see when a schedule last ran but not whether it worked.
4. **The judge normally grades before the read-backs are settled.** The grader is told which checks are already verified, but on the normal path the read-backs are settled one step later, so that input is empty unless the end-of-turn check already settled them. In the five tasks where both kinds of row carry a time, the grade came first in three and in the same second in two; never after. Grades in tasks with a write to check fail or stall far more often (6 failed and 12 pending against 17 met) than in tasks without one (7 failed and 2 pending against 266 met). That is a correlation; the order is the fact.
5. **Check rows get stuck.** 16 rows, counted over all time, are pending, and every one is older than a day (14 are grade rows). Read from code, not counted: a grade stays pending when the judge had no budget, was unavailable or could not tell, and nothing grades again. A pending row keeps its task from ever counting as verified. A read-back that could not be performed is stored as failed and listed as not done, with the reason it could not be re-read; the record does not tell it apart from a write that is really missing. A failed check lowers the status and adds a note; it does not withhold the delivery, though the end-of-turn check can hold a turn open a limited number of times.
6. **Some writes have no read-back at all.** Covered: notes, files on disk, spreadsheets, documents, schedule edits. Not covered: creating a new empty file or folder, replacing the whole text of a document, creating a presentation, sharing, uploading, and mail (136 sends in the window). In the spreadsheet check, rows after the first are not compared with what was written; in the document check, text after the opening is not. A schedule edit that runs after a card gets no read-back, because the approved action runs outside its task.
7. **Long tasks nearly stopped declaring runnable checks.** Plan-check rows: 174 over all time, 5 in the window (3 failed, 2 abandoned, none met). All three failures are "file not found"; a fix for one cause of that has been live since 2026-12-22 and has no new evidence yet. When a long task changes its plan, the old checks still run and the new steps get none. The assessment's "plan checks fail as often as they pass" is no longer the picture: they are now rare.

Smaller findings, verified unless marked:

- A document read through the page reader is cut at 5,000 characters; the text says so, but the record says it was not cut and gives no way to the rest. The page reader's errors are almost all its own 15-second limit (10 of 12); it accepts a longer limit of up to 60 seconds for web pages (not for documents), and its error does not say so.
- The output of a failed shell command longer than 10,000 characters keeps only its beginning, with no notice; the end, where the error usually is, is lost.
- The folder list reports the length of a cut list as the total.
- The conversion of a document for reading starts a helper program with no time limit. Tools reached through a tool server have 60 seconds, and the shell, the page reader and search limit themselves; there is no general limit for a single call, and this is the one unbounded path the review found.
- 108 active skills have no tested version. Since late October only certified skills are suggested, by design; these 108 are neither suggested nor runnable by name, and no new version has been written since September. Eight certified skills are the only ones currently matched.
- The answer to "what can you do" adds 20 tool groups and leaves out 14.
- The model is told that a parameter is a list or an object, but not what each entry must contain.
- A tool server given up after ten reconnect attempts raises one notice to the operator and then disappears from both status lists; the health check stays green while any one server is up.
- The swarm runner reports finished goals as its count of tool calls. A failed skill run would be recorded as a success for the same reason as the shell.
- Reported by one reviewer and not put to the verifiers: the two reference documents about the tools are out of date (one says 31 always-offered tools; the code has 37).

### Where the assessment, this review's own pack and the reviewers were wrong

- **Pack:** five notes by the orchestrator were wrong and were corrected by the reviewers. A count read as "results moved to a file" is the count of later reads of such results; how many results are moved out is recorded nowhere. "No sandboxed run" was read from a column for which no writer was found. The sandbox runner was called retired; it is registered and routed (ordinary chat reaches it only with a setting this review did not read), and it ran twice, on 2026-12-08, failing both times after about six and a half minutes with no reason stored; code added on 2026-12-22 should store one, and no later failure has shown it yet. Pausing a routine was called impossible; a chat command pauses both kinds. And 39 cards held 47 actions, not 44.
- **Assessment:** the 155 registered tools that were not called remain a cost figure only. By ruling, an unused tool is not a removal candidate, and nothing here proposes one.
- **Broken by the verifiers:**
  - "Nine tool groups cannot be reached on a fresh thread because the keyword patterns skip the current message." They do test it; a comment in the code says otherwise and misled the reviewer. What stands: those nine groups, the code-graph tools among them, are switched on by keywords only, so a request phrased without the keywords does not get the tool at first. Eight of the nine were never switched on in 733 scope decisions, which may simply mean no one asked.
  - "A run cut by the 15-minute limit ends as completed." It ends as completed with concerns, with the reason. No run hit the limit in the window.
  - "A failed built-in routine reaches nobody." The task is retried, and if the retry fails the operator gets a message. Three narrow silent cases remain and were not sized.
  - "Suggesting only certified skills is a fault." It is the design. What stands is the stranded 108.
- **Refuted by a count:** the trace table is not capped by rows (it keeps 30 days); the shell's repeated-failure stop did not fire once in 14 days; no heavy task is scheduled, so loading a short tool list up front, as the fast runner does for unattended runs, would apply to none of the 46 heavy tasks.

## What an 8 means

The assessment gave no bar for this dimension. From the six reviewers' bars, over any 30 days:

1. **Every finished call says truthfully how it ended** (ran, non-zero exit, timed out, refused, stopped), the shell included; a result that was cut says so; and the shell's calls carry a category, so the share that only reads, searches or lists files is a known number.
2. **No scheduled run that declares tools ends completed without using one, unflagged**; a scheduled send is proven by its outcome.
3. **No check row is left pending; read-backs are settled before the judge grades; every write of content has a read-back** (notes, files, documents, spreadsheets, presentations, schedule edits). Sharing, uploading and mail stay outside: what could be read again there is only that the call was accepted.
4. **Needed-but-not-offered stays under 1 per 100 tasks** (1.4 detected today) and no call goes to a tool name that does not exist.

Items 1 to 3 are met by building. No ruling lowers item 4 directly; ruling 6 helps at the edge, and only a month of records can show it. Two of the reviewers' bars are left out on purpose: "every failed routine reaches the operator the same day" (the claim behind it broke; the three silent cases left are unsized) and "no sandbox failure without a recorded cause" (code for it exists since 2026-12-22 and waits for its first case).

## The ruling list

One yes or no each, in this order. The recommendation is yes for all seven.

| # | Ruling | Serves | Changes what the model sees? | Paid check? |
|---|---|---|---|---|
| 1 | **Honest records.** The finished-call record carries how the call really ended (a non-zero exit is recorded as such, not as an error: a search that finds nothing is not a failure) and, for the shell, a category; the per-tool figure counts returned errors; the record of a failed check names which check failed; results moved to a file are counted; repeats of an identical call are counted (counted only, nothing blocked); a tool server that was given up stays in the status list (core in part) | bar 1 | no | no |
| 2 | **Scheduled runs prove their work.** A run that declared tools and used none is flagged to the operator the same day (the three schedules that would trip this today get their tool lists corrected with the operator first); a scheduled send counts only when the send succeeded, and a failed one is reported, never sent again by itself; a tool name that is not registered is refused when a schedule is created or edited (a tool server that is briefly down must not make its names look unknown); the schedule list shows how the last run ended (core in part) | bar 2 | the list's reply and the refusal text | no, as long as no description changes |
| 3 | **Checks in the right order.** Read-backs are settled before the judge grades; a grade that cannot be given gets a final state that does not count as met, and the 16 stuck rows are closed as such; "could not re-read" becomes its own outcome; a task that changes its plan declares the checks of its new steps and drops those of removed ones; an approved schedule edit gets its read-back (core in part) | bar 3 | the judge's input only | no |
| 4 | **Three more read-backs, two deeper ones.** Creating a new empty file or folder, replacing the whole text of a document and creating a presentation are read back; the spreadsheet and document checks compare all of what was written | bar 3 | no | no |
| 5 | **Results that do not mislead.** A failed command keeps the beginning and the end of its output and says what was cut; a cut document says so in its record and gives the path to the rest; the page reader's time-limit error names the longer limit where one applies; the folder list says when it was cut; the document conversion gets a time limit that also ends the helper program | bar 1 | result texts only | no |
| 6 | **One wording batch on one paid check**, two weeks after ruling 1 is live so that the shell categories decide the wording: the shell's description points to the search, list and edit tools; the file-write description points to the edit tool; the notes-write description points to the update tool; the "what can you do" answer is offered the 14 groups it leaves out (a change of tools offered, not of wording, riding the same check); the queued wording rows ride along | bar 4, at the edge | yes | yes, one run |
| 7 | **The stranded skills: a list, not a build.** The orchestrator lists the ten of the 108 with the highest past count (names and counts only; the count also rises when a skill is merely matched, so it is a rough guide) and the operator picks which, if any, are worth a tested version | — | no | no |

Not proposed, and why: a general time limit per call (no call came near the backstop; the one unbounded path found is in ruling 5); a repeated-call stop for the live path (ruling 1 counts first); making the nine keyword-only groups classifier groups (the claim behind it broke, and how often a request misses them cannot be counted without reading message text); a pause tool for the model (the chat command pauses; the queued item stays low); loading tool lists up front in heavy tasks (applies to none today); telling the model the inner shape of list parameters (no failure was traced to it; not put to a count). The two out-of-date reference documents are corrected without a ruling.

## Rulings

One at a time, in the operator's words.

| # | Date | Answer | What follows |
| --- | --- | --- | --- |
| 1 | 2026-12-27 (morning, Mexico time) | "Yes to ruling one" | Built and committed the same day (`e9581e5d`, queue 4po); live since 2026-12-27 16:22 UTC. One point differs from the ruling's wording: a given-up tool server is counted, not kept in a status list, because nothing reads such a list. |
| 2 | 2026-12-27 (morning, Mexico time) | "Yes" | Built and committed the same day (`5fa0b44a`, queue 4pp); live since 2026-12-27 17:15 UTC. |
| 3 | 2026-12-27 (morning, Mexico time) | "Yes to ruling 3" | First piece built and committed the same day (`f8bf8467`, queue 4pr): order of the checks, final states for what cannot be graded or re-read, the sweep of old open rows. The second piece (checks of a changed plan, read-back of an approved schedule edit) built and committed the same day (`d29448e5`, queue 4ps). Both pieces live since 2026-12-27 19:46 UTC; at start the service closed the 16 old open rows. |
| 4 | 2026-12-27 (midday, Mexico time) | "Yes" | Built and committed the same day (`6e2588e9`, queue 4pt); live since 2026-12-27 20:25 UTC. Two descriptions in this review were corrected before the build (one tool replaces a document's whole text, the other creates an empty file or folder), and the spreadsheet check's own false alarm (a first-row cell cut at 60 characters compared for full equality: 16 of its 21 failures ever) became the first item of the ruling. |
| 5 | 2026-12-27 (afternoon, Mexico time) | "Yes", in a reduced form | Four small repairs built and committed the same day (`19cf6efe`, queue 4pu); live since 2026-12-28 13:58 UTC. The counts on six days of call records decided the form: the page reader's time limit (13 of 143 reads), the cut document read and the cut flags of the search and list tools are built; keeping the end of a failed command's output (0 of 20 cases) and the conversion time limit (its own piece, with the security work) are left out. |
| 7 | 2026-12-27 (afternoon, Mexico time) | "None picked" | The list was shown: ten names with past counts from 238 to 1,619, all last matched in September or October (the names stay out of this file). Nothing is built and none is removed. If the site-sync work returns, the two site-sync skills are the candidates for a tested version (queue 4pv). |

## What this review did not answer

- How much of the shell use is avoidable. Ruling 1 produces the number; ruling 6 waits for it.
- How many stored messages asked for a keyword-only tool group and did not get it. It needs the pattern list run over message text, which no one in this review was allowed to read.
- Why long tasks declare so few runnable checks now. The verifier's reading, not proven: the planner's instructions now send most deliverables to read-backs instead.
- The three silent cases left for a failed built-in routine, and how often each happens.
- Whether the search step became less productive after the model change: before it 83 of 91 searches in chat led to a tool new to the task, after it 8 of 17. The numbers are small; the dated reads of dimension 2 will carry more.
- Runs started by the loop command have no overall time limit; whether a call can hang there was not examined.
- Live settings (the end-of-turn check, the judge's mode, the routing setting) were inferred from the records, not read.

## Next

The operator rules, one at a time. Rulings 1 to 5 are built in that order, each through the usual builder, separate audit, commit and checks; ruling 6 waits two weeks of records and one paid check; ruling 7 is a list. The dimension is re-scored after 30 days of honest records.
