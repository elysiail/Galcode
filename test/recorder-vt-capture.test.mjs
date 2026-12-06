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
  it("stops screencast before taking a screenshot on the same virtual frame", async () => {
    vi.useFakeTimers();
    vi.stubEnv("GALCODE_VT_CAPTURE", "");
    vi.stubEnv("GALCODE_VT_STALE_LIMIT", "");
    vi.stubEnv("GALCODE_VT_NO_CAPTURE", "");
    vi.stubEnv("GALCODE_RECORD_PROFILE", "");
    const session = new EventEmitter();
    const encode = (value) => Buffer.from(value).toString("base64");
    const captureEvents = [];
    const raf = [];
    let capturing = false;
    let recording = false;
    let frame = 0;
    const waitForPaint = async () => { captureEvents.push(`paint ${frame}`); };
    session.send = vi.fn(async (method) => {
      if (method === "Page.startScreencast") {
        capturing = true;
        recording = true;
      }
      if (method === "Page.stopScreencast") {
        await new Promise((resolve) => setTimeout(resolve, 20));
        capturing = false;
        captureEvents.push(`stop ${frame}`);
      }
      if (method === "Page.captureScreenshot") {
        if (capturing) throw new Error("screenshot raced the screencast");
        captureEvents.push(`screenshot ${frame}`);
        return { data: encode(`frame ${frame}`) };
      }
    });
    vi.stubGlobal("document", {
      querySelector: (selector) => selector.includes("canvas")
        ? { getBoundingClientRect: () => ({ width: 320, height: 180 }) }
        : null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      getElementById: () => null,
      body: { innerText: "" }
    });
    vi.stubGlobal("window", {
      __galcodeWaitForPaint: waitForPaint,
      requestAnimationFrame: (callback) => raf.push(callback),
      __galcodeTickFrame: async (paint) => {
        for (const callback of raf.splice(0)) callback();
        if (!recording) return;
        frame += 1;
        if (frame === 1) session.emit("Page.screencastFrame", { data: encode("frame 1"), sessionId: 1 });
        if (paint) await waitForPaint();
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

    expect(await result).toMatchObject({ frames: 6, staleFallbacks: 2 });
    expect(captureEvents).toEqual([
      "stop 4", "paint 4", "screenshot 4", "paint 5", "screenshot 5", "paint 6", "screenshot 6"
    ]);
    expect(writeFrame.mock.calls.map(([, buffer]) => buffer.toString())).toEqual([
      "frame 1", "frame 1", "frame 1", "frame 4", "frame 5", "frame 6"
    ]);
    expect(session.listenerCount("Page.screencastFrame")).toBe(0);
  });
});
