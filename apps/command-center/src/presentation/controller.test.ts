import { describe, expect, it } from "vitest";
import { initialState, keyToAction, progressFraction, reduce } from "./controller.js";
import { SCENES, buildNarrationScript } from "./scenes.js";

const N = SCENES.length;

describe("presentation navigation", () => {
  it("has seven scenes and starts playing on the first", () => {
    expect(N).toBe(7);
    expect(initialState()).toEqual({ index: 0, playing: true });
  });

  it("next and prev clamp at the ends", () => {
    let s = reduce(initialState(), { type: "prev" }, N);
    expect(s.index).toBe(0);
    for (let i = 0; i < 10; i++) s = reduce(s, { type: "next" }, N);
    expect(s.index).toBe(N - 1);
  });

  it("tick advances only while playing and pauses on the last scene", () => {
    expect(reduce({ index: 2, playing: false }, { type: "tick" }, N).index).toBe(2);
    expect(reduce({ index: 2, playing: true }, { type: "tick" }, N).index).toBe(3);
    expect(reduce({ index: N - 1, playing: true }, { type: "tick" }, N)).toEqual({ index: N - 1, playing: false });
  });

  it("toggle pauses, resumes, and restarts from the end", () => {
    expect(reduce({ index: 1, playing: true }, { type: "toggle" }, N).playing).toBe(false);
    expect(reduce({ index: N - 1, playing: false }, { type: "toggle" }, N)).toEqual({ index: 0, playing: true });
  });

  it("computes progress and maps keys", () => {
    expect(progressFraction(0, N)).toBeCloseTo(1 / N);
    expect(progressFraction(N - 1, N)).toBe(1);
    expect(keyToAction("Escape")).toBe("exit");
    expect(keyToAction("ArrowLeft")).toEqual({ type: "prev" });
    expect(keyToAction("x")).toBeNull();
  });

  it("narration script contains every caption and never claims multi-hop is done", () => {
    const script = buildNarrationScript();
    for (const s of SCENES) expect(script).toContain(s.caption);
    expect(SCENES[6]?.caption).toMatch(/not implemented yet/i);
  });
});
