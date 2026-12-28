import { describe, it, expect, vi, afterEach } from "vitest";
import { copyToClipboard, canUseNativeShare } from "./share";

// jsdom has no navigator.clipboard: define it per test and remove it afterwards.
function stubNavigator(props) {
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(navigator, key, { value, configurable: true });
  }
}

afterEach(() => {
  delete navigator.clipboard;
});

describe("copyToClipboard", () => {
  it("rejects when there is no clipboard API", async () => {
    stubNavigator({ clipboard: undefined });
    await expect(copyToClipboard("x")).rejects.toThrow("no clipboard");
  });

  it("resolves once the text is written", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubNavigator({ clipboard: { writeText } });
    await expect(copyToClipboard("hola")).resolves.toBeUndefined();
    expect(writeText).toHaveBeenCalledWith("hola");
  });

  it("gives up when the browser leaves the write pending", async () => {
    vi.useFakeTimers();
    stubNavigator({ clipboard: { writeText: () => new Promise(() => {}) } });
    const result = copyToClipboard("hola");
    const assertion = expect(result).rejects.toThrow("clipboard timeout");
    await vi.advanceTimersByTimeAsync(1500);
    await assertion;
  });
});

describe("canUseNativeShare", () => {
  const coarse = (matches) => vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches }));

  it("is false without navigator.share", () => {
    coarse(true);
    expect(canUseNativeShare({ url: "u" })).toBe(false);
  });

  it("is false on desktops (fine pointer)", () => {
    navigator.share = vi.fn();
    try {
      coarse(false);
      expect(canUseNativeShare({ url: "u" })).toBe(false);
    } finally {
      delete navigator.share;
    }
  });

  it("asks canShare on touch devices when available", () => {
    navigator.share = vi.fn();
    try {
      coarse(true);
      expect(canUseNativeShare({ url: "u" })).toBe(true);
      navigator.canShare = vi.fn().mockReturnValue(false);
      expect(canUseNativeShare({ url: "u" })).toBe(false);
      expect(navigator.canShare).toHaveBeenCalledWith({ url: "u" });
    } finally {
      delete navigator.share;
      delete navigator.canShare;
    }
  });
});
