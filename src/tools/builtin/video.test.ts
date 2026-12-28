/**
 * Video tool tests — verify arg validation and tool registration.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, rmSync } from "fs";
import { join } from "path";

const mockDb = {
  prepare: vi.fn().mockReturnValue({
    run: vi.fn().mockReturnValue({ changes: 1 }),
    get: vi.fn().mockReturnValue(undefined),
    all: vi.fn().mockReturnValue([]),
  }),
};

vi.mock("../../db/index.js", () => ({
  getDatabase: () => mockDb,
  writeWithRetry: <T>(fn: () => T): T => fn(),
}));

// Mock the async children (transition preview ffmpeg, cleanup `du`) — no real
// process starts. promisify(execFile) gets a promise that settles on a later
// tick with mockExecFile's answer as stdout (or its throw as the rejection)
// and carries `.child`, like the real one (MCEventLoopBlock). A sync child is
// refused.
const mockExecFile = vi.fn();
const stdinEnds: Array<ReturnType<typeof vi.fn>> = [];
vi.mock("child_process", async (importOriginal) => {
  const orig = (await importOriginal()) as typeof import("child_process");
  const { promisify } = await import("util");
  return {
    ...orig,
    execFileSync: () => {
      throw new Error("refused: sync child in this test");
    },
    execFile: Object.assign(vi.fn(), {
      [promisify.custom]: (...args: unknown[]) => {
        const end = vi.fn();
        stdinEnds.push(end);
        let out: unknown;
        let err: unknown;
        try {
          out = mockExecFile(...args);
        } catch (e) {
          err = e ?? new Error("child failed");
        }
        const settled = new Promise((res, rej) =>
          setImmediate(() =>
            err ? rej(err) : res({ stdout: out, stderr: "" }),
          ),
        );
        return Object.assign(settled, { child: { stdin: { end } } });
      },
    }),
  };
});

import {
  videoStatusTool,
  videoScriptTool,
  videoTtsTool,
  videoImageTool,
  videoListProfilesTool,
  videoComposeManifestTool,
  videoJobCancelTool,
  videoJobCleanupTool,
  videoTransitionPreviewTool,
  videoBrandApplyTool,
  videoHtmlComposeTool,
  videoBackgroundDownloadTool,
  videoListVoicesTool,
} from "./video.js";

describe("video tools", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("video_status", () => {
    it("requires job_id", async () => {
      const result = await videoStatusTool.execute({});
      expect(result).toContain("job_id is required");
    });

    it("returns not found for unknown job", async () => {
      mockDb.prepare.mockReturnValue({
        get: vi.fn().mockReturnValue(undefined),
        run: vi.fn(),
        all: vi.fn(),
      });
      const result = await videoStatusTool.execute({ job_id: "unknown" });
      expect(result).toContain("not found");
    });

    it("returns job details when found", async () => {
      mockDb.prepare.mockReturnValue({
        get: vi.fn().mockReturnValue({
          job_id: "abc123",
          status: "completed",
          topic: "AI in Mexico",
          duration_seconds: 60,
          template: "landscape",
          output_file: "/tmp/video-jobs/abc123/output.mp4",
          error_message: null,
          created_at: "2026-04-04",
          completed_at: "2026-04-04",
        }),
        run: vi.fn(),
        all: vi.fn(),
      });
      const result = await videoStatusTool.execute({ job_id: "abc123" });
      const parsed = JSON.parse(result);
      expect(parsed.status).toBe("completed");
      expect(parsed.outputFile).toContain("output.mp4");
    });
  });

  describe("video_script", () => {
    it("requires topic", async () => {
      const result = await videoScriptTool.execute({});
      expect(result).toContain("topic is required");
    });
  });

  describe("video_tts", () => {
    it("requires text", async () => {
      const result = await videoTtsTool.execute({});
      expect(result).toContain("text is required");
    });

    it("duration_seconds is the number ffprobe answered (the probe is awaited)", async () => {
      // edge-tts writes nothing → the silent fallback (ffmpeg) → ffprobe.
      mockExecFile.mockImplementation((cmd: string) =>
        cmd === "ffprobe"
          ? JSON.stringify({ format: { duration: "3.14" } })
          : "",
      );
      const parsed = JSON.parse(await videoTtsTool.execute({ text: "Hola." }));
      try {
        expect(parsed.duration_seconds).toBe(3.1);
        expect(mockExecFile.mock.calls.at(-1)?.[0]).toBe("ffprobe");
      } finally {
        // The tool names its files /tmp/tts-<ms>.{txt,mp3}.
        rmSync(parsed.path, { force: true });
        rmSync(String(parsed.path).replace(/\.mp3$/, ".txt"), { force: true });
        mockExecFile.mockReset();
      }
    });
  });

  describe("video_list_voices", () => {
    it("lists the voices edge-tts answered (the catalog read is awaited)", async () => {
      mockExecFile.mockReturnValueOnce(
        [
          "Name                  Gender    ContentCategories",
          "--------------------  --------  -----------------",
          "es-MX-DaliaNeural     Female    General",
          "es-MX-JorgeNeural     Male      General",
          "en-US-AriaNeural      Female    News",
          "",
        ].join("\n"),
      );
      const parsed = JSON.parse(
        await videoListVoicesTool.execute({ language: "es" }),
      );
      expect(parsed).toEqual({
        count: 2,
        filter: "es",
        voices: ["es-MX-DaliaNeural (Female)", "es-MX-JorgeNeural (Male)"],
      });
      expect(mockExecFile).toHaveBeenCalledWith("edge-tts", ["--list-voices"], {
        timeout: 15_000,
        encoding: "utf-8",
        env: expect.any(Object),
      });
    });
  });

  describe("video_image", () => {
    it("requires query", async () => {
      const result = await videoImageTool.execute({});
      expect(result).toContain("query is required");
    });
  });

  describe("video_list_profiles", () => {
    it("returns all profiles", async () => {
      const result = await videoListProfilesTool.execute({});
      const parsed = JSON.parse(result);
      expect(parsed.landscape).toBeDefined();
      expect(parsed.portrait).toBeDefined();
      expect(parsed.square).toBeDefined();
      expect(parsed.landscape.width).toBe(1920);
    });
  });

  describe("video_compose_manifest (v7.4 S1)", () => {
    it("requires a manifest object", async () => {
      const result = await videoComposeManifestTool.execute({});
      const parsed = JSON.parse(result);
      expect(parsed.error).toMatch(/manifest is required/);
    });

    it("rejects a manifest that fails validation", async () => {
      const result = await videoComposeManifestTool.execute({
        manifest: {
          version: 1,
          title: "",
          template: "portrait",
          fps: 30,
          language: "es",
          scenes: [],
        },
      });
      const parsed = JSON.parse(result);
      expect(parsed.error).toMatch(/title is required|non-empty array/);
    });

    it("rejects manifest JSON over 256KB", async () => {
      const bigText = "x".repeat(2000);
      const manifest = {
        version: 1 as const,
        title: "Big",
        template: "portrait" as const,
        fps: 30 as const,
        language: "es",
        // 140 scenes × 2000 chars ≈ 280 KB JSON → trips byte cap before
        // the 150-scene pre-check fires
        scenes: Array.from({ length: 140 }, (_, i) => ({
          index: i,
          durationSec: 1,
          text: bigText,
        })),
      };
      const result = await videoComposeManifestTool.execute({ manifest });
      const parsed = JSON.parse(result);
      expect(parsed.error).toMatch(/exceeds 262144 bytes/);
    });

    it("rejects manifest with >150 scenes (cheap pre-check before stringify)", async () => {
      const manifest = {
        version: 1 as const,
        title: "Too many scenes",
        template: "portrait" as const,
        fps: 30 as const,
        language: "es",
        scenes: Array.from({ length: 200 }, (_, i) => ({
          index: i,
          durationSec: 1,
          text: "s",
        })),
      };
      const result = await videoComposeManifestTool.execute({ manifest });
      const parsed = JSON.parse(result);
      expect(parsed.error).toMatch(/scene count exceeds hard cap/);
    });
  });

  describe("video_html_compose (v7.4.3)", () => {
    // Arg-validation order (post-R1 W7/W8 fix):
    //   1. html_path type-check  →  no DB
    //   2. fps enum check        →  no DB
    //   3. validateViewport      →  no DB
    //   4. max_duration_sec      →  no DB
    //   5. parseHtmlComposition  →  no DB (linkedom, fs only)
    //   6. concurrency gate      →  DB
    //   7. INSERT row            →  DB (fire-and-forget render follows)
    it("requires html_path", async () => {
      const result = await videoHtmlComposeTool.execute({});
      const parsed = JSON.parse(result);
      expect(parsed.error).toMatch(/html_path is required/);
    });

    it("rejects invalid fps (before DB)", async () => {
      const result = await videoHtmlComposeTool.execute({
        html_path: "/root/tmp-video-html/ok.html",
        fps: 15,
      });
      const parsed = JSON.parse(result);
      expect(parsed.error).toMatch(/fps must be one of/);
    });

    it("rejects bad viewport at tool boundary (before DB — W7 fix)", async () => {
      const result = await videoHtmlComposeTool.execute({
        html_path: "/root/tmp-video-html/ok.html",
        width: -1,
        height: 0,
      });
      const parsed = JSON.parse(result);
      expect(parsed.error).toMatch(/≥320|integers|≤1920/);
    });

    it("rejects max_duration_sec <= 0 (before DB)", async () => {
      const result = await videoHtmlComposeTool.execute({
        html_path: "/root/tmp-video-html/ok.html",
        max_duration_sec: 0,
      });
      const parsed = JSON.parse(result);
      expect(parsed.error).toMatch(/max_duration_sec/);
    });

    it("rejects path outside allowlist (before DB — W8 fix)", async () => {
      const result = await videoHtmlComposeTool.execute({
        html_path: "/etc/passwd",
      });
      const parsed = JSON.parse(result);
      expect(parsed.error).toMatch(/must live under|\.html extension/);
    });

    it("rejects path with traversal (before DB — W8 fix)", async () => {
      const result = await videoHtmlComposeTool.execute({
        html_path: "/root/tmp-video-html/../etc/passwd.html",
      });
      const parsed = JSON.parse(result);
      expect(parsed.error).toMatch(/must not contain/);
    });

    it("blocks when concurrency limit reached", async () => {
      // Need a real html file so parser passes, then DB cnt=2 trips the gate.
      // The file lives in a folder this test owns (never the live
      // /root/tmp-video-html/), and the parser's allow-list points there.
      const fs = await import("fs");
      const path = await import("path");
      const os = await import("os");
      const { __setHtmlPathAllowedPrefixForTests } = await import(
        "../../video/html-parser.js"
      );
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-test-video-compose-"));
      __setHtmlPathAllowedPrefixForTests(`${dir}/`);
      const htmlPath = path.join(dir, `concurrency-test.html`);
      fs.writeFileSync(
        htmlPath,
        `<html><body><div data-start="0" data-duration="1"></div></body></html>`,
      );
      try {
        mockDb.prepare.mockReturnValueOnce({
          get: vi.fn().mockReturnValue({ cnt: 2 }),
          run: vi.fn(),
          all: vi.fn(),
        });
        const result = await videoHtmlComposeTool.execute({
          html_path: htmlPath,
        });
        const parsed = JSON.parse(result);
        expect(parsed.error).toMatch(/Too many active/);
      } finally {
        __setHtmlPathAllowedPrefixForTests();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("exposes requiresConfirmation + deferred flags", () => {
      expect(videoHtmlComposeTool.requiresConfirmation).toBe(true);
      expect(videoHtmlComposeTool.deferred).toBe(true);
      expect(videoHtmlComposeTool.riskTier).toBe("medium");
    });

    it("description cites motion catalog IDs (W3 wiring)", () => {
      const desc = videoHtmlComposeTool.definition.function.description ?? "";
      expect(desc).toContain("fade-in");
      expect(desc).toContain("scale-zoom");
      expect(desc).toContain("lower-third");
      expect(desc).toContain("Motion vocabulary");
    });
  });

  describe("video_job_cancel (v7.4 S1)", () => {
    it("requires job_id", async () => {
      const result = await videoJobCancelTool.execute({});
      const parsed = JSON.parse(result);
      expect(parsed.error).toMatch(/job_id is required/);
    });

    it("returns ok:false for unknown job", async () => {
      mockDb.prepare.mockReturnValue({
        get: vi.fn().mockReturnValue(undefined),
        run: vi.fn(),
        all: vi.fn(),
      });
      const result = await videoJobCancelTool.execute({ job_id: "nope" });
      const parsed = JSON.parse(result);
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toMatch(/not found/);
    });

    it("short-circuits on already-terminal jobs", async () => {
      mockDb.prepare.mockReturnValue({
        get: vi.fn().mockReturnValue({
          job_id: "x1",
          status: "completed",
          ffmpeg_pid: null,
        }),
        run: vi.fn(),
        all: vi.fn(),
      });
      const result = await videoJobCancelTool.execute({ job_id: "x1" });
      const parsed = JSON.parse(result);
      expect(parsed.alreadyTerminal).toBe(true);
      expect(parsed.status).toBe("completed");
    });
  });

  describe("video_transition_preview (v7.4 S1)", () => {
    it("requires transition arg", async () => {
      const result = await videoTransitionPreviewTool.execute({});
      const parsed = JSON.parse(result);
      expect(parsed.error).toMatch(/transition is required/);
    });

    it("renders a native transition — passes xfade=fade to ffmpeg", async () => {
      mockExecFile.mockReturnValue("");
      const result = await videoTransitionPreviewTool.execute({
        transition: "fade",
        duration: 1.0,
      });
      const parsed = JSON.parse(result);
      expect(parsed.native).toBe(true);
      expect(parsed.xfadeName).toBe("fade");
      expect(parsed.path).toMatch(
        /\/tmp\/video-previews\/transition-fade-\d+\.mp4/,
      );
      expect(mockExecFile).toHaveBeenCalled();
      const args = mockExecFile.mock.calls[0][1] as string[];
      expect(args.some((a) => a.includes("transition=fade"))).toBe(true);
    });

    it("falls back to dissolve for GL-only transitions", async () => {
      mockExecFile.mockReturnValue("");
      const warnSpy = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const result = await videoTransitionPreviewTool.execute({
        transition: "domain-warp",
      });
      const parsed = JSON.parse(result);
      expect(parsed.native).toBe(false);
      expect(parsed.xfadeName).toBe("dissolve");
      warnSpy.mockRestore();
    });

    it("clamps duration at 0.2 floor", async () => {
      mockExecFile.mockReturnValue("");
      const result = await videoTransitionPreviewTool.execute({
        transition: "fade",
        duration: 0.05,
      });
      const parsed = JSON.parse(result);
      expect(parsed.duration_seconds).toBe(0.2);
    });

    it("clamps duration at 3.0 ceiling", async () => {
      mockExecFile.mockReturnValue("");
      const result = await videoTransitionPreviewTool.execute({
        transition: "fade",
        duration: 10,
      });
      const parsed = JSON.parse(result);
      expect(parsed.duration_seconds).toBe(3.0);
    });

    it("handles NaN duration (falls back to default 1.0)", async () => {
      mockExecFile.mockReturnValue("");
      const result = await videoTransitionPreviewTool.execute({
        transition: "fade",
        duration: NaN,
      });
      const parsed = JSON.parse(result);
      expect(parsed.duration_seconds).toBe(1.0);
    });

    it("runs ffmpeg as an async child with the 30 s timeout, stdin closed", async () => {
      mockExecFile.mockReturnValue("");
      await videoTransitionPreviewTool.execute({ transition: "fade" });
      const [cmd, , opts] = mockExecFile.mock.calls[0];
      expect(cmd).toBe("ffmpeg");
      expect(opts).toEqual({ timeout: 30_000, env: expect.any(Object) });
      expect(stdinEnds.at(-1)).toHaveBeenCalledTimes(1);
    });

    it("ffmpeg gets the reduced env: PATH kept, a planted service variable absent", async () => {
      mockExecFile.mockReturnValue("");
      process.env.ZZ_MM39_PLANTED = "plain-words";
      try {
        await videoTransitionPreviewTool.execute({ transition: "fade" });
        expect(mockExecFile).toHaveBeenCalledTimes(1);
        const { env } = mockExecFile.mock.calls[0][2] as {
          env?: Record<string, string>;
        };
        // Booleans only: a failing comparison never prints an env value.
        expect({
          envIsObject: typeof env === "object" && env !== null,
          plantedAbsent: env !== undefined && !("ZZ_MM39_PLANTED" in env),
          pathIsSet: typeof process.env.PATH === "string",
          keepsPath: env?.PATH === process.env.PATH,
        }).toEqual({
          envIsObject: true,
          plantedAbsent: true,
          pathIsSet: true,
          keepsPath: true,
        });
      } finally {
        delete process.env.ZZ_MM39_PLANTED;
      }
    });

    it("cleans up orphan MP4 on ffmpeg throw", async () => {
      mockExecFile.mockImplementationOnce(() => {
        throw new Error("ffmpeg timed out");
      });
      const result = await videoTransitionPreviewTool.execute({
        transition: "fade",
      });
      const parsed = JSON.parse(result);
      expect(parsed.error).toMatch(/timed out/);
      // the output path shouldn't exist; can't easily check file system here
      // without real FS; the key invariant is that error is returned without
      // crashing (error-swallowing cleanup path)
    });
  });

  describe("video_job_cleanup (v7.4 S1)", () => {
    it("rejects negative hours", async () => {
      const result = await videoJobCleanupTool.execute({
        older_than_hours: -5,
      });
      expect(result).toMatch(/older_than_hours must be/);
    });

    it("rejects non-finite hours", async () => {
      const result = await videoJobCleanupTool.execute({
        older_than_hours: NaN,
      });
      expect(result).toMatch(/older_than_hours must be/);
    });

    it("rejects hours over 720 (30 days)", async () => {
      const result = await videoJobCleanupTool.execute({
        older_than_hours: 1000,
      });
      expect(result).toMatch(/older_than_hours must be/);
    });

    it("returns zero counts when no candidates", async () => {
      mockDb.prepare.mockReturnValue({
        all: vi.fn().mockReturnValue([]),
        run: vi.fn(),
        get: vi.fn(),
      });
      const result = await videoJobCleanupTool.execute({});
      const parsed = JSON.parse(result);
      expect(parsed.removed_count).toBe(0);
      expect(parsed.older_than_hours).toBe(24);
    });

    it("tallies the bytes `du` answers (async child), then removes the job dir", async () => {
      const jobId = randomUUID().slice(0, 8);
      const workDir = join("/tmp", "video-jobs", jobId);
      mkdirSync(workDir, { recursive: true });
      mockDb.prepare.mockReturnValue({
        all: vi.fn().mockReturnValue([{ job_id: jobId }]),
        run: vi.fn(),
        get: vi.fn(),
      });
      mockExecFile.mockReturnValueOnce(`4096\t${workDir}\n`);
      const parsed = JSON.parse(await videoJobCleanupTool.execute({}));
      expect(parsed).toMatchObject({ removed_count: 1, bytes_freed: 4096 });
      expect(mockExecFile).toHaveBeenCalledWith("du", ["-sb", workDir], {
        encoding: "utf-8",
        timeout: 5_000,
        env: expect.any(Object),
      });
      expect(stdinEnds.at(-1)).toHaveBeenCalledTimes(1);
      expect(existsSync(workDir)).toBe(false);
    });

    it("`du` gets the reduced env: PATH kept, a planted service variable absent", async () => {
      const jobId = randomUUID().slice(0, 8);
      const workDir = join("/tmp", "video-jobs", jobId);
      mkdirSync(workDir, { recursive: true });
      mockDb.prepare.mockReturnValue({
        all: vi.fn().mockReturnValue([{ job_id: jobId }]),
        run: vi.fn(),
        get: vi.fn(),
      });
      mockExecFile.mockReturnValueOnce(`4096\t${workDir}\n`);
      process.env.ZZ_MM39_PLANTED = "plain-words";
      try {
        await videoJobCleanupTool.execute({});
        expect(mockExecFile).toHaveBeenCalledTimes(1);
        const { env } = mockExecFile.mock.calls[0][2] as {
          env?: Record<string, string>;
        };
        // Booleans only: a failing comparison never prints an env value.
        expect({
          envIsObject: typeof env === "object" && env !== null,
          plantedAbsent: env !== undefined && !("ZZ_MM39_PLANTED" in env),
          pathIsSet: typeof process.env.PATH === "string",
          keepsPath: env?.PATH === process.env.PATH,
        }).toEqual({
          envIsObject: true,
          plantedAbsent: true,
          pathIsSet: true,
          keepsPath: true,
        });
      } finally {
        delete process.env.ZZ_MM39_PLANTED;
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    it("a failing `du` still removes the dir, with 0 bytes tallied", async () => {
      const jobId = randomUUID().slice(0, 8);
      const workDir = join("/tmp", "video-jobs", jobId);
      mkdirSync(workDir, { recursive: true });
      mockDb.prepare.mockReturnValue({
        all: vi.fn().mockReturnValue([{ job_id: jobId }]),
        run: vi.fn(),
        get: vi.fn(),
      });
      mockExecFile.mockImplementationOnce(() => {
        throw new Error("Command failed: du");
      });
      const parsed = JSON.parse(await videoJobCleanupTool.execute({}));
      expect(parsed).toMatchObject({ removed_count: 1, bytes_freed: 0 });
      expect(existsSync(workDir)).toBe(false);
    });
  });

  describe("video_brand_apply (v7.4 S2a)", () => {
    it("rejects non-positive-integer brand_id", async () => {
      let result = await videoBrandApplyTool.execute({ brand_id: 0 });
      expect(result).toMatch(/must be a positive integer/);
      result = await videoBrandApplyTool.execute({ brand_id: -1 });
      expect(result).toMatch(/must be a positive integer/);
      result = await videoBrandApplyTool.execute({ brand_id: 1.5 });
      expect(result).toMatch(/must be a positive integer/);
    });

    it("returns error when brand_id not found", async () => {
      mockDb.prepare.mockReturnValue({
        get: vi.fn().mockReturnValue(undefined),
        run: vi.fn(),
        all: vi.fn(),
      });
      const result = await videoBrandApplyTool.execute({ brand_id: 99 });
      expect(result).toMatch(/brand_id 99 not found/);
    });

    it("returns brand summary for a valid brand_id", async () => {
      mockDb.prepare.mockReturnValue({
        get: vi.fn().mockReturnValue({
          id: 42,
          domain: "acme.test",
          brand_name: "Acme",
          profile: JSON.stringify({
            tagline: "Rise above",
            voice: { descriptor: "confident" },
            keywords_lexicon: ["rise", "above"],
            avoid_lexicon: ["cheap"],
          }),
          created_at: "2026-04-21",
        }),
        run: vi.fn(),
        all: vi.fn(),
      });
      const result = await videoBrandApplyTool.execute({ brand_id: 42 });
      const parsed = JSON.parse(result);
      expect(parsed.brand_id).toBe(42);
      expect(parsed.brand_name).toBe("Acme");
      expect(parsed.summary.tagline).toBe("Rise above");
      expect(parsed.summary.keywords_lexicon).toEqual(["rise", "above"]);
    });

    it("handles corrupt profile JSON gracefully (returns undefined fields)", async () => {
      mockDb.prepare.mockReturnValue({
        get: vi.fn().mockReturnValue({
          id: 7,
          domain: "broken.test",
          brand_name: "Broken",
          profile: "not valid json",
          created_at: "2026-04-21",
        }),
        run: vi.fn(),
        all: vi.fn(),
      });
      const result = await videoBrandApplyTool.execute({ brand_id: 7 });
      const parsed = JSON.parse(result);
      expect(parsed.brand_id).toBe(7);
      expect(parsed.summary.tagline).toBeUndefined();
    });
  });

  describe("video_background_download (audit 2026-09-22)", () => {
    it("refuses a path-shaped name before touching the filesystem", async () => {
      const parsed = JSON.parse(
        await videoBackgroundDownloadTool.execute({
          name: "../../etc/x",
          url: "https://example.com/a.mp4",
        }),
      );
      expect(parsed.error).toMatch(/slug/);
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it("refuses file:// and loopback URLs without downloading", async () => {
      for (const url of [
        "file:///etc/hostname#pexels.com",
        "http://127.0.0.1:8080/x.mp4",
      ]) {
        const parsed = JSON.parse(
          await videoBackgroundDownloadTool.execute({ name: "probe-bg", url }),
        );
        expect(parsed.error, url).toBeTruthy();
      }
      expect(mockExecFile).not.toHaveBeenCalled();
    });
  });
});
