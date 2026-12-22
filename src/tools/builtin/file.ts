/**
 * File read/write tools.
 */

import { readFileSync, writeFileSync, mkdirSync, rmSync, statSync } from "fs";
import { dirname, extname, resolve } from "path";
import type { Tool } from "../types.js";
import {
  isNorthStarDiskPath,
  NORTHSTAR_DISK_REASON,
  isProjectRecordDiskPath,
  isStandingOrdersDiskPath,
  validatePathSafety,
  isDangerousRemovalPath,
} from "./immutable-core.js";
import { checkWriteBoundary } from "./write-boundary.js";
import { LARGE_FILE_THRESHOLD } from "../../config/constants.js";
import {
  parseLineRanges,
  extractLineRanges,
  buildOutline,
  countLines,
  PREVIEW_CHARS,
} from "../../lib/file-slicing.js";
import { getJarvisKbRoot } from "../../db/jarvis-fs.js";
import { scrubSecrets } from "../../lib/secret-refs.js";
import { kbRegistryPath, upsertFromDiskWrite } from "../../db/jarvis-reindex.js";
import { errMsg } from "../../lib/err-msg.js";
import { isEvictedPath } from "../../lib/eviction.js";
import { currentRunTaskId } from "../rule-of-two.js";
import { declareReadbackGate, sha8 } from "../../lib/v8-4/readback.js";
import { realResolve, realResolveParent } from "./write-guard.js";
import { recordProjectWrite } from "./project-write-count.js";
import { diskCopyRefusal, otherProjectRefusal } from "./unattended-writes.js";

/** Hard cap on a single `file_read` payload — protects against pathological
 *  slice requests (e.g. lines='1-100000' on a giant log). */
const MAX_READ = 50_000; // chars

// Jarvis can read anything; where it may write is the shared boundary in
// write-boundary.ts (same decision as file_edit, file_delete and shell_exec).
function isWriteAllowed(path: string): { allowed: boolean; reason?: string } {
  // Path safety pipeline (Claude Code pattern): TOCTOU, shell expansion, dangerous files
  const safety = validatePathSafety(path, "write");
  if (!safety.safe) {
    return { allowed: false, reason: `Write blocked: ${safety.reason}` };
  }
  // realpath first so a symlink inside an allowed dir can't smuggle the write
  // outside the boundary.
  const verdict = checkWriteBoundary(realResolve(path), "write", getJarvisKbRoot());
  return verdict.allowed
    ? { allowed: true }
    : { allowed: false, reason: `Write blocked: ${verdict.reason}` };
}

/** Convert .docx to plain text using mammoth (lazy-loaded). */
async function readDocx(filePath: string): Promise<string> {
  const mammoth = await import("mammoth");
  const result = await mammoth.default.extractRawText({ path: filePath });
  return result.value;
}

const EVICTED_EXPIRED_NOTICE =
  "This saved tool result was pruned after its one-hour retention window and is no longer available.";

export const fileReadTool: Tool = {
  name: "file_read",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "file_read",
      description: `Read the contents of a file. Supports plain text files and .docx (Word documents).

LARGE FILE BEHAVIOR (>${LARGE_FILE_THRESHOLD} chars):
When the file is large AND you don't pass \`lines\`, this tool returns a structured envelope
INSTEAD of the full content:
  { truncated: true, total_chars, total_lines, outline: [...headings AND timestamped log entries ("- [HH:MM:SS] **WHO**: …", e.g. day-logs) with line numbers...],
    preview: <first ~${PREVIEW_CHARS} chars>, next_steps: [...] }
The preview is the first ~${PREVIEW_CHARS} chars only — DO NOT infer the file's content from it.
Read the outline (each entry is prefixed with its line number, e.g. "L42: # Section" or "L31: [11:45:00] USER: …"),
decide which sections matter, then call again with \`lines='42-90'\` for each one.

WORKFLOW for large files:
  1. file_read(path="/path/to/file.md")  → {truncated, outline, preview}
  2. From the outline, pick sections of interest (line ranges)
  3. file_read(path="...", lines="200-350")  → exact slice you need

For small files (≤${LARGE_FILE_THRESHOLD} chars), the full content is returned as before;
\`total_chars\` is included so you always know the file size.

DO NOT USE WHEN:
- The path is a knowledge-base path: this tool looks the path up on disk, not in the knowledge base — use jarvis_file_read when it is among your tools.
- The file is a PDF: this tool reads a .docx as text and any other file as UTF-8 text — use pdf_read when it is among your tools.
- You want a folder's contents: this tool reads one file and returns an error for a folder.`,
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Absolute or relative file path to read",
          },
          lines: {
            type: "string",
            description:
              "Read only specific line ranges. Format: 'N-M' (single range, e.g. '1-200'), 'N' (single line, e.g. '42'), or comma-separated multiple ranges (e.g. '1-50,200-250'). Lines are 1-indexed and inclusive. Out-of-range ends are clamped to the file size. Maximum 2000 lines per call (response sets `line_capped: true` if hit — paginate by issuing follow-up calls with non-overlapping ranges). Use this on large files after reading the outline returned by an unscoped call.",
          },
        },
        required: ["path"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const path = (args.path ?? args.file_path ?? args.filepath) as string;
    if (!path) {
      return JSON.stringify({ error: "path is required" });
    }
    // Coerce — LLM occasionally passes lines as a number; raw cast would mask
    // that as a runtime TypeError on .trim() (qa W3).
    const linesSpec = args.lines == null ? undefined : String(args.lines);

    // Sec2 round-1 fix: file_read had zero path validation. LLM could read
    // /root/.claude/.credentials.json, /etc/shadow, Supabase .env, etc.
    // validatePathSafety now applies a read-path denylist; see immutable-core.
    const safety = validatePathSafety(path, "read");
    if (!safety.safe) {
      return JSON.stringify({ error: `Read blocked: ${safety.reason}` });
    }

    try {
      let content: string;
      if (extname(path).toLowerCase() === ".docx") {
        content = await readDocx(path);
      } else {
        content = readFileSync(path, "utf-8");
      }
      // Ruling 3c, audit R7 B-1: scrub stored credential values from the
      // WHOLE content before any slice / preview / outline / cap below — a
      // cut through a value would put its prefix past the registry's
      // whole-value scrub. Line numbers and sizes refer to this view.
      // Fails closed: a scrub error lands in the catch → {error}.
      content = scrubSecrets(content);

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
        // Hard cap on slice payload — protects against lines='1-1000000' DoS
        const cappedSlice =
          slice.length > MAX_READ ? slice.slice(0, MAX_READ) : slice;
        return JSON.stringify({
          path,
          content: cappedSlice,
          lines: linesSpec,
          slice_lines: sliceLines,
          total_chars: totalChars,
          total_lines: totalLines,
          ...(clamped && { clamped: true }),
          ...(lineCapped && { line_capped: true }),
          ...(slice.length > MAX_READ && { slice_capped: true }),
        });
      }

      // Branch B: large file with no slice → structured envelope (top-level signal)
      if (totalChars > LARGE_FILE_THRESHOLD) {
        const outline = buildOutline(content);
        return JSON.stringify({
          path,
          truncated: true,
          total_chars: totalChars,
          total_lines: totalLines,
          outline,
          preview: content.slice(0, PREVIEW_CHARS),
          next_steps: [
            `File is ${totalChars} chars / ${totalLines} lines — full content NOT returned.`,
            `Pick a section from \`outline\` (each entry has its line number) and call again with lines='START-END' to read the slice.`,
            `Example: file_read(path="${path}", lines="1-200")`,
          ],
        });
      }

      // Branch C: small file → full content + total_chars (existing shape + meta)
      return JSON.stringify({
        path,
        content,
        total_chars: totalChars,
        total_lines: totalLines,
        size: totalChars, // legacy field name kept for compatibility
      });
    } catch (err) {
      // An evicted tool result swept after its retention window: say so,
      // and leave whether the content is still needed to the model.
      if (
        (err as NodeJS.ErrnoException)?.code === "ENOENT" &&
        isEvictedPath(path)
      ) {
        return JSON.stringify({
          error: EVICTED_EXPIRED_NOTICE,
          expired: true,
        });
      }
      const message = err instanceof Error ? err.message : String(err);
      return JSON.stringify({ error: message });
    }
  },
};

export const fileWriteTool: Tool = {
  name: "file_write",
  readOnlyHint: false,
  // Silent overwrite of an existing file destroys the prior content; many
  // write paths land outside version control (/tmp/, ad-hoc dirs).
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "file_write",
      description: `Write content to a VPS file. Creates parent directories if needed. Overwrites existing files.

USE WHEN:
- Writing source code to project directories (under /root/claude/, etc.)
- Creating temp files for tool pipelines (/tmp/wp_content/, etc.)

DO NOT USE for your Knowledge Base — use jarvis_file_write when it is among your tools.
DO NOT USE for /root/claude/mission-control/ — that is your own source code and is blocked.

For large content salvaged from a truncated tool call, pass content_file=<salvage path>.

AFTER WRITING: Report the file path written.`,
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Absolute or relative file path to write",
          },
          content: {
            type: "string",
            description:
              "Content to write. For large documents, use content_file instead.",
          },
          content_file: {
            type: "string",
            description:
              "Path to a file whose contents will be written to path. Use instead of content for large documents.",
          },
        },
        required: ["path"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const path = (args.path ?? args.file_path ?? args.filepath) as string;
    const contentFile = args.content_file as string | undefined;
    let content: string;

    if (contentFile) {
      // Same read denylist as file_read: content_file copied /proc/self/environ
      // or .env into a readable file (audit 2026-09-22).
      const readSafety = validatePathSafety(contentFile, "read");
      if (!readSafety.safe) {
        return JSON.stringify({
          error: `content_file blocked: ${readSafety.reason}`,
        });
      }
      try {
        content = readFileSync(contentFile, "utf-8");
      } catch {
        return JSON.stringify({
          error: `content_file not found: ${contentFile}`,
        });
      }
    } else {
      content = args.content as string;
    }

    if (!path) {
      return JSON.stringify({ error: "path is required" });
    }
    if (content === undefined || content === null) {
      return JSON.stringify({
        error: "Either content or content_file is required.",
      });
    }

    // Enforce write boundaries
    const writeCheck = isWriteAllowed(path);
    if (!writeCheck.allowed) {
      return JSON.stringify({ error: writeCheck.reason });
    }
    const real = realResolve(path);
    const kbRel = kbRegistryPath(real);
    const noteRefused = diskCopyRefusal(kbRel);
    if (noteRefused) return noteRefused;
    const projectRefused = otherProjectRefusal([real]);
    if (projectRefused) return projectRefused;

    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, "utf-8");
      recordProjectWrite("file_write", "write", real);
      // The disk write already happened: a registry failure rides on the
      // success JSON rather than an {error} that invites a blind retry.
      let registryError: string | undefined;
      if (kbRel) {
        try {
          upsertFromDiskWrite(kbRel, content);
        } catch (err) {
          registryError = errMsg(err);
          console.warn(
            `[file_write] KB registry upsert failed for ${kbRel}: ${registryError}`,
          );
        }
        // Declared even when the upsert threw: the stale row then FAILS the
        // read-back, so the completion ledger sees a registry_error.
        declareReadbackGate(
          currentRunTaskId(),
          "file_write",
          `kb:${kbRel}`,
          `KB ${kbRel} escrito y legible`,
          { path: kbRel, sha8: sha8(content) },
        );
      }
      return JSON.stringify({
        path,
        bytes_written: Buffer.byteLength(content, "utf-8"),
        ...(registryError ? { registry_error: registryError } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return JSON.stringify({ error: message });
    }
  },
};

export const fileDeleteTool: Tool = {
  name: "file_delete",
  requiresConfirmation: true,
  deferred: true,
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "file_delete",
      description: `Delete a file or directory.

USE WHEN:
- You need to remove a file or folder that is no longer needed
- Cleaning up temporary files or outdated outputs

RESTRICTIONS:
- Only paths under /root/claude/, /tmp/, /workspace/ or the knowledge-base folder can be deleted
- System paths are blocked for safety
- Directories are removed recursively (like rm -rf)

DO NOT USE WHEN:
- The file belongs to your knowledge base: this tool removes only the copy on disk and leaves the knowledge-base entry in place — use jarvis_file_delete when it is among your tools.
- You want to delete several files by a pattern: this tool takes one exact path and refuses wildcards and glob characters.
- The target is /root/claude/, /tmp/ or /workspace/ itself, or a project folder directly under /root/claude/: this tool refuses it and deletes nothing.
- You expect the operator to be asked before the deletion: in a run marked non-interactive, such as a scheduled task or a ritual, this tool does not ask.

CAUTION: This is irreversible. Verify the path is correct before calling.`,
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Absolute path to the file or directory to delete",
          },
        },
        required: ["path"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const rawPath = (args.path ?? args.file_path) as string;
    if (!rawPath) return JSON.stringify({ error: "path is required" });

    // Standing orders on disk (audit R2-C2): file_delete runs its own gate
    // chain and never reaches isWriteAllowed, and the KB root is on its
    // allow-list — so the directives tree (or the directory itself, which
    // rmSync would take recursively) is refused FIRST, symlink-resolved,
    // before any check that depends on filesystem state.
    if (isStandingOrdersDiskPath(realResolve(rawPath), getJarvisKbRoot())) {
      return JSON.stringify({
        error: `Deletion blocked: ${resolve(rawPath)} is a standing order (jarvis-kb/directives/) — changes go through jarvis_propose_directive`,
      });
    }
    // NorthStar retired (2026-11-03): the tree or the directory itself.
    if (isNorthStarDiskPath(realResolve(rawPath), getJarvisKbRoot())) {
      return JSON.stringify({ error: `Deletion blocked: ${NORTHSTAR_DISK_REASON}` });
    }
    // S6 WS1: the record, its folder or projects/ itself (rmSync is recursive).
    if (isProjectRecordDiskPath(realResolve(rawPath), getJarvisKbRoot())) {
      return JSON.stringify({
        error: `Deletion blocked: ${resolve(rawPath)} is a project record or its folder (jarvis-kb/projects/) — PROJECT_RECORD_PROTECTED: change the project with project_update`,
      });
    }

    // Path safety pipeline + dangerous removal check (Claude Code pattern)
    const safety = validatePathSafety(rawPath, "delete");
    if (!safety.safe) {
      return JSON.stringify({ error: `Deletion blocked: ${safety.reason}` });
    }
    const dangerCheck = isDangerousRemovalPath(rawPath);
    if (dangerCheck.dangerous) {
      return JSON.stringify({
        error: `Deletion blocked: ${dangerCheck.reason}`,
      });
    }

    // The parent is symlink-resolved: rmSync removes a final symlink itself,
    // but a symlinked parent directory (or `dir-symlink/..`) would land the
    // delete somewhere the immutable and allow-prefix checks never saw
    // (audit 2026-09-22 R1, R2 C2).
    const absPath = realResolveParent(rawPath);

    // The shared write boundary, delete semantics (a directory that holds a
    // protected path is protected too).
    const kbRoot = getJarvisKbRoot();
    const verdict = checkWriteBoundary(absPath, "delete", kbRoot);
    if (!verdict.allowed) {
      return JSON.stringify({ error: `Deletion blocked: ${verdict.reason}` });
    }
    const projectRefused = otherProjectRefusal([absPath], kbRoot);
    if (projectRefused) return projectRefused;

    // Delete-specific: at least 1 level below the allow-list entry that
    // admitted the path.
    const matchedPrefix = verdict.prefix;
    // Prevent deleting the prefix root or top-level project directories
    const relative = absPath.slice(matchedPrefix.length);
    if (!relative || relative === "/") {
      return JSON.stringify({
        error: `Deletion blocked: cannot delete root prefix '${matchedPrefix}'`,
      });
    }
    // For /root/claude/, require depth >= 2 (prevent deleting project roots like /root/claude/mission-control)
    if (
      matchedPrefix === "/root/claude/" &&
      relative.split("/").filter(Boolean).length < 2
    ) {
      return JSON.stringify({
        error: `Deletion blocked: cannot delete top-level project directory '${absPath}'. Target a subdirectory or file instead.`,
      });
    }

    try {
      const stats = statSync(absPath);
      const type = stats.isDirectory() ? "directory" : "file";

      rmSync(absPath, { recursive: true, force: true });
      recordProjectWrite("file_delete", "delete", absPath, kbRoot);

      return JSON.stringify({
        deleted: absPath,
        type,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return JSON.stringify({ error: message });
    }
  },
};
