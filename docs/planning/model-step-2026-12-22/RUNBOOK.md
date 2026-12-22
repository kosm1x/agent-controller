# Runbook: moving the main model one release up together with the agent library

Written 2026-12-22 after the step that put build `82352179` live (queue item
4ny). It replaces nothing in the 2026-11-09 library runbook; it adds what that
one did not have: a model change in the same step, an exception to the
release-age rule, and three traps that only the real host showed. Every
command of the step is the operator's. The lead prepares, proves and reads.

## Order of the step

1. **Default id in code first**, as its own reviewed commit, pushed and green.
   The live service does not change: its model comes from the service setting.
2. **Paid check on a test copy** of the tree with the new library installed
   and the new model id set in the launching shell. The live service keeps
   running. A FAIL or a harness error ends the step with nothing changed.
3. **Library commit from a separate clone**: only the two package files, one
   pin line. Pushed; wait for green.
4. **Stop, install, the one settings line, deploy.** This is the only part
   with the service down. Plan for about five minutes.
5. **Tool search validation** on the live tree after the deploy.
6. **References**: if the paid check's pass added references, commit that one
   data file. It needs no deploy.
7. **Proof on real work**: one real task on the new model completed, the
   spend record names the new model, the journal holds no refusal and no
   rejected request since the restart.

## Rules that the step taught

- **Login terminal only.** The paid check, the tool search validation and the
  deploy accept a plain login terminal and refuse inside a terminal
  multiplexer and inside an agent session. A script that stops the service
  checks its own terminal at its start and again directly before the stop.
- **Long runs detach.** Start a long operator run so that it survives a
  dropped terminal, with its output in a file, and follow the file by name
  (it may not exist yet). End the follow before pasting the next line: a
  paste into a running follow is swallowed without a word.
- **An install is proven from empty.** The clean install empties the package
  folder before it fetches. It refuses the one dependency that comes from a
  code repository unless that is allowed for the command, and by then the
  folder is empty and the service cannot start. Before any step that stops
  the service, run the EXACT install command on an empty scratch copy of the
  package files with the host's installer. An incremental install on a copy
  that already holds its packages proves nothing about the clean one.
- **The way back is proven like the way forward.** Every undo line a script
  prints runs the same install and needs the same setting. A printed undo
  line that was never run from the state it is printed in is a draft.
- **The release-age exception is taken in its narrowest form**: a name
  pattern for the one package on the one install command, approved by the
  operator for that package only, in two stages (test copy and paid check
  first, the real install only after a pass).
- **Advice at a stop is derived from the state**, not from the flags of the
  run: service, tree, installed library, settings line. A second run or an
  outside restart makes flag-based advice wrong.
- **What restarts the service is listed first.** The five-minute probe and
  the watchdog restart a stopped service. The script holds their lock for the
  whole stop.
- **A stand-in that answers ok hides the real program's refusals.** Before the
  first paid or irreversible step, list the real program's own refusals and
  every outside command it runs, and hold each against the script.

## Undo routes

- **Model only**: put the settings line back from the backup the install step
  made, and restart. Fast; the library stays.
- **Model and library**: revert the library commit in the clone, push, wait
  for green, then stop, pull, clean install WITH the allow setting, deploy.
  The deploy's own switch back to the kept build refuses across a change of
  the package lock, so it is not a route here.

## After the step

- Re-attach the freeze sampler to the new service process.
- Set the live build id in the commit script.
- Split every latency and cost figure at the switch time; the store cache is
  cold after the restart.
- Put the standing per-message effort question to the operator once, alone,
  after a week of replies on the new model.
- Clean-up of the test copy, the clone, the state folder and the settings
  backup is the operator's, after the undo is no longer wanted.
