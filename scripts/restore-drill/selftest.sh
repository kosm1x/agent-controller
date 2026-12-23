#!/bin/bash
# Self-test of the restore drill. Runs inside the container, takes no input.
# It builds made-up archives, pipes each one into the drill, checks verdict,
# failed step, exit code and output, and then proves the checks by running them
# against altered copies (mutants) of the drill.
#
#   docker run --rm --network none <image> bash /kit/selftest.sh
#
# Exit code: 0 when every row is ok and every mutant is caught, otherwise 1.
set -u
export LC_ALL=C
ST=/tmp/st
DRILL=/kit/drill.sh
rm -rf "$ST"
mkdir -p "$ST/a" "$ST/mutants"

# need <what> <command...>: stops the self-test when a made-up archive is not
# what its row needs.
need() {
  local what=$1
  shift
  if ! "$@"; then
    echo "FAIL fixture: $what" >&2
    echo "SELFTEST ok 0 fail 1" >&2
    exit 1
  fi
}

# ---------------------------------------------------------------- archives

# pack <folder>: writes $ST/a/<folder>.tar.gz. Entries start with "./"; the
# large incompressible folder goes last, so half of the bytes still hold both
# required names.
pack() {
  local item items=()
  for item in MANIFEST.txt MANIFEST.txt.bak mc.db zz-empty.db zz-other.db zz-past.db \
    .zz-settings zz-folder; do
    if [ -e "$ST/$1/$item" ]; then items+=("./$item"); fi
  done
  need "pack $1" tar -czf "$ST/a/$1.tar.gz" -C "$ST/$1" \
    --no-recursion ./ --recursion "${items[@]}"
}

# variant <name>: a fresh copy of the good folder.
variant() { cp -a "$ST/good" "$ST/$1"; }

# sql <store> <statements>: defensive mode is off, because some made-up
# stores need a hand-edited schema.
sql() {
  need "statements for $1" \
    sqlite3 -batch -bail -cmd '.dbconfig defensive off' "$1" "$2" > "$ST/sql.out"
}

mkdir -p "$ST/good/zz-folder"
sql "$ST/good/mc.db" "
CREATE TABLE zz_alpha (id INTEGER PRIMARY KEY, v TEXT);
CREATE TABLE zz_beta (id INTEGER PRIMARY KEY, v TEXT);
CREATE TABLE zz_gamma (k TEXT, v TEXT);
CREATE INDEX zz_gamma_k ON zz_gamma (k);
WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<700)
  INSERT INTO zz_alpha SELECT i, 'made-up row '||i||' '||hex(randomblob(20)) FROM c;
WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<250)
  INSERT INTO zz_beta SELECT i, 'made-up '||i FROM c;
WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<57)
  INSERT INTO zz_gamma SELECT 'k'||i, 'made-up '||i FROM c;"
sql "$ST/good/zz-other.db" "
CREATE TABLE zz_second (v TEXT);
INSERT INTO zz_second VALUES ('made-up');"
cat > "$ST/good/MANIFEST.txt" <<'EOF'
created:  2026-01-02T03:04:05Z
host:     zz-host-zz
mc-commit: abc1234
contents:
  60K mc.db
  12K zz-other.db
EOF
echo "zz-secret-zz" > "$ST/good/.zz-settings"
{ echo "zz-secret-zz"; head -c 300000 /dev/urandom | base64; } > "$ST/good/zz-folder/zz-private-name.md"
pack good

# R2, R3: no bytes; the first half of the good archive.
: > "$ST/a/empty.tar.gz"
good_size=$(stat -c %s "$ST/a/good.tar.gz")
head -c $((good_size / 2)) "$ST/a/good.tar.gz" > "$ST/a/half.tar.gz"

# R4, R5: a required file is missing.
variant nostore
rm "$ST/nostore/mc.db"
pack nostore
variant nomanifest
rm "$ST/nomanifest/MANIFEST.txt"
pack nomanifest

# R6: 1024 bytes of 0xFF in the middle of a leaf page of the largest table. The
# store program itself names the page (dbstat), and the page is full of short
# rows, so the damage covers row headers and not only text.
variant damaged
page_size=$(sqlite3 "$ST/good/mc.db" 'PRAGMA page_size;')
page=$(sqlite3 "$ST/good/mc.db" \
  "SELECT pageno FROM dbstat WHERE name='zz_alpha' AND pagetype='leaf' AND ncell>20 ORDER BY pageno LIMIT 1 OFFSET 4;")
need "a data page to damage" test "${page:-0}" -gt 1
head -c 1024 /dev/zero | tr '\0' '\377' \
  | dd of="$ST/damaged/mc.db" bs=1 seek=$(((page - 1) * page_size + page_size / 2 - 512)) \
    conv=notrunc status=none
pack damaged

# R7: the store is a text file.
variant textstore
for i in $(seq 1 200); do echo "made-up text line $i"; done > "$ST/textstore/mc.db"
pack textstore

# R8: the second store is a text file.
variant badother
cp "$ST/textstore/mc.db" "$ST/badother/zz-other.db"
pack badother

# R9: a manifest without the two lines.
variant bare
printf 'host:     zz-host-zz\ncontents:\n' > "$ST/bare/MANIFEST.txt"
pack bare

# R10: odd characters and 200 more characters in both values.
variant odd
long=$(head -c 200 /dev/zero | tr '\0' 'A')
{
  printf 'created:  2026-01-02T03:04:05Z;%s(x)\033[31m|<b>%s\n' "\$" "$long"
  printf 'host:     zz-host-zz\n'
  printf 'mc-commit: \303\251"%s\n' "$long"
} > "$ST/odd/MANIFEST.txt"
pack odd

# R13: WAL mode and a table name with a space and a quote character.
variant wal
sql "$ST/wal/mc.db" "PRAGMA journal_mode=WAL;
CREATE TABLE \"zz odd\"\"name\" (v TEXT);
INSERT INTO \"zz odd\"\"name\" VALUES ('a'), ('b');"
need "WAL mode" test "$(sqlite3 "$ST/wal/mc.db" 'PRAGMA journal_mode;')" = wal
pack wal

# R14: every row can be read, and only the integrity check sees the fault (an
# empty value in a column declared NOT NULL). Its message names the table.
variant quiet
sql "$ST/quiet/mc.db" "
CREATE TABLE zz_quiet (v TEXT);
INSERT INTO zz_quiet VALUES (NULL);
PRAGMA writable_schema=ON;
UPDATE sqlite_master SET sql='CREATE TABLE zz_quiet (v TEXT NOT NULL)' WHERE name='zz_quiet';"
need "a fault that names the table" \
  grep -q zz_quiet <(sqlite3 "$ST/quiet/mc.db" 'PRAGMA integrity_check;')
pack quiet

# R15, R16: a store of 0 bytes; a store without tables.
variant zero
: > "$ST/zero/mc.db"
pack zero
variant notables
rm "$ST/notables/mc.db"
sql "$ST/notables/mc.db" "CREATE TABLE t (v); DROP TABLE t;"
pack notables

# R17: one table cannot be counted (a virtual table whose module is missing).
variant nocount
sql "$ST/nocount/mc.db" "
PRAGMA writable_schema=ON;
INSERT INTO sqlite_master VALUES
  ('table','zz_virtual','zz_virtual',0,'CREATE VIRTUAL TABLE zz_virtual USING zz_nomodule(a)');"
pack nocount

# R18: the write is refused (the drill's table name is taken).
variant nowrite
sql "$ST/nowrite/mc.db" "CREATE TABLE zz_drill (v TEXT); INSERT INTO zz_drill VALUES ('x');"
pack nowrite

# R20: the listing is clean, the unpacking is not: ./zz-clash is a file, and the
# later entry ./zz-clash/y needs it to be a folder. Store and manifest are good.
variant clash
echo "made-up" > "$ST/clash/zz-clash"
mkdir -p "$ST/clash-side/zz-clash"
echo "made-up" > "$ST/clash-side/zz-clash/y"
need "pack clash" tar -czf "$ST/a/clash.tar.gz" \
  -C "$ST/clash" ./MANIFEST.txt ./mc.db ./zz-clash -C "$ST/clash-side" ./zz-clash/y

# R21: the store is a symbolic link to a good store elsewhere in the archive.
variant link
mv "$ST/link/mc.db" "$ST/link/zz-folder/zz-real"
ln -s zz-folder/zz-real "$ST/link/mc.db"
pack link

# R22: the index holds column k, and its schema text names column v. Only the
# full integrity check compares index and table.
variant crossed
sql "$ST/crossed/mc.db" "
PRAGMA writable_schema=ON;
UPDATE sqlite_master SET sql='CREATE INDEX zz_gamma_k ON zz_gamma (v)' WHERE name='zz_gamma_k';"
pack crossed

# R23: the host line comes first and holds the text of a created line.
variant decoy
{
  printf 'host:     zz-host-zz created: x zz-marker-zz\n'
  printf 'created:  2026-01-02T03:04:05Z\nmc-commit: abc1234\n'
} > "$ST/decoy/MANIFEST.txt"
pack decoy

# R24: two extra stores; the first in the drill's order is good, the second is
# the damaged store of R6.
variant second
cp "$ST/damaged/mc.db" "$ST/second/zz-past.db"
pack second

# R25: only a file whose name starts like the manifest's.
variant bak
mv "$ST/bak/MANIFEST.txt" "$ST/bak/MANIFEST.txt.bak"
pack bak

# R26, R27: no extra store; an extra store of 0 bytes next to a good one.
variant alone
rm "$ST/alone/zz-other.db"
pack alone
variant hollow
: > "$ST/hollow/zz-empty.db"
pack hollow

# -------------------------------------------------------------------- rows

# run <case>: pipes the archive into the drill under test. Standard output and
# standard error are kept together, as a terminal shows them.
run() {
  find /drill -mindepth 1 -delete
  (cd /drill && bash "$script" < "$ST/a/$1.tar.gz" > "$outdir/$1" 2>&1)
  echo $? > "$outdir/$1.rc"
}

# row <name> <checks...>: each check is one command line for `check`-style
# functions, joined by the word AND.
row() {
  local name=$1 cmd=() word
  shift
  for word in "$@" AND; do
    if [ "$word" = AND ]; then
      if ! "${cmd[@]}"; then echo "FAIL $name"; return; fi
      cmd=()
    else
      cmd+=("$word")
    fi
  done
  echo "ok $name"
}

# passed <case>: exit 0 and an ok verdict with step 0.
passed() {
  [ "$(cat "$outdir/$1.rc")" = 0 ] && tail -n 1 "$outdir/$1" | grep -q '^DRILL RESULT ok step=0 '
}

# failed <case> <steps>: exit 1, a verdict with one of the steps, and the line
# before it is that step's FAILED line.
failed() {
  [ "$(cat "$outdir/$1.rc")" = 1 ] \
    && tail -n 1 "$outdir/$1" | grep -qE "^DRILL RESULT FAILED step=[$2] " \
    && tail -n 2 "$outdir/$1" | head -n 1 | grep -qE "^step [$2] [a-z]+: FAILED "
}

# has <case> <pattern>: one whole output line matches.
has() { grep -qxE "$2" "$outdir/$1"; }

s='seconds=[0-9]+\.[0-9]'
total='archive_bytes=[0-9]+ store_bytes=[0-9]+ tables=[0-9]+ rows=[0-9]+'

# shape: a good run prints exactly these nine lines, in this order.
shape() {
  local i=0 line want=(
    "step 1 receive: ok bytes=[0-9]+ $s"
    "step 2 list: ok entries=[0-9]+ $s"
    "step 3 unpack: ok top=[0-9]+ store_bytes=[0-9]+ $s"
    "step 4 manifest: ok created=[A-Za-z0-9:._ -]{1,40} mc-commit=[A-Za-z0-9:._ -]{1,40} $s"
    "step 5 integrity: ok $s"
    "step 6 read: ok tables=[0-9]+ rows=[0-9]+ $s"
    "step 7 write: ok $s"
    "step 8 others: ok others=[0-9]+ ok=[0-9]+ empty=[0-9]+ $s"
    "DRILL RESULT ok step=0 $s $total"
  )
  while IFS= read -r line; do
    [ "$i" -lt 9 ] || return 1
    printf '%s\n' "$line" | grep -qxE "${want[$i]}" || return 1
    i=$((i + 1))
  done < "$outdir/good"
  [ "$i" -eq 9 ]
}

# shapes: no run, good or failed, prints a line of any other form.
shapes() {
  ! cat "${outs[@]}" | grep -qvxE \
    "step [1-8] [a-z]+: (ok|FAILED)( [a-z_-]+=[A-Za-z0-9:._ -]+)* $s|DRILL RESULT (ok|FAILED) step=[0-8] $s $total"
}

# private: no output of any run holds a private word or a made-up table name.
private() {
  ! cat "${outs[@]}" | grep -qE \
    'zz-host-zz|zz-private-name|zz-secret-zz|zz_alpha|zz_beta|zz_gamma|zz_second|zz odd|zz_quiet|zz_virtual|zz_drill|zz-other|zz-settings|zz-folder|zz-marker-zz|zz-clash|zz-real|zz-past|zz-empty'
}

# unwritten: the restored store of the good run holds no trace of the write.
unwritten() {
  [ "$(cat "$outdir/good.tables")" = 'zz_alpha zz_beta zz_gamma' ]
}

# lacks <case> <text>: the text is nowhere in the output.
lacks() { ! grep -qF -e "$2" "$outdir/$1"; }

# judge <store> <check>: "ok" when the check prints exactly "ok".
judge() {
  if [ "$(sqlite3 -batch "$1" "PRAGMA $2;" 2>&1)" = ok ]; then echo ok; else echo FAILED; fi
}

# only_full <folder>: prints what the quick and the full check say about the
# made-up store; true when only the full one sees the fault.
only_full() {
  local both
  both="quick=$(judge "$ST/$1/mc.db" quick_check) full=$(judge "$ST/$1/mc.db" integrity_check)"
  echo "$both"
  [ "$both" = "quick=ok full=FAILED" ]
}

cases=(good empty half nostore nomanifest damaged textstore badother bare odd wal
  quiet zero notables nocount nowrite clash link crossed decoy second bak alone hollow)

# rows <drill script> <output folder>: runs every archive and prints the rows.
rows() {
  local script=$1 outdir=$2 c outs=()
  mkdir -p "$outdir"
  for c in "${cases[@]}"; do
    run "$c"
    outs+=("$outdir/$c")
    if [ "$c" = good ]; then
      sqlite3 /drill/x/mc.db "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;" 2>&1 \
        | paste -sd ' ' > "$outdir/good.tables"
    fi
  done
  local a store
  a=$(stat -c %s "$ST/a/good.tar.gz")
  store=$(stat -c %s "$ST/good/mc.db")
  row "R1 good archive" passed good \
    AND has good "step 2 list: ok entries=7 $s" \
    AND has good "step 3 unpack: ok top=5 store_bytes=$store $s" \
    AND has good "step 4 manifest: ok created=2026-01-02T03:04:05Z mc-commit=abc1234 $s" \
    AND has good "step 8 others: ok others=1 ok=1 empty=0 $s" \
    AND has good "DRILL RESULT ok step=0 $s archive_bytes=$a store_bytes=$store tables=3 rows=1007"
  row "R2 empty input" failed empty 1
  row "R3 half of the archive" failed half 2
  row "R4 no mc.db" failed nostore 2
  row "R5 no MANIFEST.txt" failed nomanifest 2
  row "R6 damaged data page" failed damaged 56
  row "R7 mc.db is a text file" failed textstore 5
  row "R8 bad second store" failed badother 8 AND has badother "step 8 others: FAILED others=1 ok=0 empty=0 $s"
  row "R9 manifest without the two lines" passed bare \
    AND has bare "step 4 manifest: ok created=unknown mc-commit=unknown $s"
  row "R10 odd and long manifest values" passed odd \
    AND has odd "step 4 manifest: ok created=2026-01-02T03:04:05Zx31mbA{15} mc-commit=A{40} $s"
  row "R11 privacy, all outputs" private
  row "R12 line shapes, good run and all outputs" shape AND shapes
  row "R13 WAL mode and a quoted table name" passed wal AND has wal "step 6 read: ok tables=4 rows=1009 $s"
  row "R14 fault only the integrity check sees" failed quiet 5 AND has quiet "step 5 integrity: FAILED lines=1 $s"
  row "R15 store of 0 bytes" failed zero 3
  row "R16 store without tables" failed notables 6
  row "R17 a table that cannot be counted" failed nocount 6
  row "R18 the write is refused" failed nowrite 7
  row "R19 nothing of the write stays" passed good AND unwritten
  row "R20 clean listing, incomplete unpacking" failed clash 3 \
    AND has clash "step 3 unpack: FAILED top=3 store_bytes=$store $s"
  row "R21 mc.db is a symbolic link" failed link 3
  row "R22 index disagrees with its table" failed crossed 5 AND only_full crossed
  row "R23 host line that holds a created text" passed decoy AND lacks decoy zz-marker-zz \
    AND has decoy "step 4 manifest: ok created=2026-01-02T03:04:05Z mc-commit=abc1234 $s"
  row "R24 second extra store damaged" failed second 8 \
    AND has second "step 8 others: FAILED others=2 ok=1 empty=0 $s"
  row "R25 only MANIFEST.txt.bak" failed bak 2
  row "R26 no extra store" passed alone AND has alone "step 8 others: ok others=0 ok=0 empty=0 $s"
  row "R27 extra store of 0 bytes" passed hollow \
    AND has hollow "step 8 others: ok others=2 ok=2 empty=1 $s"
}

rows "$DRILL" "$ST/out" | tee "$ST/rows"

# ----------------------------------------------------------------- mutants

mutants=0
caught=0

# mutant <name> <sed program>: the altered drill must turn a row to FAIL. A sed
# program that changes nothing, or breaks the syntax, counts as not caught.
mutant() {
  local file verdict red
  mutants=$((mutants + 1))
  file="$ST/mutants/m$mutants.sh"
  sed -E "$2" "$DRILL" > "$file"
  red=
  if cmp -s "$file" "$DRILL"; then
    verdict="not applied"
  elif ! bash -n "$file" 2> /dev/null; then
    verdict="syntax"
  else
    red=$(rows "$file" "$ST/mutants/out$mutants" | sed -nE 's/^FAIL (R[0-9]+) .*/\1/p' | paste -sd ' ')
    if [ -n "$red" ]; then verdict=caught; caught=$((caught + 1)); else verdict="NOT CAUGHT"; fi
  fi
  echo "mutant M$mutants $1: $verdict${red:+ by $red}"
}

mutant "integrity accepts any output" 's/^  \[ "\$rc" -eq 0 \] && .*/  true/'
mutant "integrity ignores the output, keeps the exit code" 's/ && \[ "\$out" = ok \]$//'
mutant "mc.db presence test removed" '/^grep -qxF \.\/mc\.db /d'
mutant "MANIFEST.txt presence test removed" '/^grep -qxF \.\/MANIFEST\.txt /d'
mutant "listing failure ignored" '/^tar -tzf /s/ \|\| v=FAILED$//'
mutant "host line printed" 's/^# Step 5:.*/grep "^host:" \/drill\/x\/MANIFEST.txt/'
mutant "exit code always 0" 's/^  exit 1$/  exit 0/'
mutant "commit instead of rollback" 's/^ROLLBACK;/COMMIT;/'
mutant "row sum is the table count" 's/^  rows=.*/  rows=$((rows + 1))/'
mutant "count failure ignored" 's/^(\[ "\$counted" -eq .*|sqlite3 .* < \/drill\/counts\.sql.*) \|\| v=FAILED$/\1/'
mutant "table names not quoted" 's/\\"%w\\"/%s/'
mutant "other stores not judged" '/^\[ "\$good" -eq /d'
mutant "write result not judged" '/^ROLLBACK;/s/ \|\| v=FAILED//; /^\[ "\$back" = /d'
mutant "manifest values not cleaned" 's/\| tr -cd [^|]*\|/|/'
mutant "manifest values not cut" 's/ \| cut -c 1-40//'
mutant "errors shown on the terminal" '/^exec 2>>/d'
mutant "empty store accepted" '/^\[ "\$store_bytes" -gt 0 \]/d'
mutant "store without tables accepted" '/^\[ "\$tables" -gt 0 \]/d'
mutant "unpack failure ignored" '/^tar -xzf /s/ \|\| v=FAILED$//'
mutant "symbolic link accepted as the store" 's/ && \[ ! -L "\$store" \]//'
mutant "quick check instead of the full one" 's/PRAGMA integrity_check;/PRAGMA quick_check;/'
mutant "manifest key not tied to the line start" 's/"s\/\^/"s\//'
mutant "extra stores stop after the first good one" 's/(good=\$\(\(good \+ 1\)\)); fi$/\1; break; fi/'
mutant "MANIFEST.txt matched as part of a line" 's/^grep -qxF (\.\/MANIFEST\.txt )/grep -qF \1/'
mutant "empty count always 0" 's/empty=\$\(\(empty \+ 1\)\)/empty=0/'
echo "MUTANTS caught $caught of $mutants"

ok=$(grep -c '^ok ' "$ST/rows")
fail=$(grep -c '^FAIL ' "$ST/rows")
echo "SELFTEST ok $ok fail $fail"
[ "$fail" -eq 0 ] && [ "$caught" -eq "$mutants" ]
