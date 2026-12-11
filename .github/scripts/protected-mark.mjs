// Marks a pull request whose diff touches a protected path. Run by
// .github/workflows/protected-mark.yml with main's copy of this file and of
// .github/protected-paths.json (the export of IMMUTABLE_FILES and
// IMMUTABLE_PREFIXES from src/tools/builtin/immutable-core.ts). Node built-ins
// only, so the workflow installs nothing.
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const MARKER = "<!-- protected-mark -->";
export const LABEL = "touches-protected";
export const BOT_LOGIN = "github-actions[bot]";
/** The most files the pull request files listing returns. */
export const MAX_FILES = 3000;
/** Paths listed in the comment before "and N more". */
export const LISTING_CAP = 50;

/** The check could not decide; the workflow fails and says so. */
export class CouldNotCheck extends Error {}

/** On the list: exact match for files, starts-with for prefixes, case-sensitive (as isImmutableCorePath). */
export function isProtected(list, path) {
  return list.files.includes(path) || list.prefixes.some((p) => path.startsWith(p));
}

/**
 * The protected paths a pull request's changed files touch, sorted and unique.
 * Both names of a rename count: `filename` and `previous_filename`.
 */
export function touchedPaths(list, files) {
  const hit = new Set();
  for (const f of files) {
    for (const p of [f.filename, f.previous_filename]) {
      if (typeof p === "string" && isProtected(list, p)) hit.add(p);
    }
  }
  return [...hit].sort();
}

/**
 * Control characters (C0, DEL, C1), zero-width and direction marks, the Arabic
 * letter mark, the byte-order mark, line and paragraph separators, bidirectional
 * embeddings, overrides and isolates.
 */
function isStripped(ch) {
  const c = ch.codePointAt(0);
  return (
    c < 0x20 ||
    (c >= 0x7f && c <= 0x9f) ||
    (c >= 0x200b && c <= 0x200f) ||
    c === 0x061c ||
    c === 0xfeff ||
    c === 0x2028 ||
    c === 0x2029 ||
    (c >= 0x202a && c <= 0x202e) ||
    (c >= 0x2066 && c <= 0x2069)
  );
}

/** `s` without the characters isStripped names. */
export function stripControls(s) {
  return [...String(s)].filter((ch) => !isStripped(ch)).join("");
}

/** A file name as a Markdown code span that nothing in the name can close early. */
export function codeSpan(name) {
  const text = stripControls(name);
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence} ${text} ${fence}`;
}

/** The comment: the hidden marker line first, then the touched paths (capped), or that none are touched. */
export function commentBody(touched, headSha) {
  const at = /^[0-9a-f]{40}$/.test(headSha ?? "") ? ` as of commit ${headSha}` : "";
  if (touched.length === 0) {
    return `${MARKER}\n**protected-mark:** this pull request no longer touches a protected path${at}.\n`;
  }
  const shown = touched.slice(0, LISTING_CAP).map((p) => `- ${codeSpan(p)}`);
  const more = touched.length - shown.length;
  return [
    MARKER,
    `**protected-mark:** this pull request touches ${touched.length} protected path${touched.length === 1 ? "" : "s"}${at}.`,
    "Protected paths are `IMMUTABLE_FILES` and `IMMUTABLE_PREFIXES` in `src/tools/builtin/immutable-core.ts` on `main`.",
    "",
    ...shown,
    ...(more > 0 ? [`- and ${more} more`] : []),
    "",
  ].join("\n");
}

/** The comment this check wrote: posted by the Actions bot AND starting with the marker. */
export function findMarkComment(comments) {
  return (
    comments.find(
      (c) =>
        c?.user?.login === BOT_LOGIN &&
        c?.user?.type === "Bot" &&
        typeof c.body === "string" &&
        c.body.startsWith(MARKER),
    ) ?? null
  );
}

const isStringList = (v) => Array.isArray(v) && v.every((s) => typeof s === "string" && s.length > 0);

/**
 * What to do on this pull request, from main's list, the pull request, its
 * changed files and its comments. Throws CouldNotCheck when it cannot decide.
 */
export function planMark({ list, pr, files, comments }) {
  if (!isStringList(list?.files) || list.files.length === 0 || !isStringList(list?.prefixes) || !list.prefixes.every((p) => p.endsWith("/"))) {
    throw new CouldNotCheck("the protected list from main is empty or malformed");
  }
  if (!Array.isArray(files) || !files.every((f) => typeof f?.filename === "string")) {
    throw new CouldNotCheck("the changed-files listing is malformed");
  }
  if (!Array.isArray(comments)) throw new CouldNotCheck("the comments listing is malformed");
  const expected = pr?.changed_files;
  if (!Number.isInteger(expected)) throw new CouldNotCheck("the pull request has no changed-files count");
  if (expected > MAX_FILES || files.length > MAX_FILES) {
    throw new CouldNotCheck(`the pull request changes ${expected} files, more than the ${MAX_FILES} the files listing returns`);
  }
  if (files.length !== expected) {
    throw new CouldNotCheck(`the files listing returned ${files.length} entries, the pull request reports ${expected} changed files`);
  }
  const touched = touchedPaths(list, files);
  const labelled = Array.isArray(pr.labels) && pr.labels.some((l) => l?.name === LABEL);
  const label = touched.length > 0 ? (labelled ? "keep" : "add") : labelled ? "remove" : "keep";
  const existing = findMarkComment(comments);
  if (existing && !Number.isInteger(existing.id)) throw new CouldNotCheck("the existing mark comment has no id");
  const body = commentBody(touched, pr.head?.sha);
  let comment = "none";
  if (existing) {
    if (existing.body !== body) comment = "update";
  } else if (touched.length > 0) {
    comment = "create";
  }
  return { touched, label, comment, commentId: existing ? existing.id : null, body };
}

/** Workflow entry: reads the fetched JSON files in `dir`, writes body.md there and the step outputs to `out`. */
export function main(dir, out = process.env.GITHUB_OUTPUT) {
  try {
    if (!dir || !out) throw new CouldNotCheck("usage: node protected-mark.mjs <dir>, with GITHUB_OUTPUT set");
    const read = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
    const pages = (name) => {
      const v = read(name);
      if (!Array.isArray(v)) throw new CouldNotCheck(`${name} is not a list of pages`);
      return v.flat();
    };
    const plan = planMark({
      list: read("protected-paths.json"),
      pr: read("pr.json"),
      files: pages("files.json"),
      comments: pages("comments.json"),
    });
    writeFileSync(join(dir, "body.md"), plan.body);
    appendFileSync(out, `label=${plan.label}\ncomment=${plan.comment}\ncomment_id=${plan.commentId ?? ""}\n`);
    console.log(`protected-mark: ${plan.touched.length} protected path(s) touched; label ${plan.label}; comment ${plan.comment}`);
  } catch (err) {
    const msg = stripControls(err instanceof Error ? err.message : err);
    console.log(`::error title=protected-mark::could not check: ${msg}`);
    process.exitCode = 1;
  }
}

const entry = (() => {
  try {
    return pathToFileURL(realpathSync(process.argv[1] ?? "")).href;
  } catch {
    return "";
  }
})();
if (import.meta.url === entry) main(process.argv[2]);
