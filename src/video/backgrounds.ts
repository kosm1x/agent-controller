/**
 * Background Media Library (v6.2 V2)
 *
 * Downloads, caches, and extracts subclips from background videos
 * for overlay composition (V3). Uses yt-dlp for downloading and
 * FFmpeg for subclip extraction.
 *
 * Cache: /tmp/video-backgrounds/{name}/ with metadata.json
 * Subclips: random start offset, skip first 180s, match target duration.
 */

import { execFile } from "child_process";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "fs";
import { join } from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import type { ReadableStream as WebReadableStream } from "stream/web";
import { promisify } from "util";
import { errMsg } from "../lib/err-msg.js";
import { safeFetch } from "../lib/url-safety.js";
import { createLogger } from "../lib/logger.js";
import { buildChildEnv } from "../mcp/env-deny.js";

const log = createLogger("backgrounds");

/** Model-supplied direct URLs stream to /tmp; bound the disk they can fill. */
export const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;

/** Hosts yt-dlp may fetch. Its generic extractor follows any URL and any
 *  redirect, so everything else is refused (audit 2026-09-22). */
const YTDLP_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
  "vimeo.com",
  "player.vimeo.com",
]);

// Async children (MCEventLoopBlock): a sync ffprobe/yt-dlp/ffmpeg held the
// service's event loop for the child's whole run (yt-dlp: up to 120 s). stdin
// is closed right after spawn, as execFileSync's was.
const execFileAsync = promisify(execFile);

const CACHE_DIR = "/tmp/video-backgrounds";
const SKIP_SECONDS = 180; // skip first 3 minutes (intros, title cards)

// ---------------------------------------------------------------------------
// Background catalog — royalty-free Pexels videos
// ---------------------------------------------------------------------------

export interface BackgroundEntry {
  name: string;
  url: string;
  credit: string;
  description: string;
}

/**
 * Pre-seeded catalog of royalty-free background videos.
 * All from Pexels (free, no attribution required but credited).
 */
export const BACKGROUND_CATALOG: BackgroundEntry[] = [
  {
    name: "ocean-waves",
    url: "https://www.pexels.com/download/video/1093662/",
    credit: "Pexels / Zlatin Georgiev",
    description: "Calm ocean waves on a beach, aerial view",
  },
  {
    name: "city-timelapse",
    url: "https://www.pexels.com/download/video/3129671/",
    credit: "Pexels / Taryn Elliott",
    description: "City skyline timelapse at night with lights",
  },
  {
    name: "abstract-particles",
    url: "https://www.pexels.com/download/video/3163534/",
    credit: "Pexels / Rostislav Uzunov",
    description: "Abstract floating particles on dark background",
  },
  {
    name: "nature-forest",
    url: "https://www.pexels.com/download/video/3571264/",
    credit: "Pexels / Ian Beckley",
    description: "Sunlight through forest trees, slow pan",
  },
  {
    name: "clouds-sky",
    url: "https://www.pexels.com/download/video/1851190/",
    credit: "Pexels / Engin Akyurt",
    description: "Clouds moving across blue sky, timelapse",
  },
];

// ---------------------------------------------------------------------------
// Cache management
// ---------------------------------------------------------------------------

interface CachedBackground {
  name: string;
  filePath: string;
  durationSeconds: number;
  credit: string;
  downloadedAt: string;
}

/**
 * A background name becomes a directory and a file name under CACHE_DIR, so it
 * must be a plain slug: `../../etc/x` joined straight through and wrote as root
 * outside every write-guard (audit 2026-09-22).
 */
export const BACKGROUND_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function getCacheDir(name: string): string {
  if (!BACKGROUND_NAME_RE.test(name)) {
    throw new Error(`Invalid background name: ${JSON.stringify(name)}`);
  }
  return join(CACHE_DIR, name);
}

function getMetadataPath(name: string): string {
  return join(getCacheDir(name), "metadata.json");
}

/**
 * Check if a background video is already cached.
 */
export function isCached(name: string): boolean {
  if (!BACKGROUND_NAME_RE.test(name)) return false;
  const metaPath = getMetadataPath(name);
  if (!existsSync(metaPath)) return false;
  try {
    const meta = JSON.parse(
      readFileSync(metaPath, "utf-8"),
    ) as CachedBackground;
    return existsSync(meta.filePath);
  } catch {
    return false;
  }
}

/**
 * Get cached background metadata.
 */
export function getCachedMeta(name: string): CachedBackground | null {
  try {
    const metaPath = getMetadataPath(name);
    if (!existsSync(metaPath)) return null;
    return JSON.parse(readFileSync(metaPath, "utf-8")) as CachedBackground;
  } catch {
    return null;
  }
}

/**
 * List all cached backgrounds.
 */
export function listCachedBackgrounds(): CachedBackground[] {
  if (!existsSync(CACHE_DIR)) return [];
  const entries: CachedBackground[] = [];
  for (const dir of readdirSync(CACHE_DIR, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const meta = getCachedMeta(dir.name);
    if (meta) entries.push(meta);
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Download + probe
// ---------------------------------------------------------------------------

/**
 * Get video duration in seconds via ffprobe.
 */
async function probeDuration(filePath: string): Promise<number> {
  try {
    const p = execFileAsync(
      "ffprobe",
      ["-v", "quiet", "-print_format", "json", "-show_format", filePath],
      { timeout: 15_000, encoding: "utf-8", env: buildChildEnv() },
    );
    p.child.stdin?.end();
    const { stdout: output } = await p;
    return parseFloat(JSON.parse(output).format?.duration ?? "0");
  } catch {
    return 0;
  }
}

// One download per name at a time: both branches write the same cache path,
// so a second call would race the first's file (and its failure cleanup).
// The entry is dropped when the run settles, whatever the outcome.
const inFlight = new Map<string, Promise<CachedBackground | null>>();

/**
 * Download a background video using yt-dlp.
 * Caches the file in /tmp/video-backgrounds/{name}/.
 * Returns the cached metadata on success, null on failure.
 * A call for a name already downloading gets that download's result.
 */
export function downloadBackground(
  name: string,
  url: string,
  credit: string,
  maxBytes = MAX_DOWNLOAD_BYTES,
): Promise<CachedBackground | null> {
  const running = inFlight.get(name);
  if (running) return running;
  const run = runDownload(name, url, credit, maxBytes).finally(() =>
    inFlight.delete(name),
  );
  inFlight.set(name, run);
  return run;
}

async function runDownload(
  name: string,
  url: string,
  credit: string,
  maxBytes: number,
): Promise<CachedBackground | null> {
  // Return cached version if available
  const existing = getCachedMeta(name);
  if (existing && existsSync(existing.filePath)) return existing;

  const cacheDir = getCacheDir(name);
  mkdirSync(cacheDir, { recursive: true });
  const outputPath = join(cacheDir, `${name}.mp4`);

  try {
    log.info(`[backgrounds] Downloading ${name} from ${url}...`);

    // Pexels direct download URLs use curl (yt-dlp has no Pexels extractor).
    // YouTube/other URLs fall back to yt-dlp.
    const isPexelsOrDirect =
      url.includes("pexels.com") || url.match(/\.(mp4|webm|mov)(\?|$)/i);

    if (isPexelsOrDirect) {
      // safeFetch re-validates every redirect hop and pins DNS to the checked
      // address; curl -L followed a public URL's 302 to loopback/private
      // hosts (audit 2026-09-22).
      const res = await safeFetch(url, {
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        console.warn(`[backgrounds] Download HTTP ${res.status}: ${name}`);
        return null;
      }
      const declared = Number(res.headers.get("content-length") ?? 0);
      if (declared > maxBytes) {
        await res.body.cancel();
        console.warn(`[backgrounds] Refused ${declared} B (cap): ${name}`);
        return null;
      }
      let received = 0;
      try {
        await pipeline(
          Readable.fromWeb(res.body as unknown as WebReadableStream),
          async function* (chunks: AsyncIterable<Buffer>) {
            for await (const chunk of chunks) {
              received += chunk.length;
              if (received > maxBytes) {
                throw new Error(`download exceeds ${maxBytes} B`);
              }
              yield chunk;
            }
          },
          createWriteStream(outputPath),
        );
      } catch (err) {
        rmSync(outputPath, { force: true });
        throw err;
      }
    } else {
      const host = new URL(url).hostname.toLowerCase();
      if (!YTDLP_HOSTS.has(host)) {
        console.warn(`[backgrounds] Refused yt-dlp host ${host}: ${name}`);
        return null;
      }
      try {
        const p = execFileAsync(
          "yt-dlp",
          [
            "-f",
            "bestvideo[height<=1080][ext=mp4]/best[height<=1080]",
            "-o",
            outputPath,
            "--no-playlist",
            // Generic follows any embedded URL/redirect; allow-listed hosts
            // still route odd paths to it (R2).
            "--use-extractors",
            "default,-generic",
            // Same cap as the direct branch; yt-dlp enforces it only when
            // the size is known up front, so the file is checked below too.
            "--max-filesize",
            String(maxBytes),
            "--quiet",
            "--",
            url,
          ],
          { timeout: 120_000, env: buildChildEnv() },
        );
        p.child.stdin?.end();
        await p;
      } catch (err) {
        // A timeout or failed run leaves the partial download behind.
        for (const f of [outputPath, `${outputPath}.part`, `${outputPath}.ytdl`])
          rmSync(f, { force: true });
        throw err;
      }
      if (existsSync(outputPath)) {
        const size = statSync(outputPath).size;
        if (size > maxBytes) {
          rmSync(outputPath, { force: true });
          console.warn(`[backgrounds] Refused ${size} B (cap): ${name}`);
          return null;
        }
      } else {
        // Exit 0 without the file (e.g. --max-filesize skipped it): drop any
        // leftover partial; "produced no file" below returns null.
        for (const f of [`${outputPath}.part`, `${outputPath}.ytdl`])
          rmSync(f, { force: true });
      }
    }

    if (!existsSync(outputPath)) {
      console.warn(`[backgrounds] Download produced no file: ${name}`);
      return null;
    }

    const duration = await probeDuration(outputPath);
    const meta: CachedBackground = {
      name,
      filePath: outputPath,
      durationSeconds: duration,
      credit,
      downloadedAt: new Date().toISOString(),
    };

    writeFileSync(getMetadataPath(name), JSON.stringify(meta, null, 2));
    log.info(
      `[backgrounds] Cached ${name}: ${duration.toFixed(0)}s, ${outputPath}`,
    );
    return meta;
  } catch (err) {
    console.warn(
      `[backgrounds] Download failed for ${name}:`,
      errMsg(err),
    );
    return null;
  }
}

// ---------------------------------------------------------------------------
// Subclip extraction
// ---------------------------------------------------------------------------

/**
 * Extract a random subclip from a cached background video.
 * Skips first SKIP_SECONDS (180s) to avoid intros.
 * Returns path to the extracted subclip.
 */
export async function extractSubclip(
  name: string,
  targetDurationSec: number,
  outputPath: string,
): Promise<string | null> {
  const meta = getCachedMeta(name);
  if (!meta || !existsSync(meta.filePath)) {
    console.warn(`[backgrounds] ${name} not cached`);
    return null;
  }

  // Dynamic skip: use full SKIP_SECONDS for long videos, 10% for short ones
  // (C2 audit fix: stock clips are often 15-60s, 180s skip makes them unusable)
  const skipActual = Math.min(SKIP_SECONDS, meta.durationSeconds * 0.1);
  const available = meta.durationSeconds - skipActual;
  if (available <= 0) {
    console.warn(`[backgrounds] ${name} too short for subclip`);
    return null;
  }

  // Random start within available range
  const maxStart = Math.max(0, available - targetDurationSec);
  const startOffset = skipActual + Math.random() * maxStart;
  const duration = Math.min(targetDurationSec, available);

  try {
    const p = execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-ss",
        String(Math.floor(startOffset)),
        "-i",
        meta.filePath,
        "-t",
        String(Math.ceil(duration)),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-an", // no audio from background video
        outputPath,
      ],
      { timeout: 60_000, env: buildChildEnv() },
    );
    p.child.stdin?.end();
    await p;

    if (!existsSync(outputPath)) return null;
    return outputPath;
  } catch (err) {
    console.warn(
      `[backgrounds] Subclip extraction failed:`,
      errMsg(err),
    );
    return null;
  }
}
