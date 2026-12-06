import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFrame } from "../src/recorder/ffmpeg.mjs";
import { recordVtPolicy } from "../src/recorder/vt-policy.mjs";

vi.mock("../src/recorder/ffmpeg.mjs", () => ({
  startMjpegEncoder: vi.fn(),
  writeFrame: vi.fn(),
  finishEncoder: async () => ({ bytes: 10, partial: false }),
  abortEncoder: vi.fn()
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("external-clock capture", () => {
  it("takes current screenshots while screencast stalls and resumes on motion", async () => {
    vi.useFakeTimers();
    vi.stubEnv("GALCODE_VT_CAPTURE", "");
    const started = Date.now();
    const session = new EventEmitter();
    const encode = (value) => Buffer.from(value).toString("base64");
    const liveFrames = new Map([[1, "first"], [5, "motion 2"], [6, "motion 3"]]);
    const stillFrames = new Map([[2, "still"], [3, "still"], [4, "motion 1"]]);
    const screenshots = [];
    const raf = [];
    let capturing = false;
    let frame = 0;
    const emitFrame = (data) => session.emit("Page.screencastFrame", { data, sessionId: frame });
    session.send = vi.fn(async (method) => {
      if (method === "Page.startScreencast") capturing = true;
      if (method === "Page.captureScreenshot") {
        screenshots.push(frame);
        const data = encode(stillFrames.get(frame));
        // A screenshot can cause Chrome to deliver the same still image
        // through the screencast interface even without an animation tick.
        emitFrame(data);
        return { data };
      }
    });
    vi.stubGlobal("document", {
      querySelector: (selector) => selector.includes("canvas")
        ? { getBoundingClientRect: () => ({ width: 320, height: 180 }) }
        : null,
      querySelectorAll: () => [],
      body: { innerText: "" }
    });
    vi.stubGlobal("window", {
      requestAnimationFrame: (callback) => raf.push(callback),
      __galcodeTickFrame: () => {
        for (const callback of raf.splice(0)) callback();
        if (!capturing) return;
        frame += 1;
        if (liveFrames.has(frame)) emitFrame(encode(liveFrames.get(frame)));
      }
    });
    const page = {
      setViewport: async () => {},
      createCDPSession: async () => session,
      evaluate: async (callback, ...args) => callback(...args),
      evaluateOnNewDocument: async () => {},
      goto: async () => {},
      mouse: { click: async () => {} },
      waitForNetworkIdle: async () => {},
      close: async () => {}
    };
    const result = recordVtPolicy({
      browser: { newPage: async () => page },
      width: 320,
      height: 180,
      fps: 30,
      durationSec: 0.2,
      scriptTimed: true
    });
    await vi.runAllTimersAsync();

    expect((await result).frames).toBe(6);
    expect(screenshots).toEqual([2, 3, 4]);
    expect(Date.now() - started).toBeLessThan(200); // one screencast timeout
    expect(writeFrame.mock.calls.map(([, buffer]) => buffer.toString())).toEqual([
      "first", "still", "still", "motion 1", "motion 2", "motion 3"
    ]);
    expect(session.listenerCount("Page.screencastFrame")).toBe(0);
  });
});
