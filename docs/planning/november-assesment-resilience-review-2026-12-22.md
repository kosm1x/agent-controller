# November Assesment — dimension 3 (RESILIENCE): review and ruling list

> Opened 2026-12-22 on the operator's instruction, while dimension 2 waits for about a week of replies on the new release, and reviewed the same day at `main` `9c08097a`, which is also the live build. Read-only: nothing in `src/`, `scripts/` or the live host was changed. This file ends at the ruling list; nothing that needs a ruling is built until the operator rules.
> Parent: `docs/planning/november-assesment-2026-11-09.md` (§3 Resilience, score 7). Queue: 4oq, 4or.

## Method

Six sub-dimensions (the process: start, stop, crash, deploy · outside services · the store and its copies · scheduled work · finding out: probes, alerts and the path a warning travels · a task that breaks half-way), each worked the same way:

1. A fresh reviewer (no shared context) with the code, a pack of live measurements and the instruction to verify, extend and size — not to confirm.
2. The orchestrator ran every live count itself (read-only: numbers, names, timestamps) and re-read the lines the main claims rest on.
3. Two separate adversarial verifiers tried to break the 22 load-bearing claims: 6 confirmed, 16 right in part (corrected below), none refuted. The reviewers refuted one claim themselves and three of them corrected a point of the orchestrator's own pack.
4. A second reader then checked this document against the eight reports; sixteen corrections and eight omissions were folded in.
5. Only what survived is below.

No test, typecheck, build, drill or signal was run by anyone; every failure scenario is read from code and counted on the records. All numbers are for the 30 days to 2026-12-22 unless a line says otherwise. A zero read from a log is weak evidence where nothing has ever shown the same count non-zero; such zeros are marked. Security and privacy notes are stated as categories only; detail is kept off-repo.

## Bottom line

**The service stays up. What is weak is what happens around an interruption: who is told, what is lost without a trace, and whether a record that reads "done" means done.**

Staying up: scrape uptime 99.973 %; 742 tasks, 3 failed; no stop ran into its time limit, nothing was force-killed, no memory kill; 64 starts and one host boot; no task or run row left unfinished; of 124 expected runs of the stored schedules, none was missed; the morning routine's trigger fired on 29 days and failed once. The deploy's refusals, its checks after the restart and the kept previous build are strong and stay as they are.

Five findings carry the review:

1. **Our own outside probes undo a planned stop.** Both five-minute probes start a service that was stopped on purpose, whether or not the unit is enabled; only the weekly maintenance window, or holding the watchdog's own lock, prevents it. This is what happened on 2026-12-22: during a library install the probe's tick at 06:05:01 UTC started the service on half-installed libraries, and it failed to start fifteen times in 77 seconds until the libraries were whole. The probe's own log shows the attempt. The repair steps the deploy prints (stop, install, start) are exposed to the same tick, and so would be a restore of the store.
2. **Chat messages sent while the service is down or starting are discarded, and nobody is told.** Every process start, and every restart of the chat connection after a refused login or a conflict, tells the chat provider to drop what is waiting; for about two seconds after that the connection also runs with no handler attached. About 49 starts in the window got as far as the chat connection; nothing counts the messages lost, and that the provider really drops them is read from the library's own description, not observed. An ordinary network stall does not lose messages.
3. **A request cut off by a restart ends in silence.** The notice "your request was interrupted" exists in code and has never been able to fire: it looks for a sender field that no task stores (0 rows, ever). A graceful stop leaves less way back than a crash: the crash path writes a trace row, an event and, for chat tasks, a point to continue from; the stop path only closes the rows. The event the crash path emits at start is emitted before anything listens, so an interrupted routine is not considered for its automatic retry; most daily routines still come back through the re-arm at start.
4. **"Stopped" and "completed" do not always mean it.**
   - A stop on a heavy run changes the rows and tells the operator "stopped", but the stop signal never reaches the planning loop: goals and their tools go on until the run ends or hits its own limit. A swarm cancels the children that exist and keeps submitting the ones that become ready later. Never observed (no stop of such a run in 30 days); 46 heavy tasks were exposed.
   - A scheduled run is recorded as completed when a completion event arrives, before anything is sent and whatever the result says (a mail step that was never called is caught: one retry, then an alert). The live example is the daily outside job of 2026-12-22: its outside step did not do its job, the task ended with concerns, and the run reads completed. Five run rows from April still read "running".
   - A model failure that returns no content can be recorded as done with concerns when the last-line fallback does not apply and the error text is long; one crash shape with no text at all is recorded as plainly done. The first was not seen in 30 days; the second leaves no marker, so its zero says nothing.
5. **Detection is mostly there; delivery of the warning is the weak part.**
   - A warning whose condition began before the service's alert reader loaded (before a restart, while the service was down, or shortly after a start) is never announced as firing; only its "resolved" line may arrive. Critical alerts are exempt.
   - The outside watchdog starts its 24-hour quiet period even when the notice could not be sent; the health probe ignores the result of its send.
   - A streamed chat reply that cannot be delivered after its three attempts (formatted, plain, one shortened message) leaves only a log line: the exchange is recorded as answered, the send counters do not move, and the re-send written for this case can never run. When only the shortened message gets through, the exchange is recorded as answered too.
   - A chat channel that does not start within twenty seconds, or that gives up after five failed reconnects, stays off until the next restart while the health answer stays green. A deploy would notice the first; an unattended restart would not.
   - The health answer reads no table, so a full or damaged store still answers healthy.
   - If the host itself is down, nothing in this repository warns anyone.

**The copies.** The nightly snapshot is sound: taken online, checked for integrity before packing, the archive checked for readability. Two gaps: when packing fails the script ends before its own check and alarm, leaving a cut file under the day's name (the watchdog catches a missing or small file, not a cut one above its fixed 50 MB floor, against a store of about 570 MB); and no drill of a whole-store restore was found — only the notes have a restore tool. Recovery point: up to about 24 hours if the file is damaged, about 31 if the server is lost. Daily copies are kept for a week, so damage noticed later than that has only the weekly copies behind it. Recovery time: unproven.

**Outside services.** The main chat path's last-line fallback is wired correctly. Helper, planning and goal calls reach their fallbacks only once that model's breaker is open (five failures); the first failures of an outage come back as error text, which the planner rejects, retries once and then fails on. When a fallback engages on the adapter path only a log line is written, no trace row, so "it never engaged" cannot be read from the records. Five market-data calls carry no time limit of their own.

**Smaller gaps, each read from code.** An error in listing schedules or matching their times is only logged. The check for hung runs marks a run failed without ending it, so an automatic retry can start beside it. A swarm whose children failed can report as if all succeeded. A confirmed action leaves no record of its start, so a restart in the middle cannot be told from an action that never began. A voice or file message that cannot be fetched is dropped without a word to its sender. Both probes defer to the weekly maintenance for as long as it runs; that run has a start limit of 15 minutes, so the deferral is bounded (corrected after a re-measure: the first text said it had no upper bound).

### Where the assessment, and this review's own pack, were wrong

| Statement | Verdict | What is true |
| --- | --- | --- |
| Assessment: "Crashes, OOM kills, restarts by the service manager: 0" | NO LONGER | Fifteen failed starts in 77 s on 2026-12-22. Not a code crash: an outside probe started a service stopped on purpose. |
| Assessment: "92 process starts, all deploys or operator restarts" | INCOMPLETE | The count is right (64 this window, 15 of them the failed starts above). It was read as harmless; each start that reaches the chat connection discards waiting messages. |
| Assessment: guards present — "watchdog and health check every 5 minutes" | PARTLY | They are also a hazard: nothing marks a planned stop, so they undo one. |
| Assessment: "Scheduled runs: 144 completed" | WEAK EVIDENCE | "Completed" records that a completion event arrived. It does not say the job did its work or that anything was delivered. |
| Assessment: "2 failed tasks" | PARTLY | The count of failed tasks is right (three this window). It is not the count of failures: ten failure rows in the trace, of which seven look like first attempts later replaced by a re-run, two like one container task and its retry (reason dropped) and one a swarm; and a zero-content model failure can end as done. |
| Assessment: "a last-line fallback provider is armed" | PARTLY | True on the main chat path. Helper, planning and goal calls reach it late or not at all. |
| Assessment: "nightly offsite backup" | PARTLY | Sound when it runs; silent when its packing step fails; no drill of a whole-store restore found. |
| Assessment: "two alerts fire so often they carry no signal" | EXPLAINED | The noisiest fired for 12.7 % of the window (none of it in the last 7 days) because its threshold equals the normal share of results with concerns; the critical CPU rule waits 2 minutes where its warning waits 5; the load rule's threshold is one times the cores and its text names half the cores the host has. |
| Pack: "nothing shows anyone was told about the 06:05 failures" | PROBABLY WRONG | The outside probe acted at that tick and its log records no failed send. Delivery itself is not provable from the log. |
| Pack: the store's write settings | WRONG | The pack printed its own read connection's settings. The service uses write-ahead logging with the normal sync level and enforced foreign keys. |
| Reviewer: "a half-written copy of a note on disk can overwrite the good row" | REFUTED | The hourly walk takes the disk copy only when it is newer by more than two seconds; the row wins. |

## The ruling list

Seven decisions. Everything else in "Work ahead" needs no ruling: it makes the system do what it already says it does (which includes delivering a message that was always meant to arrive), or it changes only what is recorded.

| # | Decision | Recommended | Why | Cost / risk |
| --- | --- | --- | --- | --- |
| 1 | Keep chat messages sent while the service was down or starting: answer those up to ten minutes old normally; answer older ones with one fixed line saying they arrived during downtime and were not acted on | YES | Today they vanish without a word, at every start (about 49 in 30 days). | Small to medium; two unprotected files. The risk is an old command acted on late or a second time after a crash, so the last handled message is remembered, none is acted on twice, and nothing older than ten minutes is acted on at all. |
| 2 | After a restart cut a chat request off, tell its sender once that it was interrupted. No automatic re-run | YES | The notice already exists and has never worked. 0 or 1 such requests in 30 days: cheap insurance. | Small to medium; core files. One notice per task, also across quick restarts. |
| 3 | A scheduled run records what really happened (done · done with concerns · empty · not delivered) and you are told about the last two | YES | In this window every run reads "completed" (168 of 168; all time, 9 read not delivered and 3 failed). The daily outside job of 2026-12-22 would read "done with concerns"; about four in ten scheduled results do, so that status is a truer record, not a notice. | Small. A few more notices; readers of the old status are checked first. |
| 4 | A daily check from outside the service that the morning and the nightly routine ran. Notice only; nothing is run late automatically | YES | Nothing compares "should have run" with "did run". The morning trigger fired on 29 days and failed once; the nightly routine has no such record at all; the stored schedules missed none of 124. Insurance, not a repair. | Small. A paused routine must not alarm. |
| 5 | A written procedure for restoring the whole store, and one timed drill in a throwaway container. You handle the copy yourself | YES | The copies exist; no record shows one being used, and the only time estimate is one line without steps. | Medium; some of your time, nothing live is touched. The nightly copy also gains the host's service definition and schedule, after a check that they hold nothing sensitive. |
| 6 | Retune the alert rules: the three noisy ones, and the stale-routine rule changed to watch each daily routine on its own so that it can fire | YES | One rule fired for an eighth of the window on a threshold equal to the normal value, two fire on short spikes, and one can only fire when the path that delivers it is dead. | Small; a reload of the monitoring by you. A real load problem is noticed a few minutes later. Even retuned, the routine rule cannot see a routine that was started and then failed (rulings 3 and 4 cover that), and it is still delivered by the service it watches. Joins the threshold check already due 2026-12-26. |
| 7 | An "I am alive" signal checked from outside the host, so that a dead host or a chat-channel outage is noticed | NOT NOW | Neither warns anybody today. But the record holds one 21-minute host outage, and the fix adds an outside service or depends on your computer being on. Asked again if it recurs. | — |

Considered and **not** recommended: a second server or copying the store live to another machine (no failure in the record justifies it); a job queue or a second scheduler; running every missed job late automatically (a late pre-market scan is wrong content); a general automatic retry for chat requests, or re-running a confirmed action after a crash (repeating an action is the larger risk); a health answer that reads "down" on a model or chat-channel fault (the probes would restart the service for outside problems); tightening the service manager's start limit (the endless retry is what brought the service back on 2026-12-22); ending the process on an unhandled rejection; a stricter sync level for the store (slower writes to save the last moments before a power cut); a separate alert-routing stack (the same single chat channel sits at its end).

## Rulings

All seven were answered by the operator on 2026-12-23 (03:12 to 03:15 UTC), one at a time.

| # | Answer | What follows |
| --- | --- | --- |
| 1 | Yes | Built in batch R5. |
| 2 | Yes | Built in batch R4, item 1. |
| 3 | Yes | Built in batch R4, item 2. The notice for a run that failed or was not delivered is sent even when the day's message budget is used up; ordinary content stays under the budget. |
| 4 | Yes | Built in batch R1 as a fifth item, inside the outside watchdog; it needs no schedule line. |
| 5 | Yes | Built in batch R6; the operator handles the copy. |
| 6 | Yes | Built in batch R7, with the threshold check due 2026-12-26; the operator reloads the monitoring. |
| 7 | Don't build | Not built. Asked again only if a host outage recurs. |

## Work ahead

Each piece: builder → separate auditor → commit → (deploy where needed) → proof on the real system. No piece changes a prompt or a tool description, so none needs the paid check; R2 item 6 puts a failure reason where an automatic retry can read it and is checked for exactly that before it is built. Pieces that are scripts the host's schedule runs are live when placed and need no deploy; they are proven in a throwaway container first. Pieces marked (core) touch files the repository protects; they are built in a scratch copy and placed by the lead after the audit, like every earlier piece on those files.

### Batch R1 — The outside scripts (no ruling, no deploy)

1. A maintenance hold with an expiry, honoured by both probes (when it runs out the probes act as before and their usual restart notice follows); the probes also stop starting a unit that is switched off; the repair steps the deploy prints use the hold (core, as a second step). Proof: a throwaway container with the four states (stopped, held, hold run out, crashed); then the next library install shows no start by a probe.
2. (core) The nightly copy fails loudly: pack under a temporary name, check, then rename; an alarm on any failed step; a line when an expected part is missing; the watchdog compares the size with the previous copy instead of a fixed floor. Proof: a throwaway container with a small full disk; then a normal night.
3. The probes' quiet period starts only after a notice was really delivered; a failed send is logged. Proof: a throwaway container with a stand-in endpoint that fails, then answers.
4. The check on the operator's computer fails on a stale copy instead of warning; the printed restore hint of the weekly cleanup names all three store files. (A third item, a correction of the sentence on pre-migration snapshots, was dropped: checked against the code, that sentence is right.)
5. (ruling 4) The daily check that the morning and the nightly routine ran.

### Batch R2 — Small in-process fixes (no ruling, one deploy)

1. An automatic retry of a failed routine or schedule registers its delivery again (today the retry can succeed and its text reaches nobody).
2. Lost schedule runs are closed at start and on each poll, and after an exhausted mail retry; the five rows from April are closed.
3. The schedule poller reports its own failure instead of logging it.
4. The alert reader announces a warning that was pending before a restart.
5. (core) A moved note's old copy on disk is removed (today the hourly walk brings it back as a second note; three moves and at most ten such pairs on record).
6. The container runner keeps the reason for a failure (two of two failures carry none).
7. A time limit on the five market-data calls, set above the slowest answer on record (23 seconds).
8. The chat channel: a start that fails is stopped cleanly and retried, and so is a channel that gave up reconnecting; the handler is attached before the connection opens; task results are listened for before messages are accepted (core for the last part).
9. A streamed reply that cannot be delivered is counted like any other send, so the existing alerts can see it. A re-send is not built yet: it could repeat the start of a reply that partly arrived.
10. The sender is told when a voice or file message could not be fetched.

### Batch R3 — A stop means stop (no ruling; core)

1. The stop signal reaches a heavy run's planning loop and its goals; a goal that ran out of time is really ended; a swarm checks the signal after planning, on each poll and before each new child.
2. The check for hung runs ends the run before it marks it failed, and no automatic retry is offered when the failed run may already have acted.
3. One message for a chat stop instead of two.

### Batch R4 — Truthful endings (core; rulings 2 and 3 for the first two items)

1. (ruling 2) The interruption notice, for a stop and a crash alike.
2. (ruling 3) The scheduled run's real status and the two notices.
3. Zero-content model failures: counted and marked on the trace record (one marker on both shapes). Recording them as failed would start automatic retries, so that step is put to the operator with the count.
4. A swarm with failed children says so.
5. A confirmed action records its start and its end; a start without an end is named in the interruption notice of ruling 2, never run again.

### Batch R5 — Messages during downtime (ruling 1)

1. A message sent to the chat channel while the service was down is kept and answered after the start. An update that is delivered a second time is acted on once. A message that arrives more than ten minutes late is not acted on: the sender gets one line that says so and can send again what is still needed.

### Batch R6 — Proof of recovery (ruling 5)

1. A written restore procedure for the store, and a practice kit that restores an archive inside a throwaway container with no network. The timed practice run on a real archive is the operator's step; its result goes into the procedure's record table.
2. Open, asked first: whether the nightly copy should also hold the service definition and the schedule lines.

### Batch R7 — Alert rules (ruling 6; with the threshold check due 2026-12-26)

1. Three noisy alert rules are retuned against their recorded numbers; the operator reloads the monitoring.

### Waiting for a count before any build

- Fallbacks for helper, planning and goal calls on the first failures of an outage: first record how often such a call returns an error text.
- A failure event for a run that throws (0 seen in 30 days; it would start new automatic retries).
- A shorter time limit for small helper calls (the only limit today is fifteen minutes): first measure how long they really take.
- A counter for a tool server that hangs without exiting (never seen; a hung call costs 60 seconds today).
- An alert on repeated refused model access: it needs a counter first.
- A store check in the health answer: first decide what the probes should do with it (a restart does not mend a full disk).
- A scheduled job with an outside step proving itself by its own receipt: one such job on record; decided after ruling 3.
- A full re-send of a streamed reply that failed: after batch R2 has counted how often it happens.
- A check inside the service for missed runs of the stored schedules (0 of 124 missed; ruling 4 covers the two daily routines from outside).

## What this review did not answer

- How many chat messages were discarded at the starts, and how many streamed replies failed to send: nothing counts either. Batches R2 and R5 start counting.
- Whether the notices of 2026-12-22 06:05 UTC were delivered; the log shows only that no send failed.
- Whether a warning has a second way out when the chat channel is down: the settings that would enable one were not read.
- How long a whole-store restore takes (ruling 5).
- Whether a confirmed action that ran into its time limit, and was reported as an error, had in fact happened.
- How often a helper call returned error text, and how often a contentless crash was recorded as done.
- Whether the container branch of the heavy runner, which does end a run on a stop, is switched on.
- The journal zeros for failed channel starts, failed stream sends and engaged fallbacks: none of those lines has ever been seen non-zero here, so they prove little.
- Five notes on credential handling, process isolation and data exposure surfaced on the way; they are passed to the Security and privacy dimension, detail off-repo.

## Next

Batch R1 starts now; it needs no ruling and no deploy. The seven rulings go to the operator one at a time. Re-score Resilience after the proofs.
