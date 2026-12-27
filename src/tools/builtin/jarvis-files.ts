/**
 * Jarvis file system tools — thin wrappers over src/db/jarvis-fs.ts.
 *
 * The infrastructure (upsertFile, getFile, mirrorToDisk, etc.) lives
 * in the DB layer. These tools just expose it to the LLM with ACI
 * descriptions and parameter validation.
 */

import type { Tool } from "../types.js";
import { toMexTime } from "../../lib/timezone.js";
import {
  getFile,
  upsertFile,
  appendToFile,
  updateMetadata,
  deleteFile,
  listFiles,
  moveFile,
  searchFiles,
  tokenizeQuery,
  getJarvisKbRoot,
} from "../../db/jarvis-fs.js";
import type { JarvisFile } from "../../db/jarvis-fs.js";
import { DAY_LOG_MANAGED } from "../../db/jarvis-reindex.js";
import { currentRunTaskId } from "../rule-of-two.js";
import { currentExecutionContext } from "../../inference/execution-context.js";
import { hasExternalTag } from "../../lib/external-kb-policy.js";
import { declareReadbackGate, sha8 } from "../../lib/v8-4/readback.js";
import { scrubSecrets } from "../../lib/secret-refs.js";
import { traceNotesView } from "../../observability/memory-trace.js";
import { checkArtifactProvenance } from "../../lib/v8-4/provenance-gate.js";
import { autoLoadedRefusal, skillSaveRefusal } from "./unattended-writes.js";
import {
  LARGE_FILE_THRESHOLD,
  MAX_TOOL_RESULT_CHARS,
} from "../../config/constants.js";
import {
  isSkillFilePath,
  registerSkillFile,
  skillFileGuard,
  type SkillFileRegistrationInfo,
} from "../../skills/kb-file.js";
import {
  parseLineRanges,
  extractLineRanges,
  buildOutline,
  buildTail,
  countLines,
  PREVIEW_CHARS,
} from "../../lib/file-slicing.js";

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/**
 * The `external` tag publishes a row to the CRM (src/lib/external-kb-policy.ts),
 * so ADDING it is allowed only on an operator chat root (router-tracked,
 * attended). Background agents, scheduled, API, A2A and external runs are
 * refused; an external run is refused even when the row already has the tag.
 * Otherwise keeping a tag the row already has is not an add. Returns the
 * refusal JSON, or null to proceed.
 */
function externalTagRefusal(
  incoming: unknown,
  existingTags: string | undefined,
): string | null {
  if (!hasExternalTag(incoming)) return null;
  const ctx = currentExecutionContext();
  const operatorRoot =
    ctx?.routerRoot === true && !ctx.unattended && !ctx.externalTools;
  if (ctx?.externalTools || (!operatorRoot && !hasExternalTag(existingTags))) {
    return JSON.stringify({
      error: "the external tag is set only from an operator chat",
    });
  }
  return null;
}

/**
 * The large-file envelope as the tool returns it, with the end of the note in
 * `tail`. A result over MAX_TOOL_RESULT_CHARS is spilled to a file and only its
 * head is shown, so the field is left out when the result with it is longer.
 */
function withTail(content: string, envelope: Record<string, unknown>): string {
  const full = JSON.stringify({ ...envelope, tail: buildTail(content) });
  const fitted = full.length <= MAX_TOOL_RESULT_CHARS;
  traceNotesView(callTaskId(), { kind: "tail", fitted });
  return fitted ? full : JSON.stringify(envelope);
}

/** The task this tool call belongs to; undefined outside a run. */
function callTaskId(): string | undefined {
  return currentExecutionContext()?.taskId ?? currentRunTaskId();
}

export const jarvisFileReadTool: Tool = {
  name: "jarvis_file_read",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "jarvis_file_read",
      description: `Read a file from your internal knowledge base by path, or search by tags.

USE WHEN:
- You need to recall your directives, SOPs, or behavioral rules
- You need context about a project, client, or schedule
- You want to check what you've stored about a topic

LARGE FILE BEHAVIOR (>${LARGE_FILE_THRESHOLD} chars):
When the file is large AND you don't pass \`lines\`, this tool returns a structured envelope
INSTEAD of the full content:
  { truncated: true, total_chars, total_lines, outline: [...headings AND timestamped log entries ("- [HH:MM:SS] **WHO**: …", e.g. day-logs) with line numbers...],
    preview: <first ~${PREVIEW_CHARS} chars>, next_steps: [...] }
The preview is the first ~${PREVIEW_CHARS} chars only — DO NOT infer the file's content from it.
Read the outline (each entry is prefixed with its line number, e.g. "L42: # Section" or "L31: [11:45:00] USER: …"),
decide which sections matter, then call again with \`lines='42-90'\` for each one.

WORKFLOW for large files:
  1. jarvis_file_read(path="logs/day-logs/2026-04-04.md")  → {truncated, outline, preview}
  2. From the outline, pick sections of interest (line ranges)
  3. jarvis_file_read(path="...", lines="200-350")  → exact slice you need

For small files (≤${LARGE_FILE_THRESHOLD} chars), the full content is returned as before;
\`total_chars\` is included so you always know the file size.

DO NOT USE WHEN:
- The file is on the server's disk, not in the knowledge base: this tool reads only knowledge-base paths — use file_read when it is among your tools.
- You know a topic, not the path: this tool matches a path or tags, not words in the text — use jarvis_file_search when it is among your tools.

RETURNS: File content + metadata (tags, qualifier, priority, related files), with
\`total_chars\` always present. If searching by tags, returns each matching file's path, title and metadata, without content.

AFTER READING: When reporting data from this file, cite the path. If the data is time-sensitive, note when it was last updated.`,
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              'Virtual file path (e.g. "directives/core.md", "projects/example-project/README.md"). Omit to search by tags.',
          },
          lines: {
            type: "string",
            description:
              "Read only specific line ranges. Format: 'N-M' (single range, e.g. '1-200'), 'N' (single line, e.g. '42'), or comma-separated multiple ranges (e.g. '1-50,200-250'). Lines are 1-indexed and inclusive. Out-of-range ends are clamped to the file size. Maximum 2000 lines per call (response sets `line_capped: true` if hit — paginate by issuing follow-up calls with non-overlapping ranges). Use this on large files after reading the outline returned by an unscoped call.",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description:
              'Search by tags. Returns files matching ANY tag. Example: ["crm", "directive"]',
          },
        },
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const path = args.path as string | undefined;
    const tags = args.tags as string[] | undefined;
    // Coerce — LLM occasionally passes lines as a number; raw cast would mask
    // that as a runtime TypeError on .trim() (qa W3).
    const linesSpec = args.lines == null ? undefined : String(args.lines);

    // NorthStar is retired (2026-11-03) — refused / filtered, see immutable-core.ts.
    const { northStarRetiredGuard, isNorthStarPath } = await import("./immutable-core.js");
    const kbRoot = getJarvisKbRoot();

    if (path) {
      const nsRefused = northStarRetiredGuard([path], kbRoot);
      if (nsRefused) return JSON.stringify(nsRefused);
      const file = getFile(path);
      if (!file) {
        return JSON.stringify({ error: `File not found: ${path}` });
      }

      // Fetch related files (1 hop)
      let related: Array<{ path: string; title: string }> = [];
      try {
        const relatedIds = JSON.parse(file.related_to) as string[];
        if (relatedIds.length > 0) {
          related = relatedIds
            .map((rid) => getFile(rid))
            .filter((f): f is JarvisFile => f !== null)
            .filter((f) => !isNorthStarPath(f.path, kbRoot))
            .map((f) => ({ path: f.path, title: f.title }));
        }
      } catch {
        /* ignore */
      }

      // Ruling 3c, audit R7 B-1: scrub the WHOLE content before any slice,
      // preview or outline (scrub-before-cut); fails closed with {error}.
      let content: string;
      try {
        content = scrubSecrets(file.content);
      } catch (err) {
        return JSON.stringify({
          error: `No pude ocultar las credenciales guardadas del archivo: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      const totalChars = content.length;
      const totalLines = countLines(content);

      // Branch A: caller asked for a specific slice → return that slice + meta
      if (linesSpec !== undefined) {
        let ranges;
        try {
          ranges = parseLineRanges(linesSpec);
        } catch (err) {
          return JSON.stringify({
            error: `Invalid lines spec: ${err instanceof Error ? err.message : err}`,
          });
        }
        const { slice, sliceLines, clamped, lineCapped } = extractLineRanges(
          content,
          ranges,
        );
        return JSON.stringify({
          path: file.path,
          title: file.title,
          content: slice,
          lines: linesSpec,
          slice_lines: sliceLines,
          total_chars: totalChars,
          total_lines: totalLines,
          ...(clamped && { clamped: true }),
          ...(lineCapped && { line_capped: true }),
          tags: JSON.parse(file.tags),
          qualifier: file.qualifier,
          condition: file.condition,
          priority: file.priority,
          related,
          updatedAt: toMexTime(file.updated_at),
        });
      }

      // Branch B: large file with no slice asked → return structured envelope
      // (truncated flag at the TOP of the JSON, outline with line numbers, small preview)
      if (totalChars > LARGE_FILE_THRESHOLD) {
        const outline = buildOutline(content);
        return withTail(content, {
          path: file.path,
          title: file.title,
          truncated: true,
          total_chars: totalChars,
          total_lines: totalLines,
          outline,
          preview: content.slice(0, PREVIEW_CHARS),
          next_steps: [
            `File is ${totalChars} chars / ${totalLines} lines — full content NOT returned.`,
            `Pick a section from \`outline\` (each entry has its line number) and call again with lines='START-END' to read the slice.`,
            `Example: jarvis_file_read(path="${file.path}", lines="1-200")`,
          ],
          tags: JSON.parse(file.tags),
          qualifier: file.qualifier,
          condition: file.condition,
          priority: file.priority,
          related,
          updatedAt: toMexTime(file.updated_at),
        });
      }

      // Branch C: small file → full content + total_chars (existing shape + meta)
      return JSON.stringify({
        path: file.path,
        title: file.title,
        content,
        total_chars: totalChars,
        total_lines: totalLines,
        tags: JSON.parse(file.tags),
        qualifier: file.qualifier,
        condition: file.condition,
        priority: file.priority,
        related,
        updatedAt: toMexTime(file.updated_at),
      });
    }

    if (tags && tags.length > 0) {
      const matches = listFiles({ tags }).filter(
        (f) => !isNorthStarPath(f.path, kbRoot),
      );
      return JSON.stringify({
        results: matches.map((f) => ({
          ...f,
          preview: undefined, // size is enough for listing
        })),
        total: matches.length,
      });
    }

    return JSON.stringify({
      error: "Provide either path or tags to read files.",
    });
  },
};

export const jarvisFileWriteTool: Tool = {
  name: "jarvis_file_write",
  readOnlyHint: false,
  // Same logic as file_write: silent overwrite destroys prior content.
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "jarvis_file_write",
      description: `Create or overwrite a file in the Jarvis Knowledge Base.

USE WHEN:
- You learn something about a person, project, or domain → write to knowledge/
- New project info → projects/{slug}/README.md or projects/{slug}/notes/
- User preferences or personal data → knowledge/preferences/ or knowledge/people/
- SOPs or procedures → knowledge/procedures/
- Decision records → logs/decisions/

PATHS — follow the hierarchy:
- "directives/*.md" — standing orders. REFUSED by this tool (STANDING_ORDERS_PROTECTED): create, modify or remove them ONLY via jarvis_propose_directive → operator approval.
- "NorthStar/" — RETIRED, refused by every jarvis_file_* tool (NORTHSTAR_RETIRED). Tasks, goals and objectives come from the projects list (project_list, projects/{slug}/README.md) plus the day-log (logs/day-logs/).
- "projects/{slug}/*.md" — project-specific files. README.md in each project.
- "knowledge/people/*.md" — contacts, relationships
- "knowledge/procedures/*.md" — SOPs, protocols
- "knowledge/preferences/*.md" — user preferences
- "knowledge/domain/*.md" — domain knowledge
- "logs/day-logs/*.md" — daily interaction logs (mechanical, don't write manually)
- "logs/sessions/*.md" — auto-persist session data (mechanical, don't write manually)
- "logs/decisions/*.md" — decision records
- "inbox/*.md" — new info to process

QUALIFIERS:
- "enforce" — MANDATORY rules (auto-injected, prefix "MANDATORY:")
- "always-read" — Auto-injected every task (use VERY sparingly — budget is tight)
- "reference" — Available via jarvis_file_read (DEFAULT — use this for most files)
- "workspace" — Scratch space for ongoing work

PROVENANCE: figures (amounts, %, counts, M/B) must come from a tool result of this run or the user's message, or their paragraph/table must carry "fuente: <url|archivo|herramienta>", "calc: <expresión>" or "supuesto: <por qué>". Unsourced figures are REJECTED (the error lists them); a figure from memory stays in chat as "~X (sin verificar)".

DO NOT USE WHEN: the path is under directives/ — use jarvis_propose_directive instead.

AFTER WRITING: Report what you did — path, title, qualifier. If updating an existing file, mention what changed.`,
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              'File path ending in .md. Follow the hierarchy: "projects/my-project/README.md", "knowledge/people/name.md", etc.',
          },
          title: {
            type: "string",
            description: "Human-readable title for the file",
          },
          content: {
            type: "string",
            description: "Full Markdown content of the file",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Tags for categorization and search.",
          },
          qualifier: {
            type: "string",
            enum: [
              "always-read",
              "conditional",
              "reference",
              "workspace",
              "enforce",
            ],
            description:
              'How this file should be used. Default: reference. "enforce" is downgraded to "reference".',
          },
          condition: {
            type: "string",
            description:
              'When qualifier is "conditional": the tool groups this file goes with, named by including crm, google, wordpress, coding, browser, schedule, reporting, research, teaching or social (matched anywhere in the text, in any case). Default: none.',
          },
          priority: {
            type: "number",
            description:
              "Read order priority (0=highest, 100=lowest). Default: 50",
          },
          related_to: {
            type: "array",
            items: { type: "string" },
            description: "Paths of related files, stored with the file. Default: none.",
          },
        },
        required: ["path", "title", "content"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const path = args.path as string;
    const title = args.title as string;
    const content = args.content as string;
    const tags = (args.tags as string[]) ?? [];
    let qualifier = (args.qualifier as string) ?? "reference";
    const condition = (args.condition as string) ?? null;
    const priority = (args.priority as number) ?? 50;
    const relatedTo = (args.related_to as string[]) ?? [];

    // Standing orders are never written here — see immutable-core.ts.
    const { standingOrdersGuard, projectRecordGuard, northStarRetiredGuard } = await import("./immutable-core.js");
    const nsRefused = northStarRetiredGuard([path], getJarvisKbRoot());
    if (nsRefused) return JSON.stringify(nsRefused);
    const soRefused = standingOrdersGuard([path], getJarvisKbRoot());
    if (soRefused) return JSON.stringify(soRefused);
    const recordRefused = projectRecordGuard([path], getJarvisKbRoot());
    if (recordRefused) return JSON.stringify(recordRefused);

    // Prevent LLM from self-promoting files to enforce — reserved for user
    if (qualifier === "enforce") {
      qualifier = "reference";
    }

    if (!path.endsWith(".md")) {
      return JSON.stringify({ error: "All files must end with .md" });
    }

    // Mechanically managed paths — LLM cannot overwrite. `appendDayLog()`
    // (day-log.ts) and `checkAndWriteSessionEnd()` (session-end-writer.ts)
    // write `logs/day-logs/`. Curated narratives belong under
    // `logs/day-narratives/`.
    if (path.startsWith("logs/day-logs/")) {
      return JSON.stringify({ error: DAY_LOG_MANAGED });
    }

    const prior = getFile(path);
    const tagRefused = externalTagRefusal(tags, prior?.tags);
    if (tagRefused) return tagRefused;
    const classRefused = autoLoadedRefusal(path, prior?.qualifier, qualifier);
    if (classRefused) return classRefused;

    // Usability Phase 3.2: figures written to the KB need provenance.
    const priorContent = prior?.content ?? null;
    const provenance = checkArtifactProvenance({
      tool: "jarvis_file_write",
      artifact: `kb:${path}`,
      text: content,
      priorContent,
    });
    if (!provenance.ok) return provenance.error!;

    // A SKILL.md is registered (critic-gated) BEFORE it lands — see kb-file.ts.
    let skill: SkillFileRegistrationInfo | undefined;
    let certifySkill: (() => Promise<SkillFileRegistrationInfo>) | undefined;
    if (isSkillFilePath(path, getJarvisKbRoot())) {
      const skillRefused = skillSaveRefusal();
      if (skillRefused) return skillRefused;
      const registration = await registerSkillFile(path, content, priorContent);
      if (!registration.ok) return JSON.stringify(registration.error);
      skill = registration.skill;
      certifySkill = registration.certify;
    }

    upsertFile(
      path,
      title,
      content,
      tags,
      qualifier,
      priority,
      condition,
      relatedTo,
    );
    // Phase 2 read-back: the harness re-reads this row at completion and
    // compares the content hash — "KB actualizado" must be provable.
    declareReadbackGate(
      currentRunTaskId(),
      "jarvis_file_write",
      `kb:${path}`,
      `KB ${path} escrito y legible`,
      { path, sha8: sha8(content) },
    );
    // Test the registered version now that the file agrees with it.
    if (certifySkill) skill = await certifySkill();

    return JSON.stringify({
      success: true,
      path,
      qualifier,
      priority,
      ...(skill ? { skill } : {}),
    });
  },
};

export const jarvisFileUpdateTool: Tool = {
  name: "jarvis_file_update",
  readOnlyHint: false,
  destructiveHint: false,
  // Append + metadata changes accumulate — re-running the same call appends again.
  idempotentHint: false,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "jarvis_file_update",
      description: `Append content to an existing file, or update its metadata (tags, qualifier, priority).

USE WHEN:
- You need to add new information to an existing file without rewriting it
- You want to change a file's qualifier or priority
- You're building up a document incrementally

PROVENANCE: same rule as jarvis_file_write — figures in the appended text must come from a tool result of this run or the user's message, or the paragraph must carry "fuente:" / "calc:" / "supuesto:"; unsourced figures are REJECTED.

DO NOT USE WHEN:
- You want to replace or remove text in the file, or the file does not exist yet: this tool adds text only at the end of an existing file — use jarvis_file_write when it is among your tools.
- You want to change a standing order (directives/): this tool does not write there — use jarvis_propose_directive when it is among your tools.
- You want to change a project's record (projects/<slug>/project.md): this tool does not write it — use project_update when it is among your tools.
- You want to add to the day-log (logs/day-logs/): the system writes it and this tool does not append there; narrative goes to logs/day-narratives/.`,
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Path of the file to update",
          },
          append: {
            type: "string",
            description: "Markdown content to append to the end of the file",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Replace tags (if provided).",
          },
          qualifier: {
            type: "string",
            enum: [
              "always-read",
              "enforce",
              "conditional",
              "reference",
              "workspace",
            ],
            description:
              'Change qualifier (if provided). "enforce" is downgraded to "reference".',
          },
          priority: {
            type: "number",
            description: "Change priority (if provided)",
          },
        },
        required: ["path"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    let declaredAt = new Date().toISOString().slice(0, 19).replace("T", " ");
    const path = args.path as string;
    const append = args.append as string | undefined;
    const tags = args.tags as string[] | undefined;
    let qualifier = args.qualifier as string | undefined;
    const priority = args.priority as number | undefined;

    // Standing orders are never updated here — see immutable-core.ts.
    const { standingOrdersGuard, projectRecordGuard, northStarRetiredGuard } = await import("./immutable-core.js");
    const nsRefused = northStarRetiredGuard([path], getJarvisKbRoot());
    if (nsRefused) return JSON.stringify(nsRefused);
    const soRefused = standingOrdersGuard([path], getJarvisKbRoot());
    if (soRefused) return JSON.stringify(soRefused);
    const recordRefused = projectRecordGuard([path], getJarvisKbRoot());
    if (recordRefused) return JSON.stringify(recordRefused);
    const skillRefused = skillFileGuard([path], getJarvisKbRoot());
    if (skillRefused) return JSON.stringify(skillRefused);

    // Prevent LLM from self-promoting files to enforce — reserved for user
    if (qualifier === "enforce") {
      qualifier = "reference";
    }

    // Mechanically managed paths — LLM cannot append to the raw day log.
    if (path.startsWith("logs/day-logs/")) {
      return JSON.stringify({
        error:
          "logs/day-logs/ is mechanically managed (verbatim interaction log). Append narrative to logs/day-narratives/ instead.",
      });
    }

    const existing = getFile(path);
    if (!existing) {
      return JSON.stringify({ error: `File not found: ${path}` });
    }
    const tagRefused = externalTagRefusal(tags, existing.tags);
    if (tagRefused) return tagRefused;
    const classRefused = autoLoadedRefusal(path, existing.qualifier, qualifier);
    if (classRefused) return classRefused;

    if (append) {
      const provenance = checkArtifactProvenance({
        tool: "jarvis_file_update",
        artifact: `kb:${path}`,
        text: append,
      });
      if (!provenance.ok) return provenance.error!;
      // Read-back freshness reference, taken BEFORE the write (second
      // precision, same clock as SQLite's datetime('now')) so a sub-second
      // boundary can never report the row as older than the claim.
      declaredAt = new Date().toISOString().slice(0, 19).replace("T", " ");
      appendToFile(path, append);
    }

    // Update metadata if provided
    if (tags || qualifier || priority !== undefined) {
      updateMetadata(path, {
        tags: tags ?? undefined,
        qualifier: qualifier ?? undefined,
        priority: priority ?? undefined,
      });
    }

    const updated = getFile(path);
    // R1 audit W8: hashing the post-update row is a tautology. Prove what
    // the update CLAIMED instead — the appended text must be present (and
    // the row fresh). Metadata-only updates prove existence + freshness.
    declareReadbackGate(
      currentRunTaskId(),
      "jarvis_file_update",
      `kb:${path}`,
      `KB ${path} actualizado y legible`,
      {
        path,
        ...(typeof append === "string" && append.trim()
          ? (() => {
              // Audit R7 B-1(b): the gate payload is stored at rest and its
              // text is quoted in evidence — never the resolved value. Scrub
              // the WHOLE appended text before the cut; the verifier compares
              // it against the scrubbed file. No scrub → no must_contain.
              try {
                return {
                  must_contain: scrubSecrets(append.trim()).slice(0, 160),
                };
              } catch {
                return {};
              }
            })()
          : {}),
        declared_at: declaredAt,
      },
    );
    return JSON.stringify({
      success: true,
      path,
      contentLength: updated?.content.length ?? 0,
      qualifier: updated?.qualifier,
      priority: updated?.priority,
    });
  },
};

export const jarvisFileListTool: Tool = {
  name: "jarvis_file_list",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "jarvis_file_list",
      description: `List files in your knowledge base, optionally filtered by tags, qualifier, or path prefix.

USE WHEN:
- You want to see what's in your knowledge base
- You're looking for files on a topic
- You need to check which files are auto-injected (always-read/enforce)

NAVIGATION GUIDE — use these prefixes:
- "projects/" — all active project folders (README.md in each)
- "logs/day-logs/" — the day-log, the only record of work done (tasks, goals and objectives = project_list + the day-log; NorthStar/ is retired and refused)
- "knowledge/people/" — contacts and relationships
- "knowledge/procedures/" — SOPs
- "directives/" — standing orders (read-only for the file tools; changes go through jarvis_propose_directive)

TIP: If you know WHAT you're looking for but not WHERE, use jarvis_file_search instead — it searches content, not just paths.`,
      parameters: {
        type: "object",
        properties: {
          prefix: {
            type: "string",
            description:
              'Filter by path prefix (e.g. "projects/", "knowledge/", "logs/")',
          },
          qualifier: {
            type: "string",
            enum: [
              "always-read",
              "enforce",
              "conditional",
              "reference",
              "workspace",
            ],
            description: "Filter by qualifier",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Filter by tags (ANY match)",
          },
          limit: {
            type: "integer",
            description:
              "Max files to list (default 100, max 500). A bare call over the whole KB is ~1,000 paths — narrow with prefix instead of raising this.",
          },
        },
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    // NorthStar is retired (2026-11-03): a NorthStar/ prefix is refused and
    // its rows never appear in any other listing — see immutable-core.ts.
    const { northStarRetiredGuard, isNorthStarPath } = await import("./immutable-core.js");
    const nsRefused = northStarRetiredGuard([args.prefix], getJarvisKbRoot());
    if (nsRefused) return JSON.stringify(nsRefused);
    const results = listFiles({
      prefix: args.prefix as string | undefined,
      qualifier: args.qualifier as string | undefined,
      tags: args.tags as string[] | undefined,
    }).filter((f) => !isNorthStarPath(f.path, getJarvisKbRoot()));
    // Pre-formatted: file listing with path, size, qualifier
    if (results.length === 0) return "📂 No files found.";
    // Every sibling clamps its output; this one dumped the whole index
    // (~1,077 rows, ~20K tokens) on a bare call (logic audit F25).
    const limit = Math.trunc(
      Math.min(Math.max(Number(args.limit) || 100, 1), 500),
    );
    // Clamped: keep the newest rows. priority/path order cut a date-named
    // folder (logs/day-logs/) to its OLDEST files and hid today's.
    const clamped = results.length > limit;
    const shown = clamped
      ? [...results]
          .sort(
            (a, b) =>
              (b.updated_at ?? "").localeCompare(a.updated_at ?? "") ||
              a.path.localeCompare(b.path),
          )
          .slice(0, limit)
      : results;
    const lines = [
      clamped
        ? `📂 **${results.length} files** — showing the ${limit} most recently updated, newest first`
        : `📂 **${results.length} files**`,
    ];
    for (const f of shown) {
      const sizeStr =
        f.size > 1024 ? `${(f.size / 1024).toFixed(1)}K` : `${f.size}B`;
      lines.push(`  ${f.path} (${sizeStr}, ${f.qualifier})`);
    }
    if (results.length > shown.length) {
      lines.push(
        `  … ${results.length - shown.length} more, older files not shown — narrow with prefix (e.g. "projects/") or raise limit`,
      );
    }
    return lines.join("\n");
  },
};

export const jarvisFileDeleteTool: Tool = {
  name: "jarvis_file_delete",
  requiresConfirmation: true,
  deferred: true, // S5: precious paths need user confirmation
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "jarvis_file_delete",
      description: `Delete a file from your knowledge base.

USE WHEN:
- A file is outdated and no longer relevant
- You're cleaning up workspace files after completing a task

CAUTION: Files in knowledge/, projects/ require user confirmation. directives/ (standing orders) cannot be deleted here — use jarvis_propose_directive with change_type "remove" when it is among your tools.
First call returns CONFIRMATION_REQUIRED — present the file to the user, ask to confirm.
After user confirms, call again with confirmed:true to proceed.

DO NOT USE WHEN:
- You want to delete several files: this tool takes one path per call — use jarvis_files_batch_delete when it is among your tools.
- You want to remove a project: this tool does not delete a project's record or its folder; project_update, when it is among your tools, can set the project's status to "archived".
- The file is on the server's disk, not in the knowledge base: this tool deletes only knowledge-base entries — use file_delete when it is among your tools.`,
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Path of the file to delete",
          },
          confirmed: {
            type: "boolean",
            description:
              "Set to true after user has confirmed deletion of a precious file",
          },
        },
        required: ["path"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const path = args.path as string;
    const confirmed = args.confirmed === true;

    // Standing orders are never deleted here (confirmed:true included) — see immutable-core.ts.
    const { standingOrdersGuard, projectRecordGuard, northStarRetiredGuard } = await import("./immutable-core.js");
    const nsRefused = northStarRetiredGuard([path], getJarvisKbRoot());
    if (nsRefused) return JSON.stringify(nsRefused);
    const soRefused = standingOrdersGuard([path], getJarvisKbRoot());
    if (soRefused) return JSON.stringify(soRefused);
    const recordRefused = projectRecordGuard([path], getJarvisKbRoot());
    if (recordRefused) return JSON.stringify(recordRefused);
    const skillRefused = skillFileGuard([path], getJarvisKbRoot());
    if (skillRefused) return JSON.stringify(skillRefused);
    const classRefused = autoLoadedRefusal(path, getFile(path)?.qualifier);
    if (classRefused) return classRefused;

    // S5: Precious path protection — require confirmation for valuable KB content
    if (!confirmed) {
      const { isPreciousPath } = await import("./immutable-core.js");
      const precious = isPreciousPath(path);
      if (precious.precious) {
        return JSON.stringify({
          error: "CONFIRMATION_REQUIRED",
          message: `This file is in a protected area (${precious.reason}). Present the file path to the user and ask: '¿Lo elimino?' After confirmation, call again with confirmed:true.`,
          path,
        });
      }
    }

    const deleted = deleteFile(path);
    if (!deleted) {
      return JSON.stringify({ error: `File not found: ${path}` });
    }
    return JSON.stringify({ success: true, deleted: path });
  },
};

export const jarvisFileMoveTool: Tool = {
  name: "jarvis_file_move",
  deferred: true,
  readOnlyHint: false,
  destructiveHint: false, // rename/move, not delete; reversible
  idempotentHint: false, // second call fails (source no longer at original path)
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "jarvis_file_move",
      description: `Move/rename a file in your knowledge base. Atomic operation — content never passes through the LLM.

USE WHEN:
- Reorganizing the file system (moving files between directories)
- Renaming a file to a better path
- Migrating files from old paths to new ones

THIS IS A TRANSPORT OPERATION — use it instead of jarvis_file_read + jarvis_file_write when you only need to move a file without modifying its content. It's faster and doesn't consume context.

For batch moves, call this tool multiple times (one per file).

DO NOT USE WHEN:
- A file already exists at new_path and must be kept: this tool replaces it, and the file that was there is deleted.
- You want a copy and to keep the original: this tool moves the entry to new_path.
- The file is a standing order (directives/), a project record or its folder (projects/<slug>/project.md) or a skill's SKILL.md: this tool moves none of them, in or out.`,
      parameters: {
        type: "object",
        properties: {
          old_path: {
            type: "string",
            description: "Current file path",
          },
          new_path: {
            type: "string",
            description: "Destination file path",
          },
        },
        required: ["old_path", "new_path"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const oldPath = args.old_path as string;
    const newPath = args.new_path as string;
    if (!oldPath || !newPath)
      return JSON.stringify({ error: "old_path and new_path are required" });

    // Standing orders are never moved in or out — see immutable-core.ts.
    const { standingOrdersGuard, projectRecordGuard, northStarRetiredGuard } = await import("./immutable-core.js");
    const nsRefused = northStarRetiredGuard([oldPath, newPath], getJarvisKbRoot());
    if (nsRefused) return JSON.stringify(nsRefused);
    const soRefused = standingOrdersGuard([oldPath, newPath], getJarvisKbRoot());
    if (soRefused) return JSON.stringify(soRefused);
    const recordRefused = projectRecordGuard([oldPath, newPath], getJarvisKbRoot());
    if (recordRefused) return JSON.stringify(recordRefused);
    const skillRefused = skillFileGuard([oldPath, newPath], getJarvisKbRoot());
    if (skillRefused) return JSON.stringify(skillRefused);
    // The note moved and the note it would replace.
    const classRefused =
      autoLoadedRefusal(oldPath, getFile(oldPath)?.qualifier) ??
      autoLoadedRefusal(newPath, getFile(newPath)?.qualifier);
    if (classRefused) return classRefused;

    const moved = moveFile(oldPath, newPath);
    if (!moved) {
      return JSON.stringify({ error: `File not found: ${oldPath}` });
    }
    return JSON.stringify({ success: true, moved: `${oldPath} → ${newPath}` });
  },
};

/** Marks a jarvis_file_search result that came from the any-word second try. */
const PARTIAL_MATCH_LINE =
  "Partial match: no file text holds every word of the query; these hold some of them (text or path).";

/** Spanish and English function words: nearly every note holds them, so in the second try they would outrank the real word. */
const FUNCTION_WORDS = new Set(
  (
    "el la los las un una unas de del al en con por para sin sobre entre desde hasta " +
    "que como ni pero si lo le les se su sus me mi es son esta este hay " +
    "the an of to in on at for with from by and or as it this that is are was be"
  ).split(" "),
);

/** The second try reads the index once per word, on the main thread. */
const MAX_PARTIAL_WORDS = 12;

/** The distinct query words that carry meaning (accents ignored for the list). */
function realWords(query: string): string[] {
  return [...new Set(tokenizeQuery(query))].filter(
    (t) =>
      !FUNCTION_WORDS.has(t.normalize("NFD").replace(/[\u0300-\u036f]/g, "")),
  );
}

export const jarvisFileSearchTool: Tool = {
  name: "jarvis_file_search",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "jarvis_file_search",
      description: `Search the files in your Knowledge Base by keyword. Searches file content, titles, and paths.

USE WHEN:
- You need to find which files mention a topic, project, person, or concept
- jarvis_file_list found nothing by path but you suspect the info exists somewhere
- User asks "qué sabes sobre X?" or "dónde hay info de X?"
- PREFER THIS over jarvis_file_list when you know WHAT you want but not WHERE it is

DO NOT USE WHEN:
- You are looking for text in files on the server's disk (code, logs, attachments): this tool searches only the knowledge base — use grep when it is among your tools.
- You want the files under a folder: this tool matches words and returns at most 30 hits — use jarvis_file_list when it is among your tools.

Returns: matching file paths + short snippet around the match, plus a citation per hit: \`L<n>\` = 1-indexed line of the first line holding the query terms, \`§ <heading>\` = the section it sits in, and a ready-made \`lines='N-M'\` range around it. Does NOT return full content — use jarvis_file_read on specific results, when it is among your tools, to get details.

WORKFLOW: search → pick best match → jarvis_file_read(path, lines=<the range printed on the hit, verbatim>), when it is among your tools, to jump straight to the cited section (skip the outline round-trip). Never narrate from snippet alone.`,
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Keyword to search for in file content, titles, and paths",
          },
          limit: {
            type: "number",
            description: "Max results (default: 15)",
          },
        },
        required: ["query"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const query = args.query as string;
    if (!query) return JSON.stringify({ error: "query is required" });

    // NorthStar is retired (2026-11-03): its rows never surface here. Fetch
    // the full ranked set (searchFiles already scans to its hard cap and only
    // slices at the end), drop NorthStar/, then cut to `limit` so a retired
    // row never costs a visible slot.
    const { isNorthStarPath } = await import("./immutable-core.js");
    const kbRoot = getJarvisKbRoot();
    const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 30);
    const visible = (text: string, anyWord: boolean) =>
      searchFiles(text, Number.MAX_SAFE_INTEGER, anyWord)
        .filter((r) => !isNorthStarPath(r.path, kbRoot))
        .slice(0, limit);
    let results = visible(query, false);
    // Nothing holds every word (nor the whole phrase): try once more with any
    // of the real ones. Pointless for a query of a single word.
    const words = realWords(query);
    const partial =
      results.length === 0 &&
      new Set(tokenizeQuery(query)).size >= 2 &&
      words.length >= 1 &&
      words.length <= MAX_PARTIAL_WORDS;
    if (partial) {
      results = visible(words.join(" "), true);
      traceNotesView(callTaskId(), {
        kind: "partial",
        hits: results.length,
        words: words.length,
      });
    }

    if (results.length === 0) {
      return `No files found matching "${query}" in the Knowledge Base.`;
    }

    const lines = [`🔍 ${results.length} files matching "${query}":`];
    // Above the rows, so a cut of the tail never leaves them unmarked.
    if (partial) lines.push(PARTIAL_MATCH_LINE);
    lines.push("");
    for (const r of results) {
      // Range is pre-computed so the model never does the arithmetic:
      // `L-20` is < 1 for 63% of live hits (qa-audit W1).
      const cite =
        r.line != null
          ? ` — L${r.line}${r.section ? ` · § ${r.section}` : ""} · lines='${Math.max(1, r.line - 20)}-${r.line + 40}'`
          : "";
      lines.push(`[${r.path}] (${r.size} bytes)${cite}`);
      lines.push(`  ${r.snippet}`);
      lines.push("");
    }
    return lines.join("\n");
  },
};

// ---------------------------------------------------------------------------
// Batch tools (queue #17 Pattern A — bulk-throughput throttle fix).
//
// Single-item jarvis_file_write / jarvis_file_delete each consume one runner
// turn. Bulk tasks (NS reconstruction at 53× writes, NS bulk-delete at 54×
// deletes) hit MAX_ROUNDS_CODING=55 because the throughput is throttled at
// 1 op/turn. Raising the cap is the wrong fix — it postpones failure to
// N=100 and multiplies cost linearly. These batch tools collapse N rounds
// → 1 while preserving per-item atomicity and side-effect invariants
// (pgvector / Drive / FS-mirror sync).
//
// Design:
// - Cap at 50 items per call. Defensive against a hostile or buggy LLM
//   trying to walk a directory inside a single tool call.
// - Partial error policy: per-item status; one item's failure does NOT
//   abort the batch. Each underlying op is independently atomic at the DB
//   layer, so partial-batch failures are recoverable by re-issuing only
//   the failed items.
// - Same precious-path confirmation flow as single-item delete: precious
//   paths in the batch trigger CONFIRMATION_REQUIRED with the explicit
//   list, requiring `confirmed:true` to proceed.
// ---------------------------------------------------------------------------

const BATCH_CAP = 50;

export const jarvisFilesBatchWriteTool: Tool = {
  name: "jarvis_files_batch_write",
  deferred: true,
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "jarvis_files_batch_write",
      description: `Create or overwrite MULTIPLE files in the Jarvis Knowledge Base in one tool call. Same per-file semantics as jarvis_file_write — use this when you need to write 3+ files in one task.

USE WHEN:
- Reconstructing a section of the KB (≥3 files)
- Bulk-creating project scaffolding (README + notes/ + planning/)
- Replaying a snapshot of multiple files
- Any operation that would otherwise call jarvis_file_write 3+ times in one task

DO NOT USE FOR:
- Single files (call jarvis_file_write directly — clearer intent, no array boilerplate)
- Mixed write+delete operations (use the two batch tools sequentially, or single-item tools)
- More than ${BATCH_CAP} files (cap enforced; split into multiple calls)

PATH HIERARCHY AND QUALIFIERS: see jarvis_file_write description — the same rules apply per item (paths must end .md, logs/day-logs/ is blocked, qualifier "enforce" is silently downgraded to "reference", projects/ + knowledge/ are the canonical homes; NorthStar/ is retired and refused with NORTHSTAR_RETIRED).

PER-FILE PARAMETERS — same as jarvis_file_write: path (.md required), title, content, optional tags, qualifier, condition, priority, related_to. Each file is validated and written independently.

ERROR POLICY: partial. One item's failure does NOT abort the batch. Response includes per-item status. After a partial-failure response, re-issue ONLY the failed items (do not retry the successful ones). Duplicate paths within the same call are de-duplicated up front (only the first occurrence is written) — pre-deduplicate if you want full visibility per item.

RESPONSE SHAPE: {success, total, ok, errors, results: [{path, status, error?}, ...]}.`,
      parameters: {
        type: "object",
        properties: {
          files: {
            type: "array",
            description: `Array of file specs to write. Max ${BATCH_CAP} per call.`,
            minItems: 1,
            maxItems: BATCH_CAP,
            items: {
              type: "object",
              properties: {
                path: {
                  type: "string",
                  description: "File path ending in .md",
                },
                title: { type: "string", description: "Human-readable title" },
                content: {
                  type: "string",
                  description: "Full Markdown content",
                },
                tags: {
                  type: "array",
                  items: { type: "string" },
                  description: "Tags for categorization and search.",
                },
                qualifier: {
                  type: "string",
                  enum: [
                    "always-read",
                    "conditional",
                    "reference",
                    "workspace",
                    "enforce",
                  ],
                  description:
                    'How this file should be used. Default: reference. "enforce" is silently downgraded to "reference". A value not listed is refused.',
                },
                condition: {
                  type: "string",
                  description:
                    'When qualifier is "conditional": the tool groups this file goes with, named by including crm, google, wordpress, coding, browser, schedule, reporting, research, teaching or social (matched anywhere in the text, in any case). Default: none.',
                },
                priority: {
                  type: "number",
                  description:
                    "Read order priority (0=highest, 100=lowest). Default: 50",
                },
                related_to: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "Paths of related files, stored with the file. Default: none.",
                },
              },
              required: ["path", "title", "content"],
            },
          },
        },
        required: ["files"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const rawFiles = args.files as Array<Record<string, unknown>> | undefined;

    if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
      return JSON.stringify({
        error: "files must be a non-empty array",
      });
    }
    if (rawFiles.length > BATCH_CAP) {
      return JSON.stringify({
        error: `Batch cap exceeded: ${rawFiles.length} > ${BATCH_CAP}. Split into multiple calls.`,
      });
    }

    // Dedupe by path: first occurrence wins. Avoids double-upsert (2×
    // pgvector re-embed + 2× Drive sync per duplicate) and keeps per-item
    // status meaningful. Entries with a missing/invalid path fall through
    // to the per-item validation loop and report as errors.
    const seen = new Set<string>();
    const files: Array<Record<string, unknown>> = [];
    for (const f of rawFiles) {
      const p = typeof f?.path === "string" ? f.path : "";
      if (p && seen.has(p)) continue;
      if (p) seen.add(p);
      files.push(f);
    }

    // Standing orders are never written here — the whole batch is refused
    // before any write so a mixed batch cannot half-apply. See immutable-core.ts.
    const { standingOrdersGuard, projectRecordGuard, northStarRetiredGuard } = await import("./immutable-core.js");
    const nsRefused = northStarRetiredGuard(files.map((f) => f.path), getJarvisKbRoot());
    if (nsRefused) return JSON.stringify(nsRefused);
    const soRefused = standingOrdersGuard(files.map((f) => f.path), getJarvisKbRoot());
    if (soRefused) return JSON.stringify(soRefused);
    const recordRefused = projectRecordGuard(files.map((f) => f.path), getJarvisKbRoot());
    if (recordRefused) return JSON.stringify(recordRefused);
    const skillRefused = skillFileGuard(files.map((f) => f.path), getJarvisKbRoot());
    if (skillRefused) return JSON.stringify(skillRefused);

    const results: Array<{ path: string; status: string; error?: string }> = [];
    let ok = 0;
    let errors = 0;
    // An entry's qualifier must be one this tool's schema offers: not every path
    // to this handler checks an enum inside an item, and the database rule refuses in its own words.
    const qualifiers = (
      jarvisFilesBatchWriteTool.definition.function.parameters as {
        properties: {
          files: { items: { properties: { qualifier: { enum: string[] } } } };
        };
      }
    ).properties.files.items.properties.qualifier.enum;

    for (const f of files) {
      const path = (f.path as string) ?? "";
      try {
        const title = f.title as string;
        const content = f.content as string;
        const tags = (f.tags as string[]) ?? [];
        let qualifier = (f.qualifier as string) ?? "reference";
        const condition = (f.condition as string) ?? null;
        const priority = (f.priority as number) ?? 50;
        const relatedTo = (f.related_to as string[]) ?? [];

        // Mirror jarvis_file_write's guards exactly.
        if (qualifier === "enforce") {
          qualifier = "reference";
        }
        if (!path || typeof path !== "string") {
          results.push({
            path,
            status: "error",
            error: "path is required",
          });
          errors++;
          continue;
        }
        if (!path.endsWith(".md")) {
          results.push({
            path,
            status: "error",
            error: "path must end with .md",
          });
          errors++;
          continue;
        }
        if (path.startsWith("logs/day-logs/")) {
          results.push({
            path,
            status: "error",
            error:
              "logs/day-logs/ is mechanically managed; write to logs/day-narratives/ instead",
          });
          errors++;
          continue;
        }
        if (typeof title !== "string" || typeof content !== "string") {
          results.push({
            path,
            status: "error",
            error: "title and content are required strings",
          });
          errors++;
          continue;
        }
        if (
          f.qualifier != null &&
          !qualifiers.includes(f.qualifier as string)
        ) {
          results.push({
            path,
            status: "error",
            error: `qualifier must be one of: ${qualifiers.join(", ")}`,
          });
          errors++;
          continue;
        }
        const prior = getFile(path);
        const tagRefused = externalTagRefusal(tags, prior?.tags);
        if (tagRefused) {
          results.push({
            path,
            status: "rejected",
            error: (JSON.parse(tagRefused) as { error: string }).error,
          });
          errors++;
          continue;
        }
        const classRefused = autoLoadedRefusal(path, prior?.qualifier, qualifier);
        if (classRefused) {
          results.push({
            path,
            status: "rejected",
            error: (JSON.parse(classRefused) as { error: string }).error,
          });
          errors++;
          continue;
        }
        const provenance = checkArtifactProvenance({
          tool: "jarvis_files_batch_write",
          artifact: `kb:${path}`,
          text: content,
          priorContent: prior?.content ?? null,
        });
        if (!provenance.ok) {
          results.push({
            path,
            status: "rejected",
            error: (JSON.parse(provenance.error!) as { error: string }).error,
          });
          errors++;
          continue;
        }

        upsertFile(
          path,
          title,
          content,
          tags,
          qualifier,
          priority,
          condition,
          relatedTo,
        );
        declareReadbackGate(
          currentRunTaskId(),
          "jarvis_files_batch_write",
          `kb:${path}`,
          `KB ${path} escrito y legible`,
          { path, sha8: sha8(content) },
        );
        results.push({ path, status: "ok" });
        ok++;
      } catch (err) {
        results.push({
          path,
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
        errors++;
      }
    }

    return JSON.stringify({
      success: errors === 0,
      total: files.length,
      ok,
      errors,
      results,
    });
  },
};

export const jarvisFilesBatchDeleteTool: Tool = {
  name: "jarvis_files_batch_delete",
  deferred: true,
  requiresConfirmation: true,
  readOnlyHint: false,
  destructiveHint: true,
  // Deleting an already-deleted file is a no-op at the DB layer (status:
  // "not_found"), so re-issuing the same batch is safe.
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "jarvis_files_batch_delete",
      description: `Delete MULTIPLE files from the Jarvis Knowledge Base in one tool call. Same per-file semantics as jarvis_file_delete — use when you need to delete 3+ files in one task.

USE WHEN:
- Cleaning up workspace files after completing a multi-file task
- Bulk-removing stale entries (e.g., archived project subtree)
- Replaying a deletion snapshot

DO NOT USE FOR:
- Single files (call jarvis_file_delete directly)
- More than ${BATCH_CAP} files (cap enforced; split into multiple calls)

CONFIRMATION FLOW: Files in knowledge/, projects/, logs/day-logs/ are precious and require user confirmation. directives/ (standing orders) are refused outright (STANDING_ORDERS_PROTECTED) — use jarvis_propose_directive. In INTERACTIVE tasks, the runner intercepts the first call and asks the operator regardless of precious-path membership (the standard pendingConfirmation flow); the tool's own CONFIRMATION_REQUIRED response with the precious_paths list only surfaces on retries / non-interactive paths. The router auto-injects confirmed:true on the operator-accepted retry, so the LLM does NOT need to set it manually — only set confirmed:true explicitly when responding to a tool-level CONFIRMATION_REQUIRED message that you've already shown to the user.

ERROR POLICY: partial. One item's failure (not_found, error) does NOT abort the batch. Response includes per-item status. After a partial-failure response, re-issue ONLY the failed items. Duplicate paths within the same call are de-duplicated up front (only the first occurrence is attempted).

RESPONSE SHAPE: {success, total, ok, not_found, errors, results: [{path, status, error?}, ...]} OR {error: "CONFIRMATION_REQUIRED", precious_paths, message}.`,
      parameters: {
        type: "object",
        properties: {
          paths: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: BATCH_CAP,
            description: `Paths to delete. Max ${BATCH_CAP} per call.`,
          },
          confirmed: {
            type: "boolean",
            description:
              "Set to true after user confirms deletion of precious paths surfaced by an earlier CONFIRMATION_REQUIRED response.",
          },
        },
        required: ["paths"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const rawPaths = args.paths as string[] | undefined;
    const confirmed = args.confirmed === true;

    if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
      return JSON.stringify({
        error: "paths must be a non-empty array",
      });
    }
    if (rawPaths.length > BATCH_CAP) {
      return JSON.stringify({
        error: `Batch cap exceeded: ${rawPaths.length} > ${BATCH_CAP}. Split into multiple calls.`,
      });
    }

    // Dedupe paths: first occurrence wins. Avoids the "delete-then-not-
    // found" noise for duplicates within the same batch and bounds the
    // precious-scan + delete work to distinct paths only. Non-string
    // entries fall through to the per-item validation loop where they
    // report as errors.
    const seenPaths = new Set<string>();
    const paths: string[] = [];
    for (const p of rawPaths) {
      if (typeof p === "string") {
        if (seenPaths.has(p)) continue;
        seenPaths.add(p);
      }
      paths.push(p);
    }

    // Standing orders are never deleted here (confirmed:true included) — see immutable-core.ts.
    const { standingOrdersGuard, projectRecordGuard, northStarRetiredGuard } = await import("./immutable-core.js");
    const nsRefused = northStarRetiredGuard(paths, getJarvisKbRoot());
    if (nsRefused) return JSON.stringify(nsRefused);
    const soRefused = standingOrdersGuard(paths, getJarvisKbRoot());
    if (soRefused) return JSON.stringify(soRefused);
    const recordRefused = projectRecordGuard(paths, getJarvisKbRoot());
    if (recordRefused) return JSON.stringify(recordRefused);
    const skillRefused = skillFileGuard(paths, getJarvisKbRoot());
    if (skillRefused) return JSON.stringify(skillRefused);

    // Precious-path pre-scan: if any path is precious and the operator hasn't
    // confirmed, return the full precious list at once so the operator can
    // confirm or trim the batch in one pass instead of N round-trips.
    if (!confirmed) {
      const { isPreciousPath } = await import("./immutable-core.js");
      const precious: Array<{ path: string; reason: string }> = [];
      for (const p of paths) {
        if (typeof p !== "string") continue;
        const r = isPreciousPath(p);
        if (r.precious) {
          precious.push({ path: p, reason: r.reason ?? "protected area" });
        }
      }
      if (precious.length > 0) {
        return JSON.stringify({
          error: "CONFIRMATION_REQUIRED",
          precious_paths: precious,
          message: `${precious.length} of ${paths.length} paths are in protected areas. Present them to the user and ask: '¿Los elimino?' After confirmation, call again with confirmed:true.`,
        });
      }
    }

    const results: Array<{ path: string; status: string; error?: string }> = [];
    let ok = 0;
    let notFound = 0;
    let errors = 0;

    for (const p of paths) {
      if (typeof p !== "string" || p.length === 0) {
        results.push({
          path: String(p ?? ""),
          status: "error",
          error: "path must be a non-empty string",
        });
        errors++;
        continue;
      }
      try {
        const classRefused = autoLoadedRefusal(p, getFile(p)?.qualifier);
        if (classRefused) {
          results.push({
            path: p,
            status: "rejected",
            error: (JSON.parse(classRefused) as { error: string }).error,
          });
          errors++;
          continue;
        }
        const deleted = deleteFile(p);
        if (deleted) {
          results.push({ path: p, status: "ok" });
          ok++;
        } else {
          results.push({ path: p, status: "not_found" });
          notFound++;
        }
      } catch (err) {
        results.push({
          path: p,
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
        errors++;
      }
    }

    return JSON.stringify({
      success: errors === 0,
      total: paths.length,
      ok,
      not_found: notFound,
      errors,
      results,
    });
  },
};
