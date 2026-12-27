# Restoring the store from the nightly copy

This is the written procedure the resilience review asked for (ruling 5). Every command here is
run by the operator, from the plain server terminal, as root. Nothing here is run by an agent.

Read the whole page once before the first command. The procedure never deletes anything: the
damaged files are moved aside and kept.

## What the nightly copy is

- Made every night at 02:30 UTC by `scripts/backup-state-bundle.sh`; its log is
  `/var/log/mc-state-bundle.log`.
- One archive per night: `/opt/supabase/backups/mission-control-<date>.tar.gz`, kept for seven
  days. The archive is written under a temporary name and renamed only after it has been read
  back to its end, so a file with the final name is complete.
- The off-site copy on the operator's computer holds the same archives.

What an archive holds:

| In the archive | What it is |
| --- | --- |
| `mc.db` | The store: one file, taken with the store program's online backup while the service runs, and integrity-checked before it is packed |
| `MANIFEST.txt` | When the archive was made and which commit of this repository was checked out |
| a second `*.db` | The store of a sibling project, when present |
| data folders | The chat channel's session, the notes mirror's working data, the knowledge graph, reflections, the archive folder, the evolution-log snapshots, the paid check's state, the private settings, the pre-deploy copies, the mail personas, the posting receipts and the bench results |
| settings files | The service's settings; they hold live credentials, so an archive is as sensitive as the server itself. Two of the data folders also hold secrets: a local key and private settings |

What an archive does NOT hold:

- The code. It comes from the repository.
- The host's service definition and its schedule. They are to be added (a follow-up of the same
  ruling); until then, scenario B below rebuilds them by hand.
- A few loose log and note files that lie directly in `data/`. They are not needed to start
  the service.
- Anything that happened after 02:30 UTC of the archive's day.

## What a restore loses

The store goes back to the moment of the snapshot. Conversations, tasks, schedule-run records
and memory rows written after it are gone from the record. What was already sent (messages,
mail, posts) stays sent. Schedules keep their definitions as of the snapshot: one created or
edited after it must be made again.

The service brings an older store's columns up to date when it starts, so an archive made by an
older build can be started by a newer one. Do not start a store with a build OLDER than the one
named in the archive's manifest.

Open point, not yet verified: notes written after the snapshot may still be in the notes folder
on disk while the restored store does not know them. After a real restore, compare the two
before relying on either.

## Scenario A — the store file is damaged, the server is fine

Signs: the service does not start or stops with a store error; `PRAGMA integrity_check` on the
live file prints anything other than `ok`.

Time, from the practice run: see "Practice run" below. Free space needed: about twice the size
of the store, on the same disk as the repository.

1. Announce the planned stop to the outside watchdog (the number is minutes, 1 to 120), then stop
   the service.

   ```bash
   echo 60 > /var/lib/mc-maintenance-hold
   systemctl stop mission-control
   systemctl is-active mission-control    # must print: inactive
   ```

2. Choose the archive: the newest one, unless the damage is older than last night.

   ```bash
   ls -la /opt/supabase/backups/mission-control-*.tar.gz
   A=/opt/supabase/backups/mission-control-<date>.tar.gz
   ```

3. Read the archive to its end, then unpack the store and the manifest into a new, empty,
   private folder on the same disk as the repository.

   ```bash
   R=/root/mc-restore-$(date -u +%Y%m%d-%H%M)
   mkdir -m 700 "$R"
   tar -tzf "$A" > /dev/null && echo "archive readable"
   tar -xzf "$A" -C "$R" ./mc.db ./MANIFEST.txt
   grep -E '^(created|mc-commit):' "$R/MANIFEST.txt"
   ```

   Stop here if `archive readable` is not printed: take the archive of the night before, or the
   same archive from the off-site copy.

4. Check the unpacked store. It must print exactly `ok`. If it does not, do not go on: take an
   older archive and repeat step 3.

   ```bash
   sqlite3 "$R/mc.db" "PRAGMA integrity_check;"
   ```

5. Move the live store files aside. They are kept, never deleted: they are the only record of
   what happened after the snapshot.

   ```bash
   cd /root/claude/mission-control/data
   mkdir -m 700 "$R/damaged"
   for f in mc.db mc.db-wal mc.db-shm; do [ -e "$f" ] && mv "$f" "$R/damaged/"; done
   ls -la "$R/damaged"
   ```

6. Put the snapshot in place with the store's usual owner and mode.

   ```bash
   cp "$R/mc.db" /root/claude/mission-control/data/mc.db
   chown root:root /root/claude/mission-control/data/mc.db
   chmod 640 /root/claude/mission-control/data/mc.db
   ```

7. Start the service, then remove the hold.

   ```bash
   systemctl start mission-control
   rm -f /var/lib/mc-maintenance-hold
   ```

8. Verify.

   ```bash
   cd /root/claude/mission-control
   systemctl is-active mission-control    # must print: active
   ./mc-ctl status
   journalctl -u mission-control --since "-5 min" --no-pager | tail -40
   ```

   Then send one chat message and wait for the answer. A start that fails with the restored
   store is not repaired by trying again: stop the service, write the hold again, and go back to
   step 2 with an older archive.

9. Afterwards: keep `$R` (it holds the damaged files) until the cause is understood. Write the
   date, the archive used and the time taken under "Record" below.

Undo, at any point after step 5: stop the service, move the restored `mc.db` (and any `-wal` and
`-shm` file next to it) into a new folder, and move the three files back from `$R/damaged`.

## Scenario B — the server is lost

Outline only. This scenario has NOT been practised.

1. A new server with the same system release, the runtime the repository names, and the store
   program.
2. Bring an archive back from the off-site copy.
3. Clone the repository at the commit named in the archive's manifest, or newer.
4. Install the dependencies with `npm_config_allow_git=all npm ci`, then build.
5. Unpack the archive: the store and the data folders go under `data/`; the settings files go
   back to the places the service reads them from.
6. Recreate the service definition and the schedule by hand (they are not in the copy yet).
7. Start the service and verify as in scenario A, step 8. The chat channel's session may have to
   be paired again.
8. Every credential in the settings files was on the lost server: decide whether to renew them.

## Practice run

The practice run restores a real archive inside a throwaway container that has no network and no
access to the server's files. The archive goes in on standard input; times, counts and a verdict
come out, and nothing else. When the container ends, everything in it is gone.

The kit is `scripts/restore-drill/`. It performs, in order: receive the archive, list it, unpack
it, read two manifest values, check the store's integrity, count every table, write inside a
transaction that is rolled back, and check every other store file. The first failed step ends
the run.

```bash
cd /root/claude/mission-control
docker build -t mc-restore-drill scripts/restore-drill
A=$(ls -1t /opt/supabase/backups/mission-control-*.tar.gz | head -1)
docker run --rm -i --network none mc-restore-drill < "$A"
```

The last line reads `DRILL RESULT ok step=0 seconds=<total> …` when every step passed. The kit's
own self-test, with made-up data only, is
`docker run --rm --network none mc-restore-drill bash /kit/selftest.sh`.

The run needs about 2 GB of free disk and ends within a few minutes. `rows=` counts the rows of
every table, bookkeeping tables included, so it is a size signal and not a number of records.
The store program in the container is older than the one the service bundles: a store that used
a newer full-text option would fail step 5 although it is healthy. If that happens, raise the
kit's base image and run the self-test again.

Repeat the practice run after every change to the nightly copy's script, and at least twice a
year.

## Record

| Date (UTC) | What | Archive of | Result | Time |
| --- | --- | --- | --- | --- |
| 2026-12-23 | Practice run in a throwaway container, by the operator | the nightly copy of 2026-12-23 (02:30 UTC) | ok, every step passed: 144 tables, 380,376 rows (a size signal), a store of 543 MiB from an archive of 309 MiB | 21.6 s |
