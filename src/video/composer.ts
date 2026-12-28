/**
 * FFmpeg-based video composer — stitches images + audio + subtitles into MP4.
 */

import { execFile } from "child_process";
import { writeFileSync, mkdirSync, existsSync, rmSync } from "fs";
import { join } from "path";
import { promisify } from "util";
import type { VideoScript } from "./types.js";
import { VIDEO_PROFILES } from "./types.js";
import { formatFrameTime } from "./frame-clock.js";
import { runPool } from "./worker-pool.js";
import { buildChildEnv } from "../mcp/env-deny.js";

/** Frame rate for all S5d compositions. Stays at 24fps per profile lock-in. */
const COMPOSER_FPS = 24;

const FFMPEG_TIMEOUT_MS = 120_000; // 2 min per step

const execFileAsync = promisify(execFile);

/**
 * Compose a video from images, audio, and subtitles.
 * Returns the path to the final MP4 file.
 *
 * v7.4 S1.1: per-scene clip creation runs through `runPool` so independent
 * ffmpeg children execute in parallel. Pool auto-sizes from CPU + free
 * memory, capped at 4 workers.
 */
export async function composeVideo(opts: {
  jobId: string;
  script: VideoScript;
  imageFiles: string[];
  audioFile: string;
  subtitleFile: string;
  template: "landscape" | "portrait" | "square";
}): Promise<string> {
  const { jobId, script, imageFiles, audioFile, subtitleFile, template } = opts;
  const profile = VIDEO_PROFILES[template];
  const workDir = join("/tmp", "video-jobs", jobId);
  mkdirSync(workDir, { recursive: true });

  // Step 1: Create per-scene video clips from images. Independent per scene,
  // so we fan out via `runPool`. Each ffmpeg child runs as a separate OS
  // process; concurrency cap protects against memory pressure on the VPS.
  type ClipTask = {
    sceneDuration: number;
    imageFile: string;
    clipPath: string;
  };

  const clipTasks: ClipTask[] = script.scenes.map((scene, i) => ({
    sceneDuration: scene.duration,
    imageFile: imageFiles[i] ?? imageFiles[imageFiles.length - 1], // reuse last if short
    clipPath: join(workDir, `clip-${String(i).padStart(3, "0")}.mp4`),
  }));

  const poolResult = await runPool(clipTasks, async (task) => {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-loop",
        "1",
        "-i",
        task.imageFile,
        "-c:v",
        "libx264",
        "-t",
        formatFrameTime(task.sceneDuration, COMPOSER_FPS),
        "-pix_fmt",
        "yuv420p",
        "-vf",
        `scale=${profile.width}:${profile.height}:force_original_aspect_ratio=decrease,pad=${profile.width}:${profile.height}:(ow-iw)/2:(oh-ih)/2:color=black`,
        "-r",
        "24",
        task.clipPath,
      ],
      { timeout: FFMPEG_TIMEOUT_MS, env: buildChildEnv() },
    );
    return task.clipPath;
  });

  if (poolResult.cancelled) {
    throw new Error("composeVideo: cancelled by abort signal");
  }

  if (poolResult.errors.length > 0) {
    // Surface every failure — single-error rethrow keeps the call site simple
    // but the additional ones still need triage signal.
    for (const e of poolResult.errors.slice(1)) {
      console.warn(
        `[composer] additional scene ${e.index} ffmpeg failure: ${e.error.message}`,
      );
    }
    const first = poolResult.errors[0];
    throw new Error(
      `composeVideo: scene ${first.index} ffmpeg failed — ${first.error.message}`,
    );
  }

  // input-order preserved by runPool; all entries defined when no errors.
  const clipFiles = poolResult.results as string[];

  // Step 2: Create concat file
  const concatFile = join(workDir, "concat.txt");
  const concatContent = clipFiles.map((f) => `file '${f}'`).join("\n");
  writeFileSync(concatFile, concatContent, "utf-8");

  // Step 3: Concat clips into raw video
  // Async (not execFileSync): each assembly step can run minutes — a sync exec
  // would freeze the whole single-process orchestrator (HTTP, messaging, cron).
  const rawVideo = join(workDir, "raw.mp4");
  await execFileAsync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatFile,
      "-c",
      "copy",
      rawVideo,
    ],
    { timeout: FFMPEG_TIMEOUT_MS, env: buildChildEnv() },
  );

  // Step 4: Mix audio + burn subtitles
  const outputFile = join(workDir, "output.mp4");
  const ffmpegArgs = [
    "-y",
    "-i",
    rawVideo,
    "-i",
    audioFile,
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "23",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-shortest",
  ];

  // Burn subtitles if the file exists and has content
  if (existsSync(subtitleFile)) {
    // Escape path for FFmpeg filter syntax (colons, backslashes, single quotes)
    const escapedPath = subtitleFile
      .replace(/\\/g, "\\\\")
      .replace(/:/g, "\\:")
      .replace(/'/g, "\\'");
    ffmpegArgs.push(
      "-vf",
      `subtitles=${escapedPath}:force_style='FontSize=24,PrimaryColour=&HFFFFFF&,OutlineColour=&H000000&,Outline=2'`,
    );
  }

  ffmpegArgs.push(outputFile);

  await execFileAsync("ffmpeg", ffmpegArgs, {
    timeout: FFMPEG_TIMEOUT_MS * 2, // final encode gets more time
    env: buildChildEnv(),
  });

  return outputFile;
}

/**
 * Clean up a video job's working directory.
 */
export function cleanupJob(jobId: string): void {
  const workDir = join("/tmp", "video-jobs", jobId);
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // non-fatal
  }
}

// ---------------------------------------------------------------------------
// Overlay composition (v6.2 V3)
// ---------------------------------------------------------------------------

/**
 * Compose a video with timed image overlays on a background video.
 * Core mechanic from RedditVideoMakerBot: enable=between(t,start,end)
 * per overlay, synced to per-scene audio durations.
 *
 * Pipeline:
 * 1. Crop background to portrait (9:16)
 * 2. Overlay each image centered with timed enable
 * 3. Concat per-scene audio with silence gaps
 * 4. Mix narration + optional background music
 * 5. Output final MP4
 */
export async function composeOverlayVideo(opts: {
  jobId: string;
  backgroundVideo: string;
  imageFiles: string[];
  audioFiles: string[];
  durations: number[];
  template: "landscape" | "portrait" | "square";
  backgroundMusicPath?: string;
  backgroundMusicVolume?: number;
  opacity?: number;
}): Promise<string> {
  const {
    jobId,
    backgroundVideo,
    imageFiles,
    audioFiles,
    durations,
    template,
    backgroundMusicPath,
    backgroundMusicVolume = 0.15,
    opacity = 0.9,
  } = opts;

  // Validate inputs (C1 + C3 audit fixes)
  if (imageFiles.length === 0) throw new Error("No image files provided");
  if (audioFiles.length === 0) throw new Error("No audio files provided");
  if (durations.length < imageFiles.length) {
    const lastDur = durations[durations.length - 1] ?? 5;
    while (durations.length < imageFiles.length) durations.push(lastDur);
  }

  const profile = VIDEO_PROFILES[template];
  const workDir = join("/tmp", "video-jobs", jobId);
  mkdirSync(workDir, { recursive: true });

  // Step 1: Crop background to target aspect ratio
  // Async throughout (see composeVideo): sync execs here froze the event loop.
  const croppedBg = join(workDir, "bg-cropped.mp4");
  await execFileAsync(
    "ffmpeg",
    [
      "-y",
      "-i",
      backgroundVideo,
      "-vf",
      `crop=ih*(${profile.width}/${profile.height}):ih`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-an",
      croppedBg,
    ],
    { timeout: FFMPEG_TIMEOUT_MS, env: buildChildEnv() },
  );

  // Step 2: Concat per-scene audio into single narration track
  const concatFile = join(workDir, "audio-concat.txt");
  const concatLines = audioFiles.map((f) => `file '${f}'`).join("\n");
  writeFileSync(concatFile, concatLines, "utf-8");

  const narrationFile = join(workDir, "narration.mp3");
  await execFileAsync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatFile,
      "-c",
      "copy",
      narrationFile,
    ],
    { timeout: FFMPEG_TIMEOUT_MS, env: buildChildEnv() },
  );

  // Step 3: Build overlay filter graph with timed enable
  // C2 audit fix: delegate to buildOverlayFilterGraph (single source of truth)
  const overlayWidth = Math.round(profile.width * 0.45);
  const filterInputs: string[] = ["-i", croppedBg];
  for (const img of imageFiles) {
    filterInputs.push("-i", img);
  }

  const filterGraph = buildOverlayFilterGraph(
    imageFiles.length,
    durations,
    overlayWidth,
    opacity,
  );
  const currentLabel = `v${imageFiles.length - 1}`;

  // Step 4: Mix audio (narration + optional background music)
  let audioInput: string;
  if (backgroundMusicPath && existsSync(backgroundMusicPath)) {
    const mixedAudio = join(workDir, "mixed-audio.mp3");
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-i",
        narrationFile,
        "-i",
        backgroundMusicPath,
        "-filter_complex",
        `[0:a]volume=1.0[narr];[1:a]volume=${backgroundMusicVolume}[music];[narr][music]amix=inputs=2:duration=first[out]`,
        "-map",
        "[out]",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        mixedAudio,
      ],
      { timeout: FFMPEG_TIMEOUT_MS, env: buildChildEnv() },
    );
    audioInput = mixedAudio;
  } else {
    audioInput = narrationFile;
  }

  // Step 5: Final output — overlaid video + audio
  const outputFile = join(workDir, "output.mp4");
  await execFileAsync(
    "ffmpeg",
    [
      "-y",
      ...filterInputs,
      "-i",
      audioInput,
      "-filter_complex",
      filterGraph,
      "-map",
      `[${currentLabel}]`,
      "-map",
      `${imageFiles.length + 1}:a`,
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "23",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-shortest",
      outputFile,
    ],
    { timeout: FFMPEG_TIMEOUT_MS * 3, env: buildChildEnv() }, // 6 min for complex filter
  );

  return outputFile;
}

/**
 * Build the FFmpeg filter graph string for overlay composition.
 * Exported for testing — the composeOverlayVideo function uses this internally.
 */
export function buildOverlayFilterGraph(
  imageCount: number,
  durations: number[],
  overlayWidth: number,
  opacity: number,
): string {
  const filterParts: string[] = [];
  let currentLabel = "0:v";
  let timeOffset = 0;

  for (let i = 0; i < imageCount; i++) {
    const inputIdx = i + 1;
    const start = timeOffset;
    const end = timeOffset + durations[i];
    const outLabel = `v${i}`;

    filterParts.push(
      `[${inputIdx}:v]scale=${overlayWidth}:-1,format=rgba,colorchannelmixer=aa=${opacity}[img${i}]`,
    );
    filterParts.push(
      `[${currentLabel}][img${i}]overlay=(main_w-overlay_w)/2:(main_h-overlay_h)/2:enable='between(t,${formatFrameTime(start, COMPOSER_FPS)},${formatFrameTime(end, COMPOSER_FPS)})'[${outLabel}]`,
    );
    currentLabel = outLabel;
    timeOffset = end;
  }

  return filterParts.join(";");
}
