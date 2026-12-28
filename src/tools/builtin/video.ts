/**
 * Video production tools — S5d + v7.4 S1 + v7.4 S2a + v7.4.3.
 * Core: video_create, video_status, video_script, video_tts, video_image, video_list_profiles, video_list_voices, video_background_download.
 * v7.4 S1: video_transition_preview, video_compose_manifest, video_job_cancel, video_job_cleanup.
 * v7.4 S2a: video_storyboard, video_brand_apply.
 * v7.4.3: video_html_compose.
 */

import { randomUUID } from "crypto";
import { execFile } from "child_process";
import { mkdirSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { promisify } from "util";
import type { Tool } from "../types.js";
import { getDatabase, writeWithRetry } from "../../db/index.js";
import { toMexTime } from "../../lib/timezone.js";
import { buildChildEnv } from "../../mcp/env-deny.js";
import type { VideoJobRow } from "../../video/types.js";
import { VIDEO_PROFILES } from "../../video/types.js";
import {
  resolveTransition,
  TRANSITION_NAMES,
  type TransitionName,
} from "../../video/transitions.js";
import {
  validateManifest,
  type VideoCompositionManifest,
} from "../../video/composition-protocol.js";

const MAX_CONCURRENT_JOBS = 2;

// Async children (MCEventLoopBlock): the sync ffmpeg preview and `du` held the
// service's event loop for their whole run. stdin is closed right after
// spawn, as execFileSync's was.
const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

function createJob(
  jobId: string,
  topic: string,
  duration: number,
  template: string,
): void {
  const db = getDatabase();
  const expiresAt = new Date(Date.now() + 24 * 3600_000).toISOString();
  writeWithRetry(() =>
    db
      .prepare(
        `INSERT INTO video_jobs (job_id, topic, duration_seconds, template, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(jobId, topic, duration, template, expiresAt),
  );
}

function updateJob(
  jobId: string,
  updates: Partial<{
    status: string;
    script_json: string;
    assets_json: string;
    output_file: string;
    error_message: string;
    completed_at: string;
  }>,
): void {
  const db = getDatabase();
  const ALLOWED_COLUMNS = new Set([
    "status",
    "script_json",
    "assets_json",
    "output_file",
    "error_message",
    "completed_at",
  ]);
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, val] of Object.entries(updates)) {
    if (!ALLOWED_COLUMNS.has(key)) continue; // skip unknown columns
    sets.push(`${key} = ?`);
    values.push(val);
  }
  if (sets.length === 0) return;
  values.push(jobId);
  writeWithRetry(() =>
    db
      .prepare(`UPDATE video_jobs SET ${sets.join(", ")} WHERE job_id = ?`)
      .run(...values),
  );
}

function getJob(jobId: string): VideoJobRow | undefined {
  const db = getDatabase();
  return db.prepare("SELECT * FROM video_jobs WHERE job_id = ?").get(jobId) as
    VideoJobRow | undefined;
}

// ---------------------------------------------------------------------------
// video_create — main orchestrator
// ---------------------------------------------------------------------------

export const videoCreateTool: Tool = {
  name: "video_create",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  requiresConfirmation: true,
  riskTier: "medium",
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_create",
      description: `Create a video from a topic description. Full pipeline: script → images → TTS → compose → MP4.

USE WHEN:
- User asks "hazme un video sobre..."
- User wants a video explainer, presentation, or content piece

Returns a job ID to check progress with video_status.
Duration: 15-120 seconds. Template: landscape (YouTube), portrait (TikTok/Reels), square (Instagram).

Modes:
- slideshow (default): static image per scene, concatenated.
- overlay: images overlaid on background video with timed visibility.

OVERLAY MODE WORKFLOW:
1. First: video_background_download name:"ocean-waves" (or any catalog name)
2. Then: video_create topic:"..." mode:"overlay" background:"ocean-waves" template:"portrait"
3. Optional: voice:"es-MX-JorgeNeural" for male voice (use video_list_voices to browse)

The overlay engine uses per-scene TTS with individual timing.

Any other tool named in this description or its parameters is usable only when it is among your tools.

DO NOT USE WHEN:
- You want it made from your own images or script: it writes its own script and fetches each scene's image from a query that script holds; it takes no image files or script. For your own scene text, use video_compose_manifest.
- You want transitions, music, or captions in overlay mode: scenes are joined with plain cuts, no music is added, and only slideshow mode burns in captions.`,
      parameters: {
        type: "object",
        properties: {
          topic: {
            type: "string",
            description:
              "What the video is about (e.g. 'Inteligencia artificial en México')",
          },
          duration: {
            type: "number",
            description:
              "Video duration in seconds (default: 60, range: 15-120)",
          },
          template: {
            type: "string",
            enum: ["landscape", "portrait", "square"],
            description:
              "Aspect ratio: landscape (16:9), portrait (9:16), square (1:1). Default: landscape.",
          },
          language: {
            type: "string",
            description: "Narration language (default: es for Spanish)",
          },
          mode: {
            type: "string",
            enum: ["slideshow", "overlay"],
            description:
              "Composition mode. slideshow (default): static images. overlay: images over background video with timed visibility.",
          },
          voice: {
            type: "string",
            description:
              "Edge-tts voice name (e.g. es-MX-JorgeNeural). Use video_list_voices to see options.",
          },
          background: {
            type: "string",
            description:
              "Background name for overlay mode (e.g. ocean-waves). Must be pre-downloaded via video_background_download.",
          },
        },
        required: ["topic"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const topic = args.topic as string;
    if (!topic) return JSON.stringify({ error: "topic is required" });

    // Lazy cleanup of expired jobs (24h TTL). `expires_at` is ISO text, so the
    // bound is ISO too (a zone-less bound sorts below it all day).
    try {
      const expired = getDatabase()
        .prepare(
          "SELECT job_id FROM video_jobs WHERE expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now') AND status IN ('completed','failed')",
        )
        .all() as Array<{ job_id: string }>;
      const deleteJob = getDatabase().prepare(
        "DELETE FROM video_jobs WHERE job_id = ?",
      );
      for (const { job_id } of expired) {
        import("../../video/composer.js")
          .then((m) => m.cleanupJob(job_id))
          .catch(() => {});
        deleteJob.run(job_id);
      }
    } catch {
      /* non-fatal */
    }

    // Concurrency gate
    const activeCount = (
      getDatabase()
        .prepare(
          "SELECT COUNT(*) as cnt FROM video_jobs WHERE status IN ('scripting','generating_assets','composing')",
        )
        .get() as { cnt: number }
    ).cnt;
    if (activeCount >= MAX_CONCURRENT_JOBS) {
      return JSON.stringify({
        error: `Too many active video jobs (${activeCount}/${MAX_CONCURRENT_JOBS}). Wait for current jobs to finish.`,
      });
    }

    const duration = Math.min(120, Math.max(15, Number(args.duration) || 60));
    const template = (args.template as string) || "landscape";
    const language = (args.language as string) || "es";
    const mode = (args.mode as string) || "slideshow";
    const voice = args.voice as string | undefined;
    const background = args.background as string | undefined;
    const jobId = randomUUID().slice(0, 8);

    createJob(jobId, topic, duration, template);

    // Run pipeline async (don't block the tool response)
    runPipeline(jobId, topic, duration, template, language, {
      mode: mode as "slideshow" | "overlay",
      voice,
      background,
    }).catch((err) => {
      console.error(`[video] Pipeline failed for ${jobId}:`, err);
      updateJob(jobId, {
        status: "failed",
        error_message: err instanceof Error ? err.message : String(err),
      });
    });

    return JSON.stringify({
      jobId,
      status: "pending",
      message: `Video job ${jobId} started. Use video_status to check progress.`,
      topic,
      duration,
      template,
    });
  },
};

async function runPipeline(
  jobId: string,
  topic: string,
  duration: number,
  template: string,
  language: string,
  options?: {
    mode?: "slideshow" | "overlay";
    voice?: string;
    background?: string;
  },
): Promise<void> {
  const workDir = join("/tmp", "video-jobs", jobId);
  mkdirSync(workDir, { recursive: true });

  // Step 1: Generate script
  updateJob(jobId, { status: "scripting" });
  const { generateScript } = await import("../../video/script-generator.js");
  const script = await generateScript(topic, duration, language);
  updateJob(jobId, { script_json: JSON.stringify(script) });

  // Step 2: Generate assets
  updateJob(jobId, { status: "generating_assets" });
  const { fetchImage } = await import("../../video/images.js");
  const { generateSubtitles } = await import("../../video/subtitles.js");

  const subtitleFile = join(workDir, "subtitles.srt");
  const templateTyped = template as "landscape" | "portrait" | "square";
  const mode = options?.mode ?? "slideshow";

  // Fetch images for each scene (shared by both modes)
  await Promise.all(
    script.scenes.map((scene, i) =>
      fetchImage(
        scene.imageQuery,
        join(workDir, `scene-${String(i).padStart(3, "0")}.jpg`),
        template === "portrait" ? 1080 : 1920,
        template === "portrait" ? 1920 : 1080,
      ),
    ),
  );
  const imageFiles = script.scenes.map((_, i) =>
    join(workDir, `scene-${String(i).padStart(3, "0")}.jpg`),
  );

  generateSubtitles(script, subtitleFile);

  let outputFile: string;

  if (mode === "overlay") {
    // V3 overlay mode: per-scene TTS + background subclip + timed overlays
    const { generatePerSceneTTS } = await import("../../video/tts.js");
    const { extractSubclip, getCachedMeta } =
      await import("../../video/backgrounds.js");

    // Per-scene TTS with voice selection
    const ttsResult = await generatePerSceneTTS(script.scenes, workDir, {
      language,
      voice: options?.voice,
    });

    // Extract background subclip matching total TTS duration
    const bgName = options?.background ?? "ocean-waves";
    const bgMeta = getCachedMeta(bgName);
    if (!bgMeta) {
      throw new Error(
        `Background "${bgName}" not cached. Run video_background_download first.`,
      );
    }
    const bgSubclip = join(workDir, "bg-subclip.mp4");
    const subclipResult = await extractSubclip(
      bgName,
      ttsResult.totalDuration,
      bgSubclip,
    );
    if (!subclipResult) {
      throw new Error(
        `Failed to extract subclip from "${bgName}". Video may be too short.`,
      );
    }

    updateJob(jobId, {
      assets_json: JSON.stringify({
        audio: ttsResult.files,
        images: imageFiles,
        subtitles: subtitleFile,
        background: bgSubclip,
        durations: ttsResult.durations,
      }),
    });

    // Compose with overlay engine
    updateJob(jobId, { status: "composing" });
    const { composeOverlayVideo } = await import("../../video/composer.js");
    outputFile = await composeOverlayVideo({
      jobId,
      backgroundVideo: bgSubclip,
      imageFiles,
      audioFiles: ttsResult.files,
      durations: ttsResult.durations,
      template: templateTyped,
    });
  } else {
    // Slideshow mode (original, backward-compatible)
    const { generateNarration } = await import("../../video/tts.js");
    const audioFile = join(workDir, "narration.mp3");
    const fullText = script.scenes.map((s) => s.text).join(". ");
    const audioPath = await generateNarration(
      fullText,
      audioFile,
      language,
      options?.voice,
    );

    updateJob(jobId, {
      assets_json: JSON.stringify({
        audio: audioPath,
        images: imageFiles,
        subtitles: subtitleFile,
      }),
    });

    updateJob(jobId, { status: "composing" });
    const { composeVideo } = await import("../../video/composer.js");
    outputFile = await composeVideo({
      jobId,
      script,
      imageFiles,
      audioFile: audioPath,
      subtitleFile,
      template: templateTyped,
    });
  }

  updateJob(jobId, {
    status: "completed",
    output_file: outputFile,
    completed_at: new Date().toISOString(),
  });

  console.log(`[video] Job ${jobId} completed (${mode}): ${outputFile}`);
}

// ---------------------------------------------------------------------------
// video_status
// ---------------------------------------------------------------------------

export const videoStatusTool: Tool = {
  name: "video_status",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_status",
      description: `Check the status of a video production job.

USE WHEN:
- After calling video_create, to check if the video is ready
- User asks "ya está mi video?"

DO NOT USE WHEN:
- You lost the job id or want a list of jobs: it looks up exactly one job_id and lists nothing.
- You want the finished video sent to the user: it returns the file's path on the server and sends nothing.
- You want progress detail: its only progress field is the stage name, with no percentage or time left.

Returns: status, output file path (when completed), or error message (when failed).`,
      parameters: {
        type: "object",
        properties: {
          job_id: {
            type: "string",
            description: "The job ID returned by video_create",
          },
        },
        required: ["job_id"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const jobId = args.job_id as string;
    if (!jobId) return JSON.stringify({ error: "job_id is required" });

    const job = getJob(jobId);
    if (!job) return JSON.stringify({ error: `Job ${jobId} not found` });

    const result: Record<string, unknown> = {
      jobId: job.job_id,
      status: job.status,
      topic: job.topic,
      duration: job.duration_seconds,
      template: job.template,
      createdAt: toMexTime(job.created_at),
    };

    if (job.output_file) result.outputFile = job.output_file;
    if (job.error_message) result.error = job.error_message;
    if (job.completed_at) result.completedAt = toMexTime(job.completed_at);

    return JSON.stringify(result);
  },
};

// ---------------------------------------------------------------------------
// video_script — script-only generation
// ---------------------------------------------------------------------------

export const videoScriptTool: Tool = {
  name: "video_script",
  // Round-2 audit C3 fix (Spine 4): pure LLM transform — no FS write,
  // no DB mutation, returns script JSON. Description: "Generate a video
  // script without rendering."
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_script",
      description: `Generate a video script without rendering.

USE WHEN:
- User wants to see a draft script
- Planning video content structure

DO NOT USE WHEN:
- You want audio, images or a video: it returns the script JSON only (scenes with narration, duration and image query); nothing is rendered and no job is created.
- You want this exact script rendered next: video_create takes no script and writes a new one of its own.
- You need under 15 or over 120 seconds: the duration is clamped to that range without an error.`,
      parameters: {
        type: "object",
        properties: {
          topic: { type: "string", description: "Video topic" },
          duration: {
            type: "number",
            description: "Duration in seconds (default: 60)",
          },
          language: { type: "string", description: "Language (default: es)" },
        },
        required: ["topic"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const topic = args.topic as string;
    if (!topic) return JSON.stringify({ error: "topic is required" });

    const duration = Math.min(120, Math.max(15, Number(args.duration) || 60));
    const language = (args.language as string) || "es";

    try {
      const { generateScript } =
        await import("../../video/script-generator.js");
      const script = await generateScript(topic, duration, language);
      return JSON.stringify(script, null, 2);
    } catch (err) {
      return JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
};

// ---------------------------------------------------------------------------
// video_tts — standalone TTS
// ---------------------------------------------------------------------------

export const videoTtsTool: Tool = {
  name: "video_tts",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_tts",
      description: `Generate narration audio from text using TTS (v6.2 V1).

USE WHEN:
- Need a voice-over audio file from text
- Testing narration before full video render

Uses edge-tts voices. To see available options, use video_list_voices when it is among your tools.
Long texts (>2000 chars) are automatically split, at sentence boundaries where possible, with silence gaps.

DO NOT USE WHEN:
- You want to send a voice note or audio to the user: it writes the MP3 (and its working files) under /tmp on the server and returns the MP3's path; it sends nothing to the user.
- You must know the narration was spoken: if the speech program fails, it returns a silent MP3 of estimated length with no error, still naming the voice.`,
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "Text to convert to speech" },
          language: {
            type: "string",
            description:
              "Language code (default: es). Used to select default voice if voice not specified.",
          },
          voice: {
            type: "string",
            description:
              "Edge-tts voice name (e.g. es-MX-DaliaNeural, en-US-BrianNeural). To see options, use video_list_voices when it is among your tools.",
          },
        },
        required: ["text"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const text = args.text as string;
    if (!text) return JSON.stringify({ error: "text is required" });

    const language = (args.language as string) || "es";
    const voice = args.voice as string | undefined;
    const outputPath = join("/tmp", `tts-${Date.now()}.mp3`);

    try {
      const { generateNarration, probeAudioDuration } =
        await import("../../video/tts.js");
      const path = await generateNarration(text, outputPath, language, voice);
      const duration = await probeAudioDuration(path);
      return JSON.stringify({
        path,
        duration_seconds: Math.round(duration * 10) / 10,
        voice:
          voice ??
          (language === "es" ? "es-MX-DaliaNeural" : "en-US-AriaNeural"),
        text: text.slice(0, 100),
      });
    } catch (err) {
      return JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
};

export const videoListVoicesTool: Tool = {
  name: "video_list_voices",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_list_voices",
      description: `List available TTS voices for video narration.

USE WHEN:
- User wants to know the available voice options
- Choosing a voice for video_tts or video_create

Returns voice names (each begins with its locale) and genders. Filter by language to narrow results.

DO NOT USE WHEN:
- You want to hear a voice: it returns names and genders only, no audio sample.
- You filter by a language name ("Spanish") or in capitals ("ES"): the filter matches the start of the locale exactly (es, es-MX), and a miss returns the "No voices found" error.`,
      parameters: {
        type: "object",
        properties: {
          language: {
            type: "string",
            description:
              "Language filter prefix (e.g. 'es' for Spanish, 'en' for English). Omit to list all voices.",
          },
        },
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    try {
      const { listVoices } = await import("../../video/tts.js");
      const language = args.language as string | undefined;
      const voices = await listVoices(language);
      if (voices.length === 0) {
        return JSON.stringify({
          error: "No voices found. Is edge-tts installed?",
        });
      }
      return JSON.stringify({
        count: voices.length,
        filter: language ?? "all",
        voices: voices.map((v) => `${v.name} (${v.gender})`),
      });
    } catch (err) {
      return JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
};

// ---------------------------------------------------------------------------
// video_image — standalone image fetch
// ---------------------------------------------------------------------------

export const videoImageTool: Tool = {
  name: "video_image",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_image",
      description: `Fetch an image for a given query, from a stock photo search when it can.

USE WHEN:
- Need a stock image for a specific concept
- Testing image queries before full video render

DO NOT USE WHEN:
- You need a real stock photo: when the stock search is not set up, fails or finds nothing, it returns an AI-generated image or a plain dark placeholder, and the result does not say which.
- You want several options or a portrait image: it saves one image only, always asked for in landscape.
- You want the file in a manifest scene: it saves under /tmp outside the folders a manifest image path may name, so that manifest is refused.`,
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Search query (e.g. 'artificial intelligence technology')",
          },
        },
        required: ["query"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const query = args.query as string;
    if (!query) return JSON.stringify({ error: "query is required" });

    const outputPath = join("/tmp", `image-${Date.now()}.jpg`);

    try {
      const { fetchImage } = await import("../../video/images.js");
      const path = await fetchImage(query, outputPath);
      return JSON.stringify({ path, query });
    } catch (err) {
      return JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
};

// ---------------------------------------------------------------------------
// video_list_profiles — static data
// ---------------------------------------------------------------------------

export const videoListProfilesTool: Tool = {
  name: "video_list_profiles",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_list_profiles",
      description: `List available video render profiles (aspect ratios and resolutions).

USE WHEN:
- User asks what video formats are available
- Before creating a video, to show options

DO NOT USE WHEN:
- You want frame rate, length or file-size limits: it returns only the three templates (landscape, portrait, square) with width, height and a label.
- You want the available voices: it lists render templates only; use video_list_voices when it is among your tools.`,
      parameters: { type: "object", properties: {} },
    },
  },

  async execute(): Promise<string> {
    return JSON.stringify(VIDEO_PROFILES, null, 2);
  },
};

// ---------------------------------------------------------------------------
// video_background_download — background media library (v6.2 V2)
// ---------------------------------------------------------------------------

export const videoBackgroundDownloadTool: Tool = {
  name: "video_background_download",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_background_download",
      description: `Download and cache a background video for overlay composition.

USE WHEN:
- Preparing background footage for a video with overlay mode
- Pre-caching backgrounds before a batch of video renders

Available backgrounds: ocean-waves, city-timelapse, abstract-particles, nature-forest, clouds-sky.
Or provide a custom Pexels/YouTube URL.

Videos are cached in /tmp/video-backgrounds/ — subsequent calls for the same name skip the download.

DO NOT USE WHEN:
- You want new footage under a name already cached: the link you give is not downloaded for that name.
- Your link is a page on some other site: the tool takes direct .mp4, .webm or .mov links, Pexels links and links on a short list of video sites; a file over 500 MB is not kept, and a failed download returns only a generic error.
- You want the footage's own sound in the video: overlay mode drops the background's audio.`,
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              "Background name from catalog (ocean-waves, city-timelapse, abstract-particles, nature-forest, clouds-sky) or a custom name for URL downloads.",
          },
          url: {
            type: "string",
            description:
              "Custom video URL (Pexels or YouTube). Not needed if using a catalog name.",
          },
        },
        required: ["name"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const name = args.name as string;
    if (!name) return JSON.stringify({ error: "name is required" });

    try {
      const {
        BACKGROUND_NAME_RE,
        BACKGROUND_CATALOG,
        downloadBackground,
        listCachedBackgrounds,
        isCached,
      } = await import("../../video/backgrounds.js");

      // Check catalog first
      const catalogEntry = BACKGROUND_CATALOG.find(
        (e: { name: string }) => e.name === name,
      );
      if (!BACKGROUND_NAME_RE.test(name)) {
        return JSON.stringify({
          error: `name must be a lowercase slug (a-z, 0-9, '-'), got ${JSON.stringify(name)}`,
        });
      }
      // A model-supplied URL gets a first-hop SSRF check here; redirects are
      // re-validated by safeFetch inside downloadBackground, and yt-dlp only
      // runs for allow-listed hosts (audit 2026-09-22).
      if (typeof args.url === "string") {
        const { validateOutboundUrlResolved } =
          await import("../../lib/url-safety.js");
        const urlErr = await validateOutboundUrlResolved(args.url);
        if (urlErr) return JSON.stringify({ error: urlErr });
      }
      const url = (args.url as string) ?? catalogEntry?.url;
      const credit = catalogEntry?.credit ?? "Custom";

      if (!url) {
        // List available backgrounds
        const cached = listCachedBackgrounds();
        return JSON.stringify({
          error: `Background "${name}" not in catalog and no URL provided.`,
          catalog: BACKGROUND_CATALOG.map(
            (e: { name: string; description: string }) =>
              `${e.name}: ${e.description}`,
          ),
          cached: cached.map(
            (c: { name: string; durationSeconds: number }) =>
              `${c.name} (${Math.round(c.durationSeconds)}s)`,
          ),
        });
      }

      if (isCached(name)) {
        return JSON.stringify({
          status: "already_cached",
          name,
          message: "Background already downloaded and cached.",
        });
      }

      const result = await downloadBackground(name, url, credit);
      if (!result) {
        return JSON.stringify({
          error: `Failed to download background "${name}". Check the URL.`,
        });
      }

      return JSON.stringify({
        status: "downloaded",
        name: result.name,
        duration_seconds: Math.round(result.durationSeconds),
        credit: result.credit,
        path: result.filePath,
      });
    } catch (err) {
      return JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
};

// ---------------------------------------------------------------------------
// v7.4 S1 — video_transition_preview
// ---------------------------------------------------------------------------

export const videoTransitionPreviewTool: Tool = {
  name: "video_transition_preview",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_transition_preview",
      description: `Render a short sample MP4 demonstrating a named transition between two solid-color test cards.

USE WHEN:
- User wants to see what a specific transition looks like
- Comparing transitions before committing to one in a storyboard

Available transitions: fade, wipeleft, wiperight, circleopen, circlecrop, pixelize, dissolve, radial (8 native ffmpeg xfade);
plus domain-warp, ridged-burn, gravitational-lens, chromatic-radial-split, sdf-iris, rgb-displacement (6 GL-only, fall back to dissolve).

Returns the path to a small MP4 under /tmp/video-previews/.

DO NOT USE WHEN:
- You expect the transition in a rendered video: the topic and manifest renders join scenes with plain cuts, so a transition chosen here or set in a manifest does not appear.
- You want it shown on your own images or clips: it always shows the transition between two plain colour cards at 320x180.`,
      parameters: {
        type: "object",
        properties: {
          transition: {
            type: "string",
            enum: [...TRANSITION_NAMES],
            description: "Transition name",
          },
          duration: {
            type: "number",
            description:
              "Transition duration in seconds (default 1.0, range 0.2–3.0)",
          },
        },
        required: ["transition"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const transition = args.transition as TransitionName;
    if (!transition) return JSON.stringify({ error: "transition is required" });
    const rawDur = Number(args.duration ?? 1.0);
    const duration = Math.max(
      0.2,
      Math.min(3.0, Number.isFinite(rawDur) ? rawDur : 1.0),
    );

    let outPath: string | null = null;
    try {
      const spec = resolveTransition(transition, duration, 1.0);
      const outDir = join("/tmp", "video-previews");
      mkdirSync(outDir, { recursive: true });
      outPath = join(outDir, `transition-${transition}-${Date.now()}.mp4`);

      // Build filter: two 2-second colour cards crossfaded with the resolved xfade.
      const filter = `color=c=red:s=320x180:r=24:d=2[a];color=c=blue:s=320x180:r=24:d=2[b];[a][b]${spec.filterExpr},format=yuv420p[v]`;
      const p = execFileAsync(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=red:s=320x180:r=24:d=2",
          "-f",
          "lavfi",
          "-i",
          "color=c=blue:s=320x180:r=24:d=2",
          "-filter_complex",
          filter,
          "-map",
          "[v]",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          outPath,
        ],
        { timeout: 30_000, env: buildChildEnv() },
      );
      p.child.stdin?.end();
      await p;

      return JSON.stringify({
        path: outPath,
        transition,
        xfadeName: spec.xfadeName,
        native: spec.native,
        duration_seconds: duration,
      });
    } catch (err) {
      // Clean up partial/orphan MP4 on timeout or ffmpeg error — prevents
      // /tmp/video-previews/ bloat across repeated failures.
      if (outPath) {
        try {
          rmSync(outPath, { force: true });
        } catch {
          /* non-fatal */
        }
      }
      return JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
};

// ---------------------------------------------------------------------------
// v7.4 S1 — video_compose_manifest
// ---------------------------------------------------------------------------

const MAX_MANIFEST_JSON_BYTES = 256 * 1024; // 256 KB

export const videoComposeManifestTool: Tool = {
  name: "video_compose_manifest",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  requiresConfirmation: true,
  riskTier: "medium",
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_compose_manifest",
      description: `Compose a video from a structured VideoCompositionManifest (engine-agnostic). Prefer this over video_create when you already have a structured scene list.

USE WHEN:
- Caller already has a VideoCompositionManifest (pre-authored or emitted by a storyboard pipeline)
- User wants fine control over scene count and durations

Returns a job_id; to track it, use video_status when it is among your tools.

DO NOT USE WHEN:
- You want the manifest's transitions, frame rate, background footage, music or brand profile used: the render reads only the title, template, language, voice and each scene's text, duration and image, and joins scenes with plain cuts at 24 fps.
- Your scene images sit elsewhere: an image path must be under /tmp/video-jobs/, /tmp/video-previews/ or /tmp/video-backgrounds/, or the manifest is refused.
- You have only a topic or a brief: this tool writes no scenes; use video_storyboard when it is among your tools.`,
      parameters: {
        type: "object",
        properties: {
          manifest: {
            type: "object",
            description:
              "A full VideoCompositionManifest object (version, title, template, fps, scenes[], language). Must be ≤256KB JSON-serialized.",
          },
        },
        required: ["manifest"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const manifest = args.manifest as VideoCompositionManifest | undefined;
    if (!manifest || typeof manifest !== "object") {
      return JSON.stringify({ error: "manifest is required" });
    }

    // Cheap pre-check before stringify (M2 — avoid CPU on hostile scene arrays)
    if (
      Array.isArray((manifest as { scenes?: unknown }).scenes) &&
      (manifest as { scenes: unknown[] }).scenes.length > 150
    ) {
      return JSON.stringify({
        error: "manifest scene count exceeds hard cap of 150",
      });
    }

    let manifestJson: string;
    try {
      manifestJson = JSON.stringify(manifest);
    } catch {
      return JSON.stringify({ error: "manifest is not JSON-serializable" });
    }
    if (Buffer.byteLength(manifestJson, "utf8") > MAX_MANIFEST_JSON_BYTES) {
      return JSON.stringify({
        error: `manifest exceeds ${MAX_MANIFEST_JSON_BYTES} bytes cap`,
      });
    }

    try {
      validateManifest(manifest);
    } catch (err) {
      return JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // Concurrency gate — reuse same MAX_CONCURRENT_JOBS as video_create
    const activeCount = (
      getDatabase()
        .prepare(
          "SELECT COUNT(*) as cnt FROM video_jobs WHERE status IN ('scripting','generating_assets','composing')",
        )
        .get() as { cnt: number }
    ).cnt;
    if (activeCount >= MAX_CONCURRENT_JOBS) {
      return JSON.stringify({
        error: `Too many active video jobs (${activeCount}/${MAX_CONCURRENT_JOBS}). Wait for current jobs to finish.`,
      });
    }

    const jobId = randomUUID().slice(0, 8);
    const totalDuration = manifest.scenes.reduce(
      (acc, s) => acc + s.durationSec,
      0,
    );
    const db = getDatabase();
    const expiresAt = new Date(Date.now() + 24 * 3600_000).toISOString();

    writeWithRetry(() =>
      db
        .prepare(
          `INSERT INTO video_jobs (job_id, topic, duration_seconds, template, manifest_json, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          jobId,
          manifest.title,
          Math.round(totalDuration),
          manifest.template,
          manifestJson,
          expiresAt,
        ),
    );

    // Fire-and-forget pipeline from manifest — reuses runPipeline via a
    // manifest-aware adapter (see runManifestPipeline below).
    runManifestPipeline(jobId, manifest).catch((err) => {
      console.error(`[video] Manifest pipeline failed for ${jobId}:`, err);
      updateJob(jobId, {
        status: "failed",
        error_message: err instanceof Error ? err.message : String(err),
      });
    });

    return JSON.stringify({
      jobId,
      status: "pending",
      title: manifest.title,
      scene_count: manifest.scenes.length,
      total_duration_seconds: Math.round(totalDuration),
      message: `Manifest job ${jobId} started. Use video_status to check progress.`,
    });
  },
};

async function runManifestPipeline(
  jobId: string,
  manifest: VideoCompositionManifest,
): Promise<void> {
  const workDir = join("/tmp", "video-jobs", jobId);
  mkdirSync(workDir, { recursive: true });

  // Step 1: Convert manifest scenes into a VideoScript shape (reuse slideshow path)
  updateJob(jobId, { status: "scripting" });
  const script = {
    title: manifest.title,
    scenes: manifest.scenes.map((s) => ({
      text: s.text,
      duration: s.durationSec,
      imageQuery: s.imageQuery ?? manifest.title,
      transition: "fade" as const,
    })),
    totalDuration: manifest.scenes.reduce((acc, s) => acc + s.durationSec, 0),
    language: manifest.language,
  };
  updateJob(jobId, { script_json: JSON.stringify(script) });

  // Step 2: Generate assets
  updateJob(jobId, { status: "generating_assets" });
  const { fetchImage } = await import("../../video/images.js");
  const { generateSubtitles } = await import("../../video/subtitles.js");

  const subtitleFile = join(workDir, "subtitles.srt");

  await Promise.all(
    manifest.scenes.map((scene, i) =>
      scene.imagePath
        ? Promise.resolve(scene.imagePath)
        : fetchImage(
            scene.imageQuery ?? manifest.title,
            join(workDir, `scene-${String(i).padStart(3, "0")}.jpg`),
            manifest.template === "portrait" ? 1080 : 1920,
            manifest.template === "portrait" ? 1920 : 1080,
          ),
    ),
  );
  const imageFiles = manifest.scenes.map(
    (s, i) =>
      s.imagePath ?? join(workDir, `scene-${String(i).padStart(3, "0")}.jpg`),
  );

  generateSubtitles(script, subtitleFile);

  const { generateNarration } = await import("../../video/tts.js");
  const audioFile = join(workDir, "narration.mp3");
  const fullText = manifest.scenes.map((s) => s.text).join(". ");
  const audioPath = await generateNarration(
    fullText,
    audioFile,
    manifest.language,
    manifest.voice,
  );

  updateJob(jobId, {
    assets_json: JSON.stringify({
      audio: audioPath,
      images: imageFiles,
      subtitles: subtitleFile,
    }),
  });

  updateJob(jobId, { status: "composing" });
  const { composeVideo } = await import("../../video/composer.js");
  const outputFile = await composeVideo({
    jobId,
    script,
    imageFiles,
    audioFile: audioPath,
    subtitleFile,
    template: manifest.template,
  });

  updateJob(jobId, {
    status: "completed",
    output_file: outputFile,
    completed_at: new Date().toISOString(),
  });

  console.log(`[video] Manifest job ${jobId} completed: ${outputFile}`);
}

// ---------------------------------------------------------------------------
// v7.4 S1 — video_job_cancel
// ---------------------------------------------------------------------------

export const videoJobCancelTool: Tool = {
  name: "video_job_cancel",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_job_cancel",
      description: `Mark a video job as cancelled. NOTE: currently only marks the DB row — does NOT yet kill the underlying ffmpeg child (v7.4 S1 limitation). It does not stop the job's work: if that work is still running, its later steps write their own status over the cancelled mark.

USE WHEN:
- User asks to stop a video render (note the caveat above)
- A job is stuck in a non-terminal state (scripting/generating_assets/composing) and the operator wants the DB row marked cancelled

No-op if the job is already completed/failed/cancelled. Returns {ok:false} if the job does not exist.

DO NOT USE WHEN:
- You want the job's files or its row removed: cancelling deletes nothing, and video_job_cleanup, when it is among your tools, leaves the job alone for at least an hour after the cancel.
- You cancel to free a slot for a new job: the work is not stopped, and a topic or manifest job still running can write a running stage over the cancelled mark, which counts it toward the two-job limit again.`,
      parameters: {
        type: "object",
        properties: {
          job_id: {
            type: "string",
            description:
              "The job ID returned by video_create or video_compose_manifest",
          },
        },
        required: ["job_id"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const jobId = args.job_id as string;
    if (!jobId) return JSON.stringify({ error: "job_id is required" });

    const row = getJob(jobId) as
      (VideoJobRow & { ffmpeg_pid: number | null }) | undefined;
    if (!row)
      return JSON.stringify({ ok: false, error: `Job ${jobId} not found` });

    const terminalStates = new Set(["completed", "failed", "cancelled"]);
    if (terminalStates.has(row.status)) {
      return JSON.stringify({
        ok: true,
        alreadyTerminal: true,
        status: row.status,
      });
    }

    // Attempt to kill ffmpeg pid if present (SIGTERM, non-fatal on failure)
    let killed = false;
    const pid = row.ffmpeg_pid;
    if (typeof pid === "number" && pid > 0) {
      try {
        process.kill(pid, "SIGTERM");
        killed = true;
      } catch {
        // process may have exited already — non-fatal
      }
    }

    updateJob(jobId, {
      status: "cancelled",
      error_message: "Cancelled by operator",
      completed_at: new Date().toISOString(),
    });

    return JSON.stringify({
      ok: true,
      jobId,
      pid_killed: killed,
      cancelled_at: new Date().toISOString(),
    });
  },
};

// ---------------------------------------------------------------------------
// v7.4 S1 — video_job_cleanup
// ---------------------------------------------------------------------------

export const videoJobCleanupTool: Tool = {
  name: "video_job_cleanup",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_job_cleanup",
      description: `Remove expired/terminal video job working directories and DB rows. Ops hygiene — frees disk space.

USE WHEN:
- Operator wants to reclaim disk
- Disk is tight and /tmp/video-jobs/ has many leftover directories

DO NOT USE WHEN:
- You want to keep a finished video: a removed job loses its row and its folder under /tmp/video-jobs/, which holds the MP4 of a topic or manifest render.
- You want to free space used by backgrounds, previews, single audio or image files, or an HTML job's MP4: it removes only each job's own folder under /tmp/video-jobs/ and its row.
- You want to stop a running job: it skips every job that is not completed, failed or cancelled.

Default: removes completed, failed or cancelled jobs that finished more than 24h ago, and any of them with no recorded finish time at any age (a failed job records none unless it was cancelled first). Returns counts.`,
      parameters: {
        type: "object",
        properties: {
          older_than_hours: {
            type: "number",
            description:
              "Only remove jobs that finished more than this many hours ago (default 24, min 1, max 720); a completed, failed or cancelled job with no recorded finish time is removed at any age.",
          },
        },
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const raw = Number(args.older_than_hours ?? 24);
    if (!Number.isFinite(raw) || raw < 1 || raw > 720) {
      return JSON.stringify({
        error: "older_than_hours must be a finite number in [1, 720]",
      });
    }
    const hours = Math.floor(raw);

    const db = getDatabase();
    const cutoff = new Date(Date.now() - hours * 3600_000).toISOString();

    const candidates = db
      .prepare(
        `SELECT job_id FROM video_jobs
         WHERE status IN ('completed','failed','cancelled')
           AND (completed_at IS NULL OR completed_at < ?)`,
      )
      .all(cutoff) as Array<{ job_id: string }>;

    let removedCount = 0;
    let bytesFreed = 0;

    // Defense-in-depth: reject job_ids that could escape /tmp/video-jobs/
    // even though createJob currently always writes UUID slices.
    const SAFE_JOB_ID = /^[a-f0-9-]{4,36}$/;

    const deleteJob = db.prepare("DELETE FROM video_jobs WHERE job_id = ?");
    for (const { job_id } of candidates) {
      if (!SAFE_JOB_ID.test(job_id)) continue;
      const workDir = join("/tmp", "video-jobs", job_id);
      if (existsSync(workDir)) {
        try {
          // Tally bytes (best-effort; skip if fails)
          try {
            const du = execFileAsync("du", ["-sb", workDir], {
              encoding: "utf-8",
              timeout: 5_000,
              env: buildChildEnv(),
            });
            du.child.stdin?.end();
            const { stdout: stat } = await du;
            const match = stat.match(/^(\d+)/);
            if (match) bytesFreed += parseInt(match[1], 10);
          } catch {
            /* non-fatal */
          }
          rmSync(workDir, { recursive: true, force: true });
        } catch {
          /* non-fatal */
        }
      }
      try {
        deleteJob.run(job_id);
        removedCount++;
      } catch {
        /* non-fatal */
      }
    }

    return JSON.stringify({
      older_than_hours: hours,
      removed_count: removedCount,
      bytes_freed: bytesFreed,
    });
  },
};

// ---------------------------------------------------------------------------
// v7.4 S2a — video_storyboard (LLM-driven manifest generator)
// ---------------------------------------------------------------------------

export const videoStoryboardTool: Tool = {
  name: "video_storyboard",
  // Round-2 audit W2 fix (Spine 4): pure LLM transform — optionally reads
  // brand profile (DB SELECT) then calls infer(). No mutation. Description:
  // "Does NOT render — operator reviews the manifest then pipes into
  // video_compose_manifest for actual MP4 production."
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_storyboard",
      description: `Generate a structured VideoCompositionManifest from a brief + duration. Uses the LLM to author scene-by-scene narration, image queries, and transitions. Does NOT render: pass the manifest it returns to video_compose_manifest when it is among your tools.

USE WHEN:
- User wants a video but hasn't authored the manifest themselves
- Draft scenes from a topic/brief

Optional brand_id pulls a profile from ads_brand_profiles (v7.3 P4a) — brand voice and keyword lists — and merges into the prompt.

Links the redaction recognises in the brief are replaced by a placeholder before the brief reaches the LLM. Output is validated via validateManifest.

DO NOT USE WHEN:
- You want the brief's links read: links are never fetched, and those the redaction recognises are replaced by a placeholder; for a brand taken from a website, use ads_brand_dna when it is among your tools and pass the profile id it returns, when it returns one, as brand_id.
- You expect the chosen transitions on screen: the manifest render joins scenes with plain cuts.
- Your brief is long: only its first 4000 characters, counted after the link redaction, reach the model; the rest is dropped without an error.`,
      parameters: {
        type: "object",
        properties: {
          brief: {
            type: "string",
            description:
              "Plain-language description of what the video should be about. Max 4000 chars. Links the redaction recognises are replaced by a placeholder.",
          },
          duration: {
            type: "number",
            description: "Total duration in seconds. Range 15-120.",
          },
          template: {
            type: "string",
            enum: ["landscape", "portrait", "square"],
            description: "Aspect ratio template. Default: landscape.",
          },
          language: {
            type: "string",
            description: "BCP-47 language tag for narration. Default: es.",
          },
          fps: {
            type: "number",
            enum: [24, 30, 60],
            description: "Frame rate. Default: 30.",
          },
          style: {
            type: "string",
            enum: [
              "aspirational",
              "gritty",
              "playful",
              "luxurious",
              "minimalist",
            ],
            description:
              "Overall mood archetype. Optional — LLM picks from brief otherwise.",
          },
          brand_id: {
            type: "number",
            description:
              "Optional ads_brand_profiles.id — enriches the prompt with brand voice + lexicon.",
          },
        },
        required: ["brief", "duration"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const brief = typeof args.brief === "string" ? args.brief : "";
    if (!brief) return JSON.stringify({ error: "brief is required" });
    const duration = Number(args.duration);

    try {
      const { generateStoryboard } = await import("../../video/storyboard.js");
      const manifest = await generateStoryboard({
        brief,
        duration,
        template: args.template as
          "landscape" | "portrait" | "square" | undefined,
        language: typeof args.language === "string" ? args.language : undefined,
        fps: args.fps as 24 | 30 | 60 | undefined,
        style: args.style as
          | "aspirational"
          | "gritty"
          | "playful"
          | "luxurious"
          | "minimalist"
          | undefined,
        brand_id: typeof args.brand_id === "number" ? args.brand_id : undefined,
      });
      return JSON.stringify({
        manifest,
        scene_count: manifest.scenes.length,
        message:
          "Storyboard ready. Pipe into video_compose_manifest to render.",
      });
    } catch (err) {
      return JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
};

// ---------------------------------------------------------------------------
// v7.4 S2a — video_brand_apply (load brand profile summary for storyboard)
// ---------------------------------------------------------------------------

export const videoBrandApplyTool: Tool = {
  name: "video_brand_apply",
  // Round-2 audit C4 fix (Spine 4): pure DB SELECT on ads_brand_profiles.
  // No mutation. Description: "Convenience tool — it does not itself
  // generate a storyboard."
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_brand_apply",
      description: `Load a brand profile from ads_brand_profiles (v7.3 P4a) and return a summary the operator can feed into video_storyboard as brand_id. Convenience tool — it does not itself generate a storyboard.

USE WHEN:
- Operator wants to confirm a brand_id is valid before running video_storyboard
- Inspecting what brand voice / lexicon will be injected into the prompt

DO NOT USE WHEN:
- You want a stored profile changed, or a new one made: it only reads one stored profile by its number. For a new profile from the brand's site or text, use ads_brand_dna when it is among your tools.
- You need the brand's colors: the summary holds the tagline, voice and the keyword and avoid lists only, and the storyboard prompt does not use colors either.`,
      parameters: {
        type: "object",
        properties: {
          brand_id: {
            type: "number",
            description: "ads_brand_profiles.id (positive integer)",
          },
        },
        required: ["brand_id"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const brandId = Number(args.brand_id);
    if (!Number.isInteger(brandId) || brandId < 1) {
      return JSON.stringify({ error: "brand_id must be a positive integer" });
    }
    const db = getDatabase();
    const row = db
      .prepare(
        "SELECT id, domain, brand_name, profile, created_at FROM ads_brand_profiles WHERE id = ?",
      )
      .get(brandId) as
      | {
          id: number;
          domain: string;
          brand_name: string | null;
          profile: string;
          created_at: string;
        }
      | undefined;

    if (!row) {
      return JSON.stringify({
        error: `brand_id ${brandId} not found in ads_brand_profiles`,
      });
    }

    let parsedProfile: Record<string, unknown> = {};
    try {
      parsedProfile = JSON.parse(row.profile) as Record<string, unknown>;
    } catch {
      /* non-fatal */
    }

    return JSON.stringify({
      brand_id: row.id,
      domain: row.domain,
      brand_name: row.brand_name,
      created_at: row.created_at,
      summary: {
        tagline: parsedProfile.tagline,
        voice: parsedProfile.voice,
        keywords_lexicon: parsedProfile.keywords_lexicon,
        avoid_lexicon: parsedProfile.avoid_lexicon,
      },
      message:
        "Pass this brand_id to video_storyboard(..., brand_id: N) to enrich the prompt.",
    });
  },
};

// ---------------------------------------------------------------------------
// v7.4.3 — video_html_compose (HTML-as-Composition DSL)
// ---------------------------------------------------------------------------

import { HTML_MOTION_IDS } from "../../video/html-motion.js";
import { htmlCompositionSkillSection } from "../../video/html-skills.js";
import {
  validateViewport,
  renderHtmlComposition,
} from "../../video/html-renderer.js";

const HTML_COMPOSE_DEFAULT_FPS = 24 as const;
const HTML_COMPOSE_DEFAULT_WIDTH = 1920;
const HTML_COMPOSE_DEFAULT_HEIGHT = 1080;
const HTML_COMPOSE_MAX_DURATION_SEC = 120;

/**
 * Build the motion-vocabulary section of the tool description from the
 * canonical `html-motion` catalog so the tool description cannot drift from
 * what the catalog actually exposes. W3 audit fix: the catalog is now read
 * by the tool in production code, not just tests.
 */
function motionVocabSection(): string {
  const ids = HTML_MOTION_IDS.join(", ");
  return `Motion vocabulary (CSS-only, GSAP not bundled in v7.4.3 MVP):\n  ${ids}`;
}

export const videoHtmlComposeTool: Tool = {
  name: "video_html_compose",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  requiresConfirmation: true,
  riskTier: "medium",
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "video_html_compose",
      description: `Compose a video from an HTML file authored with the composition DSL (data-start / data-duration / data-track-index / data-layer attributes, plus optional window.__hf.duration()/seek() contract). Per-frame renders via headless Chromium (snap binary) then muxes PNG sequence into an MP4.

COST: approximately 140ms per frame on this VPS. 10s @ 24fps ≈ 35s wall-clock, 30s @ 24fps ≈ 100s. Use video_status to poll.

USE WHEN:
- User asks to "render this HTML as a video" / "convert html to mp4" / "hacer un video desde html"
- Caller has a pre-authored composition HTML file under /root/tmp-video-html/

HTML file MUST live under /root/tmp-video-html/ and have .html extension. Network loads are blocked at the route handler — inline all assets as data: URIs. Service Workers are blocked.

${motionVocabSection()}

${htmlCompositionSkillSection()}

Example HTML: <style>@keyframes fade-in { from {opacity:0} to {opacity:1} } .fade-in { animation: fade-in 0.5s forwards }</style><h1 class="fade-in" data-start="0" data-duration="2">Hello</h1>

Returns a job_id to track with video_status.`,
      parameters: {
        type: "object",
        properties: {
          html_path: {
            type: "string",
            description:
              "Absolute path to the HTML composition file. Must be under /root/tmp-video-html/ and end with .html.",
          },
          fps: {
            type: "number",
            enum: [24, 30, 60],
            description: "Frame rate. Default 24.",
          },
          width: {
            type: "number",
            description:
              "Viewport width in pixels. Default 1920. Range 320-1920.",
          },
          height: {
            type: "number",
            description:
              "Viewport height in pixels. Default 1080. Range 320-1920.",
          },
          max_duration_sec: {
            type: "number",
            description:
              "Optional per-job duration cap (seconds). Defaults to 120. Clamps the composition if longer.",
          },
        },
        required: ["html_path"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const htmlPath = args.html_path;
    if (typeof htmlPath !== "string" || htmlPath.length === 0) {
      return JSON.stringify({ error: "html_path is required" });
    }

    const fps =
      (args.fps as 24 | 30 | 60 | undefined) ?? HTML_COMPOSE_DEFAULT_FPS;
    if (![24, 30, 60].includes(fps as number)) {
      return JSON.stringify({ error: "fps must be one of 24, 30, 60" });
    }
    const width =
      (args.width as number | undefined) ?? HTML_COMPOSE_DEFAULT_WIDTH;
    const height =
      (args.height as number | undefined) ?? HTML_COMPOSE_DEFAULT_HEIGHT;
    // W7 fix: validate viewport at tool boundary BEFORE any DB side-effect.
    try {
      validateViewport(width, height);
    } catch (err) {
      return JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      });
    }
    const maxDurationSec = Math.min(
      HTML_COMPOSE_MAX_DURATION_SEC,
      (args.max_duration_sec as number | undefined) ??
        HTML_COMPOSE_MAX_DURATION_SEC,
    );
    if (!Number.isFinite(maxDurationSec) || maxDurationSec <= 0) {
      return JSON.stringify({
        error: "max_duration_sec must be a positive number",
      });
    }

    // W8 fix: parse (which validates path allowlist + existence) BEFORE the
    // DB concurrency round-trip. Bad paths don't cost a DB query.
    const { parseHtmlComposition } = await import("../../video/html-parser.js");
    let composition;
    try {
      composition = parseHtmlComposition(htmlPath, { maxDurationSec });
    } catch (err) {
      return JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // Concurrency gate — shared with video_compose_manifest.
    const activeCount = (
      getDatabase()
        .prepare(
          "SELECT COUNT(*) as cnt FROM video_jobs WHERE status IN ('scripting','generating_assets','composing')",
        )
        .get() as { cnt: number }
    ).cnt;
    if (activeCount >= MAX_CONCURRENT_JOBS) {
      return JSON.stringify({
        error: `Too many active video jobs (${activeCount}/${MAX_CONCURRENT_JOBS}). Wait for current jobs to finish.`,
      });
    }

    const jobId = randomUUID().slice(0, 8);
    const db = getDatabase();
    const expiresAt = new Date(Date.now() + 24 * 3600_000).toISOString();
    const manifestJson = JSON.stringify({
      kind: "html",
      htmlPath: composition.htmlPath,
      fps,
      width,
      height,
      totalDurationSec: composition.totalDurationSec,
      elementCount: composition.elements.length,
      hasSeekFn: composition.hasSeekFn,
    });

    writeWithRetry(() =>
      db
        .prepare(
          `INSERT INTO video_jobs (job_id, topic, duration_seconds, template, manifest_json, expires_at, status)
           VALUES (?, ?, ?, ?, ?, ?, 'composing')`,
        )
        .run(
          jobId,
          `html: ${composition.htmlPath}`,
          Math.ceil(composition.totalDurationSec),
          // S2 fix: preserve the square template category for symmetric viewports.
          width === height
            ? "square"
            : width > height
              ? "landscape"
              : "portrait",
          manifestJson,
          expiresAt,
        ),
    );

    // Fire-and-forget render. Errors surface via DB row.
    void (async () => {
      try {
        const result = await renderHtmlComposition(composition, jobId, {
          fps,
          width,
          height,
        });
        updateJob(jobId, {
          status: "completed",
          output_file: result.outputPath,
          completed_at: new Date().toISOString(),
        });
        console.log(
          `[video] HTML job ${jobId} completed: ${result.outputPath} (${result.frameCount} frames, ${result.elapsedMs}ms)`,
        );
      } catch (err) {
        console.error(`[video] HTML job ${jobId} failed:`, err);
        updateJob(jobId, {
          status: "failed",
          error_message: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    return JSON.stringify({
      jobId,
      status: "composing",
      html_path: composition.htmlPath,
      total_duration_seconds: Number(composition.totalDurationSec.toFixed(3)),
      element_count: composition.elements.length,
      has_seek_fn: composition.hasSeekFn,
      fps,
      width,
      height,
      message: `HTML composition job ${jobId} started. Use video_status to track.`,
    });
  },
};
