import { describe, it, expect, vi } from "vitest";
import { activeGameAudio, stopGameAudio } from "./gameAudio";

describe("stopGameAudio", () => {
  it("pauses the active audio, drops its handlers and forgets it", () => {
    const audio = { pause: vi.fn(), onended: () => {}, onerror: () => {} };
    activeGameAudio.current = audio;
    stopGameAudio();
    expect(audio.pause).toHaveBeenCalledTimes(1);
    expect(audio.onended).toBeNull();
    expect(audio.onerror).toBeNull();
    expect(activeGameAudio.current).toBeNull();
  });

  it("does nothing when no audio is playing", () => {
    activeGameAudio.current = null;
    expect(() => stopGameAudio()).not.toThrow();
  });
});
