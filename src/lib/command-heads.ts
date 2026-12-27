/**
 * Which programs a shell command names, reduced to a closed list of words, so
 * a trace record can say what kind of command ran without holding its text.
 */

/** At most this many distinct first words are kept per command. */
const HEADS_MAX = 4;
/** The only first words of a command that are recorded by name. */
const KNOWN_HEADS: ReadonlySet<string> = new Set(
  (
    "cd ls cat head tail grep egrep fgrep wc stat test find diff cmp cut tr sort uniq jq awk sed " +
    "echo printf true file du df pwd which date git npm npx node python python3 bash sh tsx make " +
    "rsync tar cp mv rm mkdir touch tee ln chmod chown install curl wget sqlite3 docker systemctl " +
    "crontab sleep timeout xargs env sudo nohup"
  ).split(" "),
);

/**
 * The first words of the command's segments, folder part removed, the first
 * HEADS_MAX distinct ones in order. Leading words that contain `=` are
 * skipped, and so is a segment whose first word is a redirect or only digits
 * (the tail of one, as in `2>&1`). A word outside KNOWN_HEADS becomes `?`, so
 * the result holds nothing but words of that list and `?`.
 */
export function commandHeads(command: string): string {
  const heads = new Set<string>();
  for (const segment of command.split(/[;&|(\r\n]/)) {
    const word = segment.split(/\s+/).find((w) => w !== "" && !w.includes("="));
    if (word === undefined || /^(?:\d+$|[<>])/.test(word)) continue;
    const name = word.slice(word.lastIndexOf("/") + 1);
    heads.add(KNOWN_HEADS.has(name) ? name : "?");
    if (heads.size === HEADS_MAX) break;
  }
  return [...heads].join(" ");
}
