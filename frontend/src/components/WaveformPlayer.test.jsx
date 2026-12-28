import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import WaveformPlayer from "./WaveformPlayer";

// <audio> stand-in driven by the test: play()/pause() fire the element events.
class FakeAudio extends EventTarget {
  static last = null;
  constructor(src) {
    super();
    this.src = src;
    this.paused = true;
    this.currentTime = 0;
    this.duration = NaN;
    FakeAudio.last = this;
  }
  play() {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }
}

describe("WaveformPlayer", () => {
  let frames;

  // Runs the queued animation frames once (each frame may queue the next one)
  const runFrame = () =>
    act(() => {
      const queued = frames;
      frames = [];
      queued.forEach((cb) => cb(0));
    });

  beforeEach(() => {
    frames = [];
    vi.stubGlobal("Audio", FakeAudio);
    vi.stubGlobal("requestAnimationFrame", (cb) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {
      frames = [];
    });
    // Decoding is not available: the player falls back to flat bars
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no network")));
  });

  const slider = () => screen.getByRole("slider", { name: "Posición" });

  it("plays and pauses, following the element's events", async () => {
    const user = userEvent.setup();
    render(<WaveformPlayer src="blob:hum" label="tarareo" />);
    expect(FakeAudio.last.src).toBe("blob:hum");
    await user.click(screen.getByRole("button", { name: "Reproducir tarareo" }));
    expect(screen.getByRole("button", { name: "Pausar tarareo" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Pausar tarareo" }));
    expect(screen.getByRole("button", { name: "Reproducir tarareo" })).toBeInTheDocument();
  });

  it("updates the position on every animation frame while playing", async () => {
    const user = userEvent.setup();
    const { container } = render(<WaveformPlayer src="blob:hum" />);
    await waitFor(() => expect(container.querySelectorAll(".wf-bar-loading")).toHaveLength(0));
    const audio = FakeAudio.last;
    audio.duration = 10;
    act(() => audio.dispatchEvent(new Event("durationchange")));
    await user.click(screen.getByRole("button", { name: "Reproducir grabación" }));

    audio.currentTime = 2;
    runFrame();
    expect(slider()).toHaveAttribute("aria-valuetext", "0:02 de 0:10");
    expect(container.querySelectorAll(".wf-bar-played")).toHaveLength(8); // 20% of 40 bars

    // The loop keeps going: the next frame was queued by the previous one
    audio.currentTime = 5;
    runFrame();
    expect(slider()).toHaveAttribute("aria-valuetext", "0:05 de 0:10");

    // Paused: the loop stops
    act(() => audio.pause());
    audio.currentTime = 7;
    runFrame();
    expect(slider()).toHaveAttribute("aria-valuetext", "0:05 de 0:10");
  });

  it("resets when the audio ends", async () => {
    const user = userEvent.setup();
    render(<WaveformPlayer src="blob:hum" />);
    const audio = FakeAudio.last;
    audio.duration = 10;
    act(() => audio.dispatchEvent(new Event("durationchange")));
    await user.click(screen.getByRole("button", { name: "Reproducir grabación" }));
    audio.currentTime = 9;
    runFrame();
    act(() => {
      audio.paused = true;
      audio.dispatchEvent(new Event("ended"));
    });
    expect(slider()).toHaveAttribute("aria-valuetext", "0:00 de 0:10");
    expect(screen.getByRole("button", { name: "Reproducir grabación" })).toBeInTheDocument();
  });

  it("seeks with the keyboard, clamped to the duration", async () => {
    const user = userEvent.setup();
    render(<WaveformPlayer src="blob:hum" />);
    const audio = FakeAudio.last;
    audio.duration = 12;
    act(() => audio.dispatchEvent(new Event("durationchange")));
    slider().focus();
    await user.keyboard("{ArrowRight}");
    expect(audio.currentTime).toBe(5);
    await user.keyboard("{End}");
    expect(audio.currentTime).toBe(12);
    await user.keyboard("{ArrowRight}");
    expect(audio.currentTime).toBe(12);
    await user.keyboard("{Home}");
    expect(audio.currentTime).toBe(0);
    await user.keyboard("{ArrowLeft}");
    expect(audio.currentTime).toBe(0);
  });

  it("ignores an infinite duration (Chromium MediaRecorder WebM)", () => {
    render(<WaveformPlayer src="blob:hum" />);
    const audio = FakeAudio.last;
    audio.duration = Infinity;
    act(() => audio.dispatchEvent(new Event("durationchange")));
    expect(slider()).toHaveAttribute("aria-valuetext", "0:00 de 0:00");
  });

  it("stops the audio when unmounted", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<WaveformPlayer src="blob:hum" />);
    await user.click(screen.getByRole("button", { name: "Reproducir grabación" }));
    const audio = FakeAudio.last;
    unmount();
    expect(audio.paused).toBe(true);
  });
});
