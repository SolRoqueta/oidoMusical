import { describe, it, expect, vi } from "vitest";
import { pickMimeType, extensionFor, micErrorText, startLevelMeter, SILENCE_DBFS } from "./recording";

describe("pickMimeType", () => {
  it("picks the first supported type in order of preference", () => {
    vi.stubGlobal("MediaRecorder", { isTypeSupported: (t) => t === "audio/mp4" || t === "audio/aac" });
    expect(pickMimeType()).toBe("audio/mp4");
  });

  it("prefers WebM/Opus when available", () => {
    vi.stubGlobal("MediaRecorder", { isTypeSupported: () => true });
    expect(pickMimeType()).toBe("audio/webm;codecs=opus");
  });

  it("returns undefined when nothing is supported or it can't ask", () => {
    vi.stubGlobal("MediaRecorder", { isTypeSupported: () => false });
    expect(pickMimeType()).toBeUndefined();
    vi.stubGlobal("MediaRecorder", {});
    expect(pickMimeType()).toBeUndefined();
  });
});

describe("extensionFor", () => {
  it.each([
    ["audio/webm;codecs=opus", "webm"],
    ["audio/webm", "webm"],
    ["audio/mp4", "m4a"],
    ["AUDIO/MP4; codecs=mp4a.40.2", "m4a"],
    ["video/mp4", "m4a"],
    ["audio/x-m4a", "m4a"],
    ["audio/aac", "aac"],
    ["", "webm"],
    [undefined, "webm"],
  ])("%s -> %s", (mime, ext) => {
    expect(extensionFor(mime)).toBe(ext);
  });
});

describe("micErrorText", () => {
  it("explains permission errors", () => {
    const text = "No se pudo acceder al micrófono. Revisá los permisos del navegador.";
    expect(micErrorText({ name: "NotAllowedError" })).toBe(text);
    expect(micErrorText({ name: "SecurityError" })).toBe(text);
  });

  it("explains a missing microphone", () => {
    expect(micErrorText({ name: "NotFoundError" })).toBe("No se encontró ningún micrófono en este dispositivo.");
  });

  it("has a generic fallback", () => {
    expect(micErrorText(new Error("boom"))).toBe("No se pudo acceder al micrófono.");
    expect(micErrorText(undefined)).toBe("No se pudo acceder al micrófono.");
  });
});

// Minimal Web Audio stand-in: the analyser returns a constant amplitude.
function fakeAudioContext(amplitude, { state = "running", noFloatData = false } = {}) {
  const instances = [];
  class FakeCtx {
    constructor() {
      this.state = state;
      this.destination = {};
      this.close = vi.fn(() => Promise.resolve());
      this.resume = vi.fn(() => Promise.resolve());
      instances.push(this);
    }
    createMediaStreamSource() {
      return { connect: vi.fn() };
    }
    createAnalyser() {
      const analyser = { fftSize: 0, connect: vi.fn() };
      if (!noFloatData) analyser.getFloatTimeDomainData = (buf) => buf.fill(amplitude);
      return analyser;
    }
    createGain() {
      return { gain: { value: 1 }, connect: vi.fn() };
    }
  }
  return { FakeCtx, instances };
}

describe("startLevelMeter", () => {
  it("returns null without Web Audio", () => {
    vi.stubGlobal("AudioContext", undefined);
    vi.stubGlobal("webkitAudioContext", undefined);
    expect(startLevelMeter({})).toBeNull();
  });

  it("returns null and closes the context when float data isn't available", () => {
    const { FakeCtx, instances } = fakeAudioContext(0, { noFloatData: true });
    vi.stubGlobal("AudioContext", FakeCtx);
    expect(startLevelMeter({})).toBeNull();
    expect(instances[0].close).toHaveBeenCalled();
  });

  it("flags silence only after enough samples", () => {
    vi.useFakeTimers();
    const { FakeCtx } = fakeAudioContext(0.0001); // -80 dBFS
    vi.stubGlobal("AudioContext", FakeCtx);
    const meter = startLevelMeter({});
    vi.advanceTimersByTime(50 * 9);
    expect(meter.isSilent()).toBe(false); // 9 samples: not enough to decide
    vi.advanceTimersByTime(50);
    expect(meter.isSilent()).toBe(true);
    meter.stop();
  });

  it("does not flag a real hum as silence", () => {
    vi.useFakeTimers();
    const { FakeCtx } = fakeAudioContext(0.05); // about -26 dBFS
    vi.stubGlobal("AudioContext", FakeCtx);
    const meter = startLevelMeter({});
    vi.advanceTimersByTime(1000);
    expect(meter.isSilent()).toBe(false);
    meter.stop();
  });

  it("uses the threshold: just above it is sound, just below is silence", () => {
    vi.useFakeTimers();
    const amp = (db) => 10 ** (db / 20);
    for (const [db, silent] of [
      [SILENCE_DBFS + 1, false],
      [SILENCE_DBFS - 1, true],
    ]) {
      const { FakeCtx } = fakeAudioContext(amp(db));
      vi.stubGlobal("AudioContext", FakeCtx);
      const meter = startLevelMeter({});
      vi.advanceTimersByTime(1000);
      expect(meter.isSilent()).toBe(silent);
      meter.stop();
    }
  });

  it("never calls a clip silent when the context didn't start", () => {
    vi.useFakeTimers();
    const { FakeCtx } = fakeAudioContext(0, { state: "suspended" });
    vi.stubGlobal("AudioContext", FakeCtx);
    const meter = startLevelMeter({});
    vi.advanceTimersByTime(2000);
    expect(meter.isSilent()).toBe(false);
    meter.stop();
  });

  it("stops measuring and closes the context once", () => {
    vi.useFakeTimers();
    const { FakeCtx, instances } = fakeAudioContext(0);
    vi.stubGlobal("AudioContext", FakeCtx);
    const meter = startLevelMeter({});
    meter.stop();
    meter.stop();
    expect(instances[0].close).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(meter.isSilent()).toBe(false); // no samples were taken after stop
  });
});
