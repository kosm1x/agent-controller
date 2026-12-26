# November Assesment — dimension 4 (MEMORY): review and ruling list

> Opened 2026-12-23 on the operator's instruction, ahead of the close of dimension 3 (whose dated proofs keep arriving on their own), and reviewed the same day at `main` `161c6978`; the live build is `64ada095`. Read-only: nothing in `src/`, `scripts/` or the live host was changed. This file ends at the ruling list; nothing that needs a ruling is built until the operator rules.
> Parent: `docs/planning/november-assesment-2026-11-09.md` (§4 Memory, score 6). Queue: 4pa. Earlier work this builds on: queue 4bk (the comparison with an outside memory project and the operator's purpose of 2026-11-06: improve memory and recall over time, and make continuity a proven strength), 4bn, 4bt, 4ce.

## Method

Six sub-dimensions (inside a conversation and across the day · long-term recall into the prompt · the yardstick · what is written and how it ages · the notes · wrong memory, corrections and forgetting), each worked the same way:

1. A fresh reviewer (no shared context) with the code, a pack of live measurements and the instruction to verify, extend and size — not to confirm.
2. The orchestrator ran every live count itself (read-only: numbers, names, timestamps, lengths; no stored text was read by anyone) and re-read the lines the main claims rest on. Twenty-eight re-counts; several changed the picture, and they are marked below.
3. Two separate adversarial verifiers tried to break the 27 load-bearing claims. None was broken; 8 held as stated and 19 held only with narrower wording, and the narrower wording is what stands below.
4. A second reader then checked this document against the reports and the counts. It returned twenty corrections and five omissions, all folded in; two of them changed a ruling (the shorter age limits in ruling 1, and the risk of the cut in ruling 2).
5. Only what survived is below. Where a reviewer's finding was not put to the verifiers, the text says so.

No test, typecheck, build or replay was run by anyone; every failure scenario is read from code and counted on the records. All numbers are for the 30 days to 2026-12-23 unless a line says otherwise. Security and privacy notes are stated as categories only; detail is kept off-repo.

### Words used

- **Thread**: the last exchanges of the running conversation, sent to the model with every message.
- **Recall**: text that the system looks up in its stores and adds to the prompt without being asked.
- **Bank**: a compartment of the conversation store. The main chat bank holds the exchanges with the operator; the operational bank holds lessons about how tasks went, and stored reports.
- **Search by meaning / vector**: a search that compares the sense of two texts through a list of numbers (a vector) computed for each stored row. **Search by words** compares the words themselves.
- **Extracted facts**: short statements a nightly step distils from the day's exchanges. **Profile facts**: lasting statements about the operator and their projects.
- **The hosted search table**: a second, hosted copy of the notes with their vectors, which also holds rows distilled from chats.
- **The floor, the tombstones, the carry-over**: three additions of November that so far only observe. The floor would drop recalled rows that share no rare word with the message; a tombstone marks a fact as replaced or expired so that stale copies can be filtered; the carry-over would bring unfinished work into the next conversation after a gap.
- **Planner, heavy runner**: the parts that handle long, multi-step tasks, as opposed to ordinary chat.
- **(core)**: the piece touches files the repository protects; it is built in a scratch copy and placed by the lead after the audit.

## Bottom line

**Jarvis keeps nine months of conversations and recalls the last one. The weakness is not that recall is noisy; it is that recall cannot reach back, that the number meant to judge it measures something else, and that memory ages by deletion.**

What is sound at the core: the conversation thread (the last 15 exchanges, rebuilt from the store after a restart or a night); the nightly fact extraction with its protection of stated preferences; the notes store with its always-sent rules; the operator's forget command; the split that keeps recalled text out of the cached half of the prompt. Recalled text is small: a few thousand characters a turn. The gaps in each are below.

Eight findings carry the review.

1. **Recall does not reach back.** Search by meaning over the conversation store reads only the newest 500 rows of a bank and channel; the number is fixed in code. The main chat bank holds about 12,160 rows since March; the newest 500 reach back 33 days. An older row can be found by shared words only, taken from the first six kept words of the message; such a row can reach at most half the maximum score, and a weight for recency is then added on top (0.8 for a new row, 0.4 at six months). Together these push an old row out whenever a few recent rows are close in meaning — the likely reason for the count that follows, though the code alone does not prove it. Counted on the records: of 1,828 conversation items that recall returned in 30 days, 1,823 were less than a month old, 5 were one month old, and none was older. A fact extracted from an old exchange can still be found by meaning; the exchange itself, in practice, cannot — and the model's own memory search runs through the same window. How often an old exchange was needed and missed is not counted yet (finding 4).
2. **The slots that are filled are partly wasted.**
   - 570 of those 1,828 items (31 %) were less than a day old when recalled, so they were very likely already in the thread the model had in front of it; 59 % were less than a week old. Whether each one really was in the thread was not counted.
   - An exchange judged noteworthy is stored twice in the same bank, once whole and once clipped, and both can be recalled: second copies are 279 of the 1,828 items (15 %), and 194 of 374 recalls (52 %) held at least one. Whether the original came back beside its copy was not counted.
   - Every owner turn that goes through the full pipeline also recalls up to three rows from the operational bank, with no filter by kind; the planner filters the same bank by tag. Counted by item, 15 of 888 were echoed in the reply (1.7 %). That count is the weak number of finding 3, so it is a reason to test these rows, not a proof that they are useless.
   - The block labelled as key facts, on the ordinary chat path, is in fact about eight of the newest exchanges, each cut to about 150 characters.
   - In practice recall always returns something (0 empty results in 885): the best row of each search always passes the keep threshold. An empty result is possible in code, but it did not happen.
3. **The "used" number cannot carry a decision, in either direction.** It marks a recall as used when the reply repeats an 80-character fingerprint of a recalled row, or shares four or more distinctive words with it. The words of the question itself are not set aside, and the first fingerprint of a stored exchange begins with the operator's own earlier message — so a reply on the same topic can score as "used" by resemblance alone.
   - It can credit text the model never received: one of the two fingerprints of a long row is taken from the middle of the stored row, while the prompt gets only its first 400 characters.
   - The row is written before the recalled block is cut to size, dropped for lack of room or lost to a time limit, so a recall the model never received can still be marked used.
   - It is checked only within 60 seconds of the recall. Every one of the 1,090 checked rows was checked inside that minute; of the 43 chat turns that ran longer (11 % of 378), exactly one has a recall row attached. The longest, most tool-heavy turns are outside the number.
   - Past similar cases are logged but never shown to the model, and still score 42 % "used" (by item). That figure measures how much a new reply resembles an old one on the same topic, which is also what it measures for the sources that are shown.
   - Measured on 2026-12-23 (see Measurement records): the number is far above random chance for three of the four sources, so "coincidence" was too strong a word; it still cannot show use for any of them.
   - 174 recalls from the operational bank were never checked at all; by their size they come from the planner and the heavy runner (an inference, the caller is not recorded). 131 of them, with 28 others, fall in one nightly hour, 05 UTC. The notes route and the key-facts block leave no row.
   - So the assessment's sentence "most of what is recalled is not used, so it is prompt noise" is not supported, and neither is "the precedents source has the best use rate".
4. **Nothing measures a miss.** There is no count of things Jarvis should have remembered and did not. The feedback record for the window holds 1 negative and 2 rephrased messages among 369. The only measure of misses is a synthetic bench that runs outside production and was last run in early November.
5. **Memory ages by deletion.**
   - Extracted facts carry a lifetime (project and decision 90 days, event 30) and are deleted when it runs out, with no archive; only the operator restating the fact extends it, being recalled does not. Of 520 live facts (103 of them have no end date), 60 fall due in the rest of December and **199 in January 2027**; most are project facts that are not known to be false, only unconfirmed. The exchange a fact came from stays in the conversation store, where finding 1 applies to it.
   - Conversation rows are deleted by age and kind, with their vectors and search entries: ordinary chat rows at one year, lower-trust rows — the stored reports among them — at 180 days, the lowest at 60 days; one protected bank is never pruned. This is read from the tests of a file closed to this review; whether that file archives or exports a row first, and when it runs, could not be seen. The oldest of the 217 lower-trust rows in the operational bank is 178 days old, which fits a delete that already runs. The first chat rows reach one year about 2027-03-25; about 3,300 rows were written in March and April 2026.
   - Profile facts never age and are presented to the model as confirmed: 104 of 141 have not been touched for 90 days, and nothing in the prompt shows the model how old one is (a tool lists their dates, when called).
6. **Nothing carries a date.** A recalled exchange, an extracted fact, a profile fact and a search result all reach the model without the day they were written; where they come from is said once for a whole block at best. A state from March and yesterday's correction of it look alike. One reviewer also found that a relative date ("tomorrow") can be stored a day late, because the extraction runs after midnight (not put to the verifiers).
7. **A correction reaches one store at best.**
   - The old value stays in the conversation store, often in a note, and in a second set of facts that a background step distils into the hosted search table from long or tool-heavy exchanges — Jarvis's own reply included — with no means found to supersede or retire them. How many such rows exist could not be counted: this review had no read access to that table.
   - The model's tool for forgetting acts on a store that no prompt reads; it was not called once in the window. Other tools can retire a profile fact or delete a note; none exists for an extracted fact or a stored exchange. The operator's forget command is careful and tested; which stores it covers is part of ruling 5.
   - When a restated fact differs only by a figure, the older sentence can win and have its life extended (the code allows it; how often it happens was not measured). A fact that is reworded keeps its first date, so a just-confirmed fact can sort as old.
   - "Clear the conversation" empties only what is in memory at that moment: recall and the facts can bring a cleared exchange back on the very next turn, and after a restart or a day of silence the thread itself is rebuilt from the store.
   - Two further reviewer findings, not put to the verifiers: a reply that was blanked in the thread as unsafe is still stored whole, and a bare "no, that is wrong" is acknowledged but not kept.
8. **Jarvis cannot always find what it wrote in its notes.**
   - Note search requires every word of the query to be present; one absent word gives nothing, and the only second try is a match on the whole query as one literal phrase. A bare file path is found that way; a path mixed with other words usually is not, because dots and slashes are removed and the parts glued together. The standing instructions name reading, writing and listing notes, but not searching them (a reviewer's finding).
   - Search by meaning sees one vector per note, built from its first 8,000 characters, while notes grow at the end: 610 of 1,494 notes are longer than that, and 7.1 of the 15.3 million characters of note text lie past the mark (search by words still covers the whole note). A failed embedding writes an empty vector over the good one, and nothing repairs it until the note is next edited or a manual repair is run.
   - The only automatic route from an ordinary note into a chat turn (rules and project notes have their own) gives at most two notes, each as a title and its first 200 characters, without its path; it gave up at its 1.5-second limit in 30 of 136 logged runs (14 days) and leaves no record that would show whether it helps.
   - Reading a long note returns its first 30 headings and its oldest part, marked as cut; headings after the thirtieth are left out without a word, so the newest sections are the ones that go unseen.
   - A reviewer also found that a deleted note can live on in the second copies when the delete there fails, because the failure is not reported (not put to the verifiers).

**The thread.** What Jarvis sends unprompted — scheduled reports, briefings — is not part of the thread, so a short answer to a report ("expand point 2") reaches the model without the report; such messages are stored, but in the bank the thread is not rebuilt from. Jarvis can fetch the report with a tool if it thinks to, and recall may bring back its opening lines; nothing points the next turn at it, and a quoted reply loses the message it quotes. Reports go out daily; how often the operator answers one was not counted. Earlier turns carry no times and only the current message is dated, so after a night or two weeks the dialogue reads as continuous. Four other gaps are real in code and rare on the records: a request cut off by a restart (0 in the window), failed (1) or cancelled (7) requests missing from the live thread, a message that arrives while another is running (1), and a very long operator message replayed for fifteen turns (7 of 364 over 3,000 characters). The line the day log gets at the end of a session always says "completed", whatever happened (a reviewer's finding).

**The observe-only switches of November.** By the assessment's record three were armed on 2026-11-07 with a readout planned a week later; no readout is on record, and none had a written pass mark. Two of the three cannot be read out from what they recorded: the floor and the tombstone traces count candidates before the final cut to the result size, so "in 421 recalls everything would have been dropped" is an upper bound, not a count (the 379 recalls where nothing would drop are exact). They can be decided by replaying stored recalls offline over a copy. The third, the carry-over, keeps the first 600 characters of each exchange, which is the request, not the point where the work stopped.

**The change of model on 2026-12-22.** The "used" share fell on all sources in the two days since, including the one the model never sees, and replies became about a quarter shorter (2,579 to 1,924 characters on average). A change in how replies are worded is the likelier reading; "the new model uses memory less" is not shown. Finding 3 is why this cannot be settled from the number.

### Where the assessment, and this review's own pack, were wrong

| Statement | Verdict | What is true |
| --- | --- | --- |
| Assessment: "used in the answer 28.2 %" | MISLEADING | It includes a source the model never sees, leaves out nearly every turn longer than a minute, and counts shared wording, not use. |
| Assessment: "most of what is recalled is not used, so it is prompt noise" | UNSUPPORTED | The number cannot show it. What the records do show is narrower: a third of recalled items are less than a day old and so very likely repeat the thread, and 15 % are second copies. |
| Assessment: "the precedents source … has the best use rate" | MISLEADING | It is never shown to the model; its rate is the resemblance between an old reply and a new one. No code exists to put it in a prompt. |
| Assessment: "storage and consolidation are sound and honestly instrumented" | PARTLY | Storage is sound. Consolidation deletes facts and rows on a timer whether or not they are still true, and the instrument has the faults of finding 3. |
| Assessment: "the improvements built in November only observe" | TRUE, AND WORSE | Two of the three cannot be read out from their own traces, and none had a pass mark. |
| Pack: use per recalled item 19.7 % / 9.6 % / 61.6 % | WRONG UNIT | Those divided fingerprints by items and pooled the two conversation banks. By item and by bank: main chat bank 27.4 %, operational bank 1.7 %, facts 8.8 %, precedents 41.9 %. |
| Pack: "recalled text per task: median about 2,000 characters" | WRONG | That measured the stored fingerprints. The recalled text itself is estimated at about 4,000 to 5,000 characters a turn; nothing records it. |
| Pack: "in 421 recalls everything would have been dropped" | UPPER BOUND ONLY | See the observe-only switches above. |
| Pack: "only fast tasks have recall rows" | ARTEFACT | Other runners receive the same recalled text; the task is written on a row only by the chat check. |
| Pack: turns in the facts store "kept 7 days" | WRONG | They are consumed nightly; seven days is only the sweep for leftovers. |
| Pack: the nightly note-copy lines "all carry a warning word" | HARMLESS | Fourteen of fourteen say zero errors; the word is part of the normal line. |
| An older plan: "the average turn takes 77 seconds" | OUTDATED | 38.5 seconds in this window. |
| Queue 4bk: "the rebuilt thread has no age limit" | OUTDATED | It is bounded to 14 days and the newest 3,000 rows. |

## The ruling list

Eight decisions. Every piece in "Work ahead" names the ruling it waits for. The only pieces that wait for none are measurements that change nothing, and they are marked as such.

| # | Decision | Recommended | Why | Cost / risk |
| --- | --- | --- | --- | --- |
| 1 | Nothing in memory is deleted for age alone: a fact or a conversation row that runs out moves to an archive that recall does not read. Only the forget command deletes | YES | 199 facts fall due in January; stored reports and other lower-trust rows very likely already go at 180 days; the first chat rows follow in March. None is known to be false. An archive keeps the way back open at almost no cost. | Small. An archived fact is kept but no longer recalled: Jarvis still stops mentioning it, and bringing one back is a later decision. The archive holds private text, so the forget command must cover it. The conversation part needs a read of a file closed to this review first. First piece to build: facts run out every night. |
| 2 | Recall reaches the whole conversation store, not the newest month, together with a relevance cut so that old noise does not come with it; an exchange already in the thread is not recalled again; operational lessons reach a chat turn only if a replay shows they earn the place. Proven by an offline replay before any of it goes live | YES | Findings 1 and 2: nothing older than two months was returned in 30 days. This is the largest gap found for "remembers over time"; how often it hurts is not counted yet, and the replay counts it. | Medium. Search time on the single process is measured first (a recall takes about 0.4 s today). A cut can also remove the one line that was wanted: an earlier bench run showed a loss of this kind, and two reports size it differently, so the pass mark is written before the replay. An empty recall becomes possible and is correct. |
| 3 | The model is told what it is looking at: every recalled item shows its date; a profile fact not confirmed for 90 days shows the month it was last confirmed; earlier turns show who spoke and, after a gap, how long ago; the block labelled key facts is built from confirmed facts or left out | YES | Finding 6. Without a date the model cannot prefer the newer of two values, and after a night it cannot tell that time has passed. | Small code. It changes wording the model reads, so it needs the paid check (about $15–19). Whether the model then obeys a date is proven on answers, not assumed. |
| 4 | Jarvis's own reports and briefings count as part of the conversation: the newest one or two stay in the thread as a short head with a pointer to the stored report | YES | A reply to a report reaches the model without the report. Reports go out daily; how often they are answered is not counted. | Medium; core files. A report must not crowd out the 15 exchanges, and a rating word answered to a report must still be recognised. May need the paid check. |
| 5 | One way to see, correct and forget what is remembered about a topic, across all stores, reporting per store what was changed and what could not be; the operator's forget command covers every store, the hosted rows and the archive included; a changed figure counts as a correction | YES | Finding 7: today a correction changes one store and nobody can list what is held on a topic. | Medium; a tool the model reads, so it needs a paid check of its own, later than the one of ruling 3. Built after rulings 1 to 3. |
| 6 | The "used" number stops deciding anything until an offline baseline says what it is worth; the floor and the tombstones are each decided by an offline replay with a pass mark written beforehand; a count of misses is built | YES | Findings 3 and 4. The decisions on the precedents source and on ranking rest on that number; the floor and tombstone traces have a fault of their own. | Small to medium; offline scripts over a copy of the store, no deploy. You label about a hundred sampled cases once (your time; the text stays with you). |
| 7 | Stop the background step that distils "facts" from long or tool-heavy exchanges — Jarvis's own reply included — into the hosted search table (or limit it to the operator's words) | NOT YET | It can turn Jarvis's own wording into remembered fact with no means found to correct it; but how many such rows exist and how often they come back could not be counted. | One count that you run decides it. Stopping the step would also remove whatever those rows add to search today, which is equally uncounted. |
| 8 | Notes: search gets a softer second try, marked as partial, when every-word finds nothing, and finds a path that comes with other words; reading a long note shows its newest part as well; a failed vector never erases a good one; the standing instructions name search | YES | Finding 8. The notes are where Jarvis keeps its own work, and the newest part of a long note is the part most often wanted. | Small. The wording parts join the paid check of ruling 3. |

Considered and **not** recommended: a new memory product or a second store (reach, dates and the cut are the gaps, not the store); switching on the precedents source (a new build and a paid check for a number that shows resemblance); feeding "used" into ranking before the baseline exists; a model judging every turn's memory use (a running cost before the free replay is read); a longer thread buffer (more uncached text, and it fixes none of the findings); injecting the day log (short fragments that repeat the thread); deleting or archiving logs by size (the day log is the only record of work); expiring profile facts automatically (identity facts are durable; show their age instead); rewriting old conversation rows (they are the record; filter at read); a detector of contradictions across stores (no measured failure that dates and one correction path would not cover); clearing the little-read graph and empty tables (against a standing ruling, and they cost almost nothing).

## Rulings

One at a time, in the operator's words.

| # | Date | Answer | What follows |
| --- | --- | --- | --- |
| 1 | 2026-12-23 (evening, Mexico time) | "Yes" | Batch M2 is in work: the facts archive first, the conversation rows second. |
| 2 | 2026-12-24 (morning, Mexico time) | "Yes" | Batch M3 opens. Nothing of it goes live before the offline replay of stored recalls passes the mark written down for it beforehand. |
| 3 | 2026-12-24 (morning, Mexico time) | "Yes" | Batch M4 opens: dates and labels on what the model reads, shipped only after the paid check passes. |
| 4 | 2026-12-24 (morning, Mexico time) | "Yes" | Batch M5 opens: delivered reports stay in the thread as a short head with a pointer; built in a scratch copy because it touches core files. |
| 5 | 2026-12-24 (morning, Mexico time) | "Yes" | Batch M7 opens after the three earlier builds: one path to see, correct and forget across all stores, with a paid check of its own. |
| 6 | 2026-12-24 (morning, Mexico time) | "Yes" | The "used" number decides nothing. Batch M1 items 3 to 5 open: the count of misses, the counters inside the service, then the recall check bound to its task. |
| 7 | 2026-12-24 (morning, Mexico time); closed 2026-12-26 (midday, Mexico time) | "Leave it open for now"; at the reminder: "Yes. Write the count script"; after the count: "No" | Closed: the background step stays as it is and nothing is removed. The operator ran the count once, numbers only: 13,307 rows in the hosted search table; 8,101 of them (61 %) are distilled facts, 3,883 of those marked stale, 978 ever returned by a search, about 13 % of all returns, 693 written or changed in December. The question put was whether to stop adding new rows of that kind and keep the existing ones; the answer was no. The count says how often such rows came back, not whether those returns were useful. |
| 8 | 2026-12-24 (morning, Mexico time) | "Yes" | Batch M6 opens: notes search and reading; its wording parts share the paid check of batch M4. |

## Measurement records

### 2026-12-23 — Batch M1 item 1: what the "used" number is worth

Offline, over a private copy of the store, counts only. Built by one agent and audited by a separate one, which reproduced every figure and showed the instrument can fail: with replies shuffled across turns the number collapses to chance. The replay uses the service's own matching rule and agrees with the stored flag on 99.89 % of 8,978 checked recall rows (late September to 23 December). Each row was scored against four replies: the turn's own; twenty replies of similar length from other days; the turn's own with the question's words removed; and, where they exist, replies of other turns that recalled one of the same items ("same subject").

| Source | Rows | Own reply | Random reply | Own reply without the question's words | Same subject (own reply on those rows) | By the mark written first | After the audit |
|---|---|---|---|---|---|---|---|
| Main chat bank | 2,454 | 42.3 % | 2.8 % | 30.0 % | 39.9 % (53.0 %) | keep | weak, unstable |
| Facts | 2,523 | 17.5 % | 2.2 % | 6.2 % | 12.3 % (16.0 %) | weak | retire |
| Operational bank | 2,478 | 2.9 % | 0.3 % | 0.6 % | 5.5 % (6.3 %) | retire | retire |
| Past similar cases (never shown to the model) | 1,523 | 53.4 % | 4.9 % | 44.1 % | 48.8 % (70.0 %) | keep | weak |

What it settles:

1. **The number is not chance.** For three sources the own reply matches eight to fifteen times as often as a random reply. Finding 3 said a reply could score "by resemblance alone"; against random text that is wrong, and it is corrected here.
2. **The number cannot show use.** The source the model never sees passed the mark, with the largest margin. The mark, written before the run, had no rule for that case; that is a flaw in the mark, reported as such and not repaired after the fact. The audit then found that one query, repeated 370 times over three days of September, makes that margin: without it the source stands 4.1 points above a same-subject reply. What the number measures is "recall found text on the reply's subject".
3. **Operational lessons almost never match a chat reply** (2.9 %; 0.3 % by chance), and where they do it is no more than a same-subject reply would (0.7 points apart, interval includes zero). This is the firmest result and it supports the third part of ruling 2.
4. **For facts, most of what counted as "used" is the question's own wording**: 17.5 % falls to 6.2 % once the question's words are set aside.
5. **For the main chat bank the margin over a same-subject reply is unstable**: 13.1 points on the 17 % of rows where it can be computed, 0.7 when only earlier replies are taken and 24.0 when only later ones are (later replies were themselves shown related text).
6. **The old number describes fast replies only**: 5,230 of all 17,060 recall rows were never checked, because the reply came more than a minute after the recall.

Limits: the same-subject comparison exists for 17 to 28 % of rows of three sources (recalled items are recorded only since 8 November); intervals widen when days, not rows, are resampled; 2,852 older rows were left out because their turn is no longer stored.

Consequences: no decision rests on this number as a measure of use. As a coarse sign of relevance it ranks the operational rows last by a wide margin and says nothing finer. Rulings 2 and 6 stand as written. Batch M1 item 5 changes its condition (below).

## Work ahead

Each piece: builder → separate auditor → commit → (deploy where needed) → proof on the real system or, for an offline piece, on a copy of the store. Pieces that change wording the model reads go through the paid check: one run for the dates, labels and notes wording of rulings 3 and 8, and very likely a second, later run for the tool of ruling 5 and for the carry-over. Each batch names its ruling.

### Batch M1 — Measure first

1. (measurement, waits for no ruling) Offline baseline for the "used" number, over a copy: each stored fingerprint scored against the turn's own reply, against replies of other days of similar length, and against the own reply minus the question's words. Pass mark written first: where the difference from chance includes zero, the number is retired for that source. This also settles the precedents source, for which nothing else is proposed. **Done 2026-12-23: see Measurement records; the source is settled as "measures resemblance, decides nothing".**
2. (measurement, waits for no ruling) Offline replay of stored recalls over a copy: with the floor and the tombstones off and on, with the wider reach of ruling 2, and with and without the operational rows. It counts rows lost, rows gained, recalls newly empty and search time. Pass marks written first.
3. (ruling 6) A count of misses, over a copy: later messages that restate an older stored fact which was not among that turn's recalled items; turns where the model searched its memory itself; the feedback signals. The operator labels a sample once.
4. (ruling 6; one deploy, nothing the model reads) Counters inside the service: which caller made each recall; a record for the notes route and the key-facts block; a trace line when the recalled block is dropped for lack of room or times out (today only a log line and a counter); the size of the thread; labels on the model calls that write memory.
5. (ruling 6, and only together with the count of misses of item 3, since item 1 showed the number measures relevance and not use; core) The recall check is bound to its task and to the turn's real length. It breaks the trend line of the old number, which is why it waits.
6. (ruling 7) One count on the hosted search table, run by the operator.

### Batch M2 — Nothing is lost for age (ruling 1)

1. Facts move to an archive before the nightly prune removes them. Proof: archived equals pruned, each night. First build of the dimension.
2. Conversation rows of every kind and age limit move to an archive instead of being deleted. The file that deletes them was closed to this review, so a read of it comes first; the 180-day rows are the urgent part, the chat rows have until March 2027.

### Batch M3 — Reach and clean slots (ruling 2; each item goes live only if the replay of M1 item 2 passes its mark)

1. Search by meaning over the whole bank; the six search words chosen by rarity instead of position.
2. A relevance cut calibrated on the replay, so that an empty recall is possible.
3. An exchange already in the live thread is not recalled again; an exchange stored twice counts once (the second copy stops being written).
4. Operational lessons reach a chat turn only when they are tagged as lessons and pass the cut; the planner and the heavy runner keep theirs.
5. Each recall gets its own time limit, so that one slow search does not cost the whole block.

### Batch M4 — Dates and labels (ruling 3; the first paid check)

1. Dates on recalled exchanges, facts and search results; the month of last confirmation on old profile facts.
2. Earlier turns in the thread carry who spoke, and one line says how long ago the previous exchange was after a gap.
3. The key-facts block is built from confirmed facts, or left out when the thread is loaded.
4. A fact takes the day of the exchange it came from, not of the nightly run; a reworded fact takes the date of its confirmation.

### Batch M5 — The thread (ruling 4)

1. (core) Delivered reports in the thread: a short head and a pointer to the stored report, not the full text. The quoted message of a reply is passed on, capped and treated as outside text.
2. (core) "Clear the conversation" lasts: a stored cut-off that the rebuild, the carry-over and recall respect.
3. (core) A request is held in the thread from the moment it arrives, so that a failed, cancelled or interrupted one is still there on the next turn. Rare on the records; built with item 1 because it is the same code.
4. The carry-over keeps the head of the request and the tail of the reply; then it is replayed offline; then its switch comes back as a ruling of its own, with a paid check.
5. The end-of-session line in the day log states what happened.

### Batch M6 — The notes (ruling 8)

1. Search: a softer second try when every-word finds nothing, marked as partial; a path is matched also when other words come with it; words joined by a dot or a slash are split instead of glued; titles weigh more; the standing instructions name search.
2. Vectors: a failed embedding never overwrites a good vector; tags and conditions survive an append; a failed delete in a second copy is reported; a count-only check for notes present in one copy and not the other.
3. Reading a long note shows its first and last headings, says how many were left out, and adds a short view of the tail.
4. Several vectors for a long note — only if the record of M1 item 4 shows the automatic route delivers.

### Batch M7 — Corrections (ruling 5)

1. The operator's forget command covers every store and names, per store, what it removed and what it could not reach. — Live 2026-12-26 for the hosted copies of notes as well.
2. A restated fact whose figure changed is treated as a correction, never as a confirmation of the old sentence. — Live 2026-12-26.
3. A reply that was blanked in the thread as unsafe is not stored whole; a bare "that is wrong" is kept as a correction signal. — Measured on 2026-12-26 and not built: of 9,259 stored exchanges 138 (1.5 %) hold a reply the check flags, and one explicit negative was recorded in 30 days.
4. The one see / correct / forget path. — Live 2026-12-26 for seeing and forgetting: a read-only listing of what is held about a topic, store by store, and the forget of one listed item, always behind a confirmation card and refused in unattended runs. An item is not corrected in place; a correction is still made by restating the fact (item 2). Proof by real use is owed.

### Waiting for a count before any build

- The background fact step (ruling 7): the operator's count, M1 item 6. — Counted 2026-12-26 and ruled: it stays (Rulings, row 7).
- The floor and the tombstones: the replay, M1 item 2.
- The carry-over: its own replay, M5 item 4.
- The precedents source, and any use of "used" for ranking: the baseline, M1 item 1.
- Letting use extend a fact's life: the baseline, M1 item 1; until then an archived fact comes back only by being restated.
- Several vectors per long note: the record of the notes route, M1 item 4.
- One item about what may be written to the profile: passed to the Security and privacy dimension.

## What this review did not answer

- How often an old exchange was needed and not recalled: M1 item 3 counts it.
- How many expired facts were still true, and how many profile facts are wrong: only the operator, or the replay with labels, can say.
- How often an old value was actually used after a correction: the bench measures whether it arrives, not whether the model picks it.
- The hosted search table: its counts (extracted rows, stale rows, missing vectors) and the ranking function that runs inside it.
- The share of note searches that return nothing: the queries are stored text, which this review did not read.
- The deletion rule for conversation rows is read from tests; its source file, the schedulers and the control command were closed to the reviewers, so its live thresholds, its schedule and any archive step are unknown. Whether the nightly copies could give a deleted row back was not checked either.
- Whether a readout of the November switches was ever recorded somewhere this review could not open.
- Whether the model obeys a date when it has one: ruling 3 is proven on answers, not on arrival.
- Six reviewer findings were not put to the verifiers and stay claims until a builder reads the lines: the date stored a day late, the bare negative reply, the blanked reply stored whole, the deleted note that lives on, the session-end line, and the missing mention of search in the standing instructions.
- Eleven notes on personal data in public code, message fragments in logs, the origin of remembered text, the reach of the forget command and credential handling surfaced on the way; they are passed to the Security and privacy dimension, detail off-repo.

## Next

The two measurements of batch M1 (items 1 and 2) start now; they read a copy, change nothing and decide nothing by themselves. Item 1 is done (record of 2026-12-23). The eight rulings go to the operator one at a time, ruling 1 first, because facts run out every night: its first build is batch M2 item 1. The Memory score is not restated here: its old basis (28.2 % used) does not hold, and the re-score waits for the baseline and the first proofs.
