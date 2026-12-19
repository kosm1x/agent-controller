import { describe, it, expect } from "vitest";
import {
  validateManifest,
  type SceneSpec,
  type VideoCompositionManifest,
} from "./composition-protocol.js";

function manifestWith(scenes: SceneSpec[]): VideoCompositionManifest {
  return {
    version: 1,
    title: "zz-title",
    template: "square",
    fps: 24,
    language: "zz",
    scenes,
  };
}

function scene(i: number, extra: Partial<SceneSpec> = {}): SceneSpec {
  return { index: i, durationSec: 2, text: `zz-${i}`, ...extra };
}

describe("validateManifest — scene validation pins", () => {
  it("names the first failing scene by its position", () => {
    const m = manifestWith([
      scene(0),
      scene(1, { text: "" }),
      scene(2, { durationSec: 0 }),
    ]);
    expect(() => validateManifest(m)).toThrow(/scene 1 missing text$/);
  });

  it("reports a later scene by its own position", () => {
    const m = manifestWith([
      scene(0),
      scene(1),
      scene(2, { imageQuery: "x".repeat(501) }),
    ]);
    expect(() => validateManifest(m)).toThrow(/scene 2 imageQuery invalid/);
  });

  it("a non-object scene is named by its position", () => {
    const m = manifestWith([scene(0), null as unknown as SceneSpec]);
    expect(() => validateManifest(m)).toThrow(/scene 1 must be an object/);
  });

  it("optional fields are checked before any scene", () => {
    const m = manifestWith([scene(0, { text: "" })]);
    m.voice = "x".repeat(81);
    expect(() => validateManifest(m)).toThrow(/voice invalid/);
  });

  it("the scene count is checked before any scene", () => {
    const scenes = Array.from({ length: 121 }, (_, i) => scene(i));
    scenes[0] = scene(0, { text: "" });
    expect(() => validateManifest(manifestWith(scenes))).toThrow(
      /scene count exceeds 120/,
    );
  });

  it("checks inside one scene run in order: index before duration before text", () => {
    expect(() =>
      validateManifest(
        manifestWith([scene(0), { index: 7, durationSec: 0, text: "" }]),
      ),
    ).toThrow(/scene 1 has index=7/);
    expect(() =>
      validateManifest(
        manifestWith([scene(0), { index: 1, durationSec: 0, text: "" }]),
      ),
    ).toThrow(/scene 1 invalid durationSec/);
  });

  it("transition fields are checked after the image path", () => {
    const m = manifestWith([
      scene(0),
      scene(1, { imagePath: "/etc/zz", transitionDurationSec: 9 }),
    ]);
    expect(() => validateManifest(m)).toThrow(/scene 1 imagePath fails/);
    const ok = manifestWith([
      scene(0, { transitionToNext: "fade" as SceneSpec["transitionToNext"] }),
      scene(1, { transitionDurationSec: 9 }),
    ]);
    expect(() => validateManifest(ok)).toThrow(/scene 1 transitionDurationSec/);
  });

  it("a scene whose text is undefined is reported as missing text", () => {
    const m = manifestWith([
      scene(0, { text: undefined as unknown as string }),
    ]);
    expect(() => validateManifest(m)).toThrow(/scene 0 missing text$/);
  });

  it("a scene text one character over the cap throws", () => {
    expect(() =>
      validateManifest(manifestWith([scene(0, { text: "z".repeat(2000) })])),
    ).not.toThrow();
    const m = manifestWith([scene(0, { text: "z".repeat(2001) })]);
    expect(() => validateManifest(m)).toThrow(/scene 0 text exceeds/);
  });

  it("a valid multi-scene manifest passes", () => {
    expect(() =>
      validateManifest(manifestWith([scene(0), scene(1), scene(2)])),
    ).not.toThrow();
  });
});
