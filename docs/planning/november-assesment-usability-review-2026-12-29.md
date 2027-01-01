# November Assesment — dimension 7 (USABILITY): review and ruling list

> Opened 2026-12-29 (UTC; the evening of 2026-12-28 in Mexico) on the operator's instruction, while dimensions 2 to 6 close by themselves on their dated reads, and reviewed the same day at `main` `80ac7870`, the live build.
> Parent: `docs/planning/november-assesment-2026-11-09.md` (§7 Usability, score 6). Queue item 4px.

## Method

Six sub-dimensions (being understood · what comes back · waiting and long jobs · interruptions and their controls · when it goes wrong · a second person). Each went through these steps:

1. A fresh reviewer (no shared context) with the code, a pack of live measurements and the instruction to verify, extend and size — not to confirm.
2. The orchestrator ran every live count itself (read-only: numbers, names, timestamps, lengths and pattern counts; no stored text was read by anyone) and re-read the lines behind five of the main claims.
3. Two separate adversarial verifiers tried to break 17 load-bearing claims. Twelve held (three with a qualification that is carried into the text below) and five held only with narrower wording; one of those five lost nearly all of its effect. None was broken outright.
4. A second reader then checked this document against the reports and the counts. It returned 26 corrections and ten omissions, all folded in; two of them needed a fresh count.
5. Only what survived is below. A finding that was not put to the verifiers says so.

No message was sent to Jarvis and nothing was tried: every behaviour on the phone is read from code and its tests, and counted where the records allow. Numbers are for the 30 days to 2026-12-29 unless a line says otherwise.

### Words used

- **Chat channel**: the phone chat through which the operator talks to Jarvis. **Hourglass**: the first placeholder message Jarvis posts when a request arrives.
- **Card**: the confirmation Jarvis shows before a risky action runs. One card can hold several actions.
- **Push**: a message Jarvis sends without being asked. **Routine**: a built-in recurring job; **schedule**: one the operator created in chat. **Anchor pushes**: the morning message and the nightly close.
- **Push budget**: the daily limit on pushes and their words (ruled in August). A push that loses the budget is **held** and becomes one line in the next morning message; a push that is too long is **shortened**. Both carry a short handle to fetch the full text.
- **Routines command**: the chat command that lists, pauses and silences routines and fetches a full text by its handle.
- **World-event alerts**: pushes from the news and signals collectors. **System alerts**: pushes from monitoring and the health checks.
- **Concerns flag**: a task ending "completed with concerns" instead of "completed".
- **(core)**: the piece touches files the repository protects; it is built in a scratch copy and placed by the lead after the audit.

## Bottom line

**For the operator the conversation itself works: Jarvis understands a request without being told which tool to switch on, an ordinary answer takes as long as before, and it asks before risky actions. What is weak is everything around the answer: the controls Jarvis prints do not work as printed, a quarter of the replies arrive with raw table characters, a late reply lands where it is easy to miss, alerts are in English, and a failure line in the chat is Spanish but names no cause and points to a terminal. The gap to a 7 is finish, not capability, and almost none of it changes what the model sees.**

What is sound: 373 chat tasks in 30 days and one failed; no request was answered with "switch that tool on first" (the August repair holds: 8 silent re-runs with a wider tool list instead); the wait before work starts is 2 seconds at the median (151 requests since that record began on 2026-12-21); an ordinary reply is 1,300 characters at the median and only 10 of 360 needed more than one message; 46 cards in 30 days, each grouping its actions under one yes; the daily push limit holds (5 pushes at the median); a stop word cancels every running task of its conversation and only that one; a restart tells the operator once which requests were cut off. The slowest tenth of the chats takes longer since the model change of 2026-12-22; those are longer jobs (finding 3), and dimension 2 follows them.

Eight findings carry the review.

1. **The routines command does not arrive when typed as Jarvis prints it.** The chat channel drops every text message that starts with a slash, except three commands, without a reply or a record. Jarvis prints the routines command with its slash in every held or shortened push and in the morning message: up to 118 handles in 30 days (81 held, 37 shortened). The same word without the slash works, but nothing says so. The table of paused and silenced routines has never held a row. The controls of the August plan's last phase are all in the code; only the printed form is blocked. Found independently by four of the six reviewers.
2. **A quarter of the replies contain a table the phone cannot draw.** 95 of 360 replies hold a table and arrive as rows of pipe characters; 31 hold link syntax that stays literal. The formatter converts headings, bold, italics, strike-through and code only.
3. **A reply that took long is written into the hourglass, above the "still working" lines.** After 2 and 5 minutes (and again at 11 or 20) Jarvis posts a new line saying it is still working; the answer then replaces the first message, higher up, and a new message arrives only if the reply needs a second part or the edit fails. 27 chats took longer than two minutes, 11 longer than five. The first two progress lines say nothing about time, and none gives a step count. Long replies are long jobs (27 to 35 tool calls at the median against 3), not a slower model. No text appears while the model works; changing that is not proposed now.
4. **A stop word does not cancel an open card, and on a one-action card a "yes, but …" runs the original action.** The stop is handled before the card and never touches it: when nothing else is running the operator is told so, while the card stays armed for its five minutes and a later yes runs it. On a card with one action, a message of up to 60 characters (30 for destructive actions) that opens with a yes counts as a plain yes, whatever follows; a card with several actions needs an exact answer. An expired card often costs a repeat: of the 15 cards that expired since the record began on 2026-09-30, 11 were followed within 30 minutes by a new card for the same tool. No card has been declined in words (143 cards: 120 confirmed, 15 expired, 8 replaced).
5. **Three routines and two schedules are held on every run.** The rule allows one mailed push a day besides the anchors, and the signals digest, which runs first, takes it every day (30 of 30). The morning market scan (20 of 20 runs) and the weekly review (5 of 5) are mailed and therefore always held. The end-of-day market scan (20 of 20) and two stored schedules (4 of 4 each) are not mailed and are held as well, most likely by the daily push limit with one place kept for the nightly close (inferred, not traced). Each becomes a line in the next morning message. The August plan left the question of which push should win for a ruling that was never asked.
6. **Alerts reach the phone in English, and world-event alerts have no switch.** 17 world-event alerts reached the chat on 13 days, outside the push budget and outside the silence control, and they start with the service whether or not routines are on. The 31 monitoring rules and about 28 other alert kinds are English; where a rule holds a sentence that says what to do, it is never sent; a resolved alert shows only its internal name.
7. **When something goes wrong, the text is for a developer.** The one generic failure line hides the cause Jarvis knows and points to a page the phone cannot reach, and several warnings end in a terminal command (both from one reviewer, not put to the verifiers). A cancel by the system shows a raw English reason and leaves the hourglass open. A declared check that fails appends a status line in English with internal ids (not put to the verifiers). If the final send fails, the last resort sends only the beginning of a long reply and records it as sent: the rest is lost without a word, and the card at its end can be hidden while it stays armed. If handing the request over fails after the hourglass is up, there is no reply at all. Message kinds other than text, files, photos and voice (video, location, contact, an edited message) get no answer. A stop typed in the seconds while a request is being prepared finds nothing to stop.
8. **A second person cannot get a first chat reply from the README** (one reviewer; not put to the verifiers). The installation steps were read, not run, and are current. The chat gets one table row: the one command that tells a newcomer their chat id only answers someone who is already configured, a wrong id means silence, the example settings file at the top level is stale, the private settings file is not documented, and the README does not say that world-event alerts and the proactive messages are on from the first start.

Smaller findings, verified unless marked:

- The silence control does not cover the two anchor pushes, and its reply does not say so.
- Spoken yes and no are not recognised on a card: the transcript carries a header that the matcher does not skip; a spoken yes, or a typed question about the card, silently discards a one-action card (8 replaced on record, none in the last 30 days; not put to the verifiers).
- 66 of 360 replies carry marks of doubt on single figures (2 at the median); the mark does not say what is unproven or what to do about it.
- The answer to "what can you do" loads 20 tool groups, not all; nine groups (26 tools) are reached by cue words only (one reviewer; the second half was already in the tool use review).
- The plain-words list of schedules leaves out the built-in routines (not put to the verifiers).
- A shortened push that is then held gets two handles; it happens, the distinct number is unknown.
- World-event alerts: two of the three repeat limits have no effect because the check looks back four hours only; a failed send is still marked as delivered, and the text probably shows literal formatting tags (the last two inferred from code).
- After a restart, a system alert that cleared while the service was down never gets its "resolved" line.
- Operating it: 36 builds were deployed in 30 days, and the deploy's refusals are written for a developer (one reviewer).
- One finding concerns input handling and is of a security class. It is recorded off this file and goes to the security queue.

### Where the assessment, this review's own pack and the reviewers were wrong

- **Assessment:** "the concerns flag fires on more than a quarter of tasks, which dilutes it." On an ordinary chat the operator is shown nothing when a task ends with concerns: the general caveat exists only for the runner of long multi-step tasks (21 of the 27 chats over two minutes were ordinary ones) and was shown 0 times in 30 days. A line is appended only when a write failed, a read-back was not confirmed or a declared check failed. The flag is the model's own closing line in 81 of the 82 flagged chats; its share fell from 65 of 223 chats before the model change of 2026-12-22 to 17 of 150 after it. What is true is the opposite fault: the specific reservation the model writes after that line is cut from the reply and stored only, and for an ending that asks for context or reports a block it is not even stored.
- **Assessment:** "the README names a different default provider than the one that runs." It names the right one today.
- **Assessment:** "streaming". The main path does not stream text; the operator sees the hourglass, then the answer.
- **Pack:** six notes by the orchestrator were wrong in meaning and were corrected by the reviewers. "75 cards" were 75 actions on 46 cards. Reply length was measured on the stored record, which also holds the tool calls; the text itself is about three quarters of that at the median. "7 cancelled chats" are the first legs of silent re-runs; there is no operator cancel on record. "No slash command was used" measured nothing, because the channel drops them before any record. "No task was resumed automatically" was read from the retry count, which does not measure the resume; the resume's own trace names have no row, so it never ran or was never traced. One column pair was labelled the wrong way round.
- **Narrowed by the verifiers:** "a one-word yes loses the tool groups of the conversation" is true only for groups that nothing in the last four requests names; the records agree (47 of 48 short messages kept a group list). It is dropped from the ruling list. "Every run of a mailed routine is held" excludes failure notices and runs the operator forces. "Nothing is shown for a flagged chat" excludes the three appended lines named above.
- **Refuted by a count:** background agents were not used once in 30 days, so their faults (a silent end after 60 minutes, English states) have no present cost; no task failed with a restart label in 30 days; the first count of expired cards asked again (13 of 17 actions) also matched sibling actions of the same card, and was replaced by the count per card in finding 4.

## What a 7 means

The assessment gave no bar for this dimension. From the six reviewers' bars, over any 30 days:

1. **Every control Jarvis names in a message works when typed exactly as shown**; a yes, a no or a stop, typed or spoken, acts on an open card; every message kind the channel accepts gets an answer; and no request is answered with a demand to switch a tool on (0 today).
2. **Nothing raw on the phone**: no table or link syntax, no English system line inside a Spanish reply, no internal id in a line meant for the operator, and every mark of doubt says what is unproven and what to do.
3. **Every reply that took longer than two minutes arrives as a new message**, every progress line says how long and how many steps, and no stop is answered "nothing active" while a request is being prepared.
4. **No routine is held on every run, and no push arrives that the operator did not switch on.** The two anchor pushes and the system alerts are the stated exceptions.
5. **Every failure or alert on the phone says in Spanish what happened, whether Jarvis already handled it, and one thing to do from the phone** (or that nothing is needed).
6. **Someone with only the README gets one correct reply in their own chat from a clean machine.**

Items 1 to 5 serve the operator and are met by building; each has a count that can be read again after 30 days. Item 6 is the other half of the November sentence ("close to unusable for anyone else") and is met by one page of documentation and a newcomer test on another machine. Accounts, a set-up assistant and a second channel are not proposed.

## The ruling list

One yes or no each, in this order. The recommendation is yes for all ten; ruling 5 is a choice only the operator can make.

| # | Ruling | Serves | Changes what the model sees? | Paid check? |
|---|---|---|---|---|
| 1 | **Controls that work as printed.** The routines command passes the chat channel in its slash form (the printed forms stay as they are: the code that recognises a handle needs the slash); any other unknown slash text gets one Spanish line naming the commands that exist (the reviewers were split between silence and one line; one line was chosen); the silence reply names the two pushes it does not cover; texts sent to the phone stop pointing to a terminal command where the mail already holds the full text | bar 1 | no | no |
| 2 | **Replies that read well on the phone.** The formatter turns a two-column table into "label: value" lines and a wider one into one short block per row, makes links tappable, and drops rule lines and stray emphasis marks. Proven first by replaying the stored replies on a copy | bar 2 | no | no |
| 3 | **Long waits.** Once a progress line has gone out the reply arrives as a new message and the hourglass becomes a one-word pointer; progress lines carry minutes and step count; a stop typed while a request is being prepared, or typed with a slash, is honoured; a cancel by the system closes the hourglass with a plain Spanish reason; the last resort never sends a cut reply as if it were whole and never hides a card (core) | bars 3, 5 | no | no |
| 4 | **Cards that listen.** A stop word declines the open card and says so; a yes followed by more words keeps the card and asks once which was meant; a spoken yes or no is recognised for non-destructive cards; after a card expires, a yes within 30 minutes shows the same card again instead of requiring the request to be typed again. The extra question can fire at most on the 46 cards of a month, and only when the yes carries more words; how often that is cannot be counted without reading the messages (core) | bar 1 | no | no |
| 5 | **The pushes that never win.** For each of the three routines and two schedules held on every run the operator decides: leave it as a line in the morning message, deliver it by mail only without that line (for the two that are mailed), or stop it; and whether a fixed order decides which push wins instead of whichever runs first. No wording changes; what the morning message is given gets shorter | bar 4 | no | no |
| 6 | **Alerts in Spanish, with a switch.** World-event alerts to the chat get a switch (collection continues) and Spanish text; system alerts are sent in Spanish with a sentence that says what to do (written where a rule has none); a resolved alert says what was resolved (partly core) | bars 4, 5 | no | no |
| 7 | **Failures in plain Spanish.** The failure line names the cause Jarvis knows and one thing to do from the phone; no warning sent to the phone ends in a terminal command; a failed check is one Spanish line in words, with the ids kept in the record; an unsupported message kind or an edited message gets one line saying it was not read; a yes after an offer to continue resumes (partly core) | bars 2, 5 | no | no |
| 8 | **The reservation is not thrown away.** The record says whether a concerns flag came from the model, from a failed check or from a forced ending, and the three are counted apart; when the model wrote a specific reservation that its reply does not contain, it is shown as one Spanish line. A general caveat on every flagged chat is not proposed: it would be shown on about one chat in nine and teach the operator to skip it (core) | the November weakness | no | no |
| 9 | **A first chat for a second person.** One page in the README: creating the chat account, finding the chat id before the first start, the three settings, the private settings file and its check, and what a copy does out of the box (Spanish replies, one time zone, routines off, world-event alerts on until ruling 6, writes limited to one folder); the stale example file and the stale start script header are corrected. Proven by a newcomer test with only the README, on another machine | bar 6 | no | no |
| 10 | **One tool-list change and two wordings on the paid check already planned for about 2027-01-10** (ruling 6 of the tool use review): the "what can you do" answer loads every tool group; the plain-words schedule list includes the built-in routines; guidance on tables and length only if ruling 2 leaves a need | bars 1, 2 | yes | yes, shared |

Not proposed, and why: text that appears while the model works (it would bring back two holds on every turn and show only the last seconds; decide after ruling 3 is measured); a second lane for chats (requests do not queue: the start waits 0 to 1 second); fewer cards, or a longer card lifetime (46 cards on 13 days, already grouped; a card with several actions blocks other messages until answered, so ruling 4 lets an expired card be shown again instead); a higher push limit (ruled in August); the three routines suppressed by ruling; a status command (ruling 3 answers most of it); a translation step by a model for alerts (fixed Spanish texts suffice); keeping tool groups through a one-word yes (the claim lost its effect); accounts, a set-up assistant, a second channel.

## Rulings

One at a time, in the operator's words.

| # | Date | Answer | What follows |
| --- | --- | --- | --- |
| 1 | 2026-12-28 (evening, Mexico time) | "Yes" | Built and audited the same evening (queue 4py); live with the next deploy. It touches no protected file and no prompt or tool text. One line it shortens, the end of a cut push that was also mailed, is read by the morning message as content when that push is held. Proof owed: the first use of the command as printed, and a control record after a silence. |
| 2 | 2026-12-28 (evening, Mexico time) | "Yes" | Built and audited the same evening (queue 4pz); live with the next deploy, together with ruling 1. Formatter only: no protected file, no prompt or tool text. Stray emphasis marks were left out (none on record). Proof owed: the first reply with a table after the deploy, read by counts. |
| 3 | 2026-12-28 (evening, Mexico time) | "Yes" | Built and audited the same night in two pieces (queue 4qa); live with the next deploy. Router and chat channel only: no prompt or tool text, no paid check. The re-run and continuation gaps were left out (the same mechanism does not cover them). Proof owed: every reply that took longer than two minutes has a delivery record that says it came as a new message. |
| 4 | 2026-12-28 (night, Mexico time) | "yes" | First half built and audited the same night (queue 4qb); live with the next deploy. Router and card module only: no prompt or tool text, no paid check. Every card tool on record is declared destructive, so a spoken yes runs nothing today and asks for a typed answer; a spoken no declines. The second half (a late yes shows the expired card again) was built and held back after review; it waits for the operator's word. Proof owed: the first stop sent while a card is open closes that card as declined on the records. |
| 5 | 2026-12-29 (morning, Mexico time) | chat only, no mail, each in a place of its own | Built and audited (queue 4qc); live with the next deploy. The morning market scan and the weekly review are delivered in a reserved place each and are no longer mailed; the open budget is unchanged for every other routine. The other held routines and the fixed order were not part of the answer. Proof owed: the next real runs of the two routines. |
| 6 | 2026-12-29 (morning, Mexico time) | "Yes" | Built and audited in pieces (queue 4qc). System alerts and world-event alerts are in Spanish, and the world-event alerts have a switch in the routines command; both go live with the next deploy. The system's own notices: the two host scripts are live in Spanish, the three senders inside the agent are committed too. Proof owed: the next world-event alert in Spanish, and a control record on the first use of the switch. |
| 7 | 2026-12-29 (morning, Mexico time) | "Yes" | Built in pieces (queue 4qc). Committed: one line for a message that was not read, and the login notices in plain Spanish with local time; the check line is one Spanish line in words. Open: the failure line with its cause and resuming after an offer to continue, both on the router. Proof owed: the first unread message answered with its line. |
| 8 | 2026-12-29 (morning, Mexico time) | "Yes" | First piece built and audited (queue 4qc); live with the next deploy: the closing trace record carries three yes/no facts about where a concerns ending came from. Nothing the operator reads changes yet. Open: the reservation shown as one Spanish line. Proof owed: the three facts counted on the records after the deploy. |
| 9 | 2026-12-29 (morning, Mexico time) | "Yes" | Built and audited (queue 4qc); a documentation change, live in the repository without a deploy. A newcomer with only the README laid out the steps to a first reply, and a second reader held the page against the code. Proof owed: the operator's own run on another machine. |
| 10 | 2026-12-29 (morning, Mexico time) | "yes" | In build, not committed: it ships only with the paid check planned for about 2027-01-10. First measure since ruling 2 went live: tables still appear in about half of the replies on record, so one sentence of guidance on tables joins the batch; reply length shows no need. |

## What this review did not answer

- Whether the phone gives a sign when a message is edited. If it does not, finding 3 means a long answer arrives silently; the operator is asked with ruling 3.
- How often a yes carried a changed instruction, and how often the last resort cut a reply: neither leaves a countable record today. Ruling 3 adds one for the second.
- How many replies end with the English status line of a failed declared check: not counted.
- How often system alerts reach the phone: not measured.
- Why the end-of-day scan and the two schedules are held on every run: inferred, not traced; it is traced before ruling 5 is asked.
- Whether an alert that failed to send is really marked as delivered (inferred from code).
- The mail channel and the dormant second chat channel were not examined; the second belongs to dimension 8.
- Live settings were inferred from the records, not read.
- The newcomer test of ruling 9 was not run; it needs a clean machine and a throwaway chat account, and never runs on this host.

## Next

The operator rules, one at a time. Rulings 1 to 4 are built in that order, each through the usual builder, separate audit, commit and checks; 1 and 2 touch no protected file and fit one deploy. Ruling 5 is a decision, then a small change. Rulings 6 to 9 follow; ruling 10 rides on the paid check of the tool use wording batch. The dimension is re-scored after 30 days of use with the rulings live, on the six bars above.
