import { describe, it, expect, vi } from "vitest";
import { gameAudio, stopGameAudio } from "./gameAudio";

describe("stopGameAudio", () => {
  it("pauses the active audio, drops its handlers and forgets it", () => {
    const audio = { pause: vi.fn(), onended: () => {}, onerror: () => {} };
    gameAudio.current = audio;
    stopGameAudio();
    expect(audio.pause).toHaveBeenCalledTimes(1);
    expect(audio.onended).toBeNull();
    expect(audio.onerror).toBeNull();
    expect(gameAudio.current).toBeNull();
  });

  it("does nothing when no audio is playing", () => {
    gameAudio.current = null;
    expect(() => stopGameAudio()).not.toThrow();
  });
});
