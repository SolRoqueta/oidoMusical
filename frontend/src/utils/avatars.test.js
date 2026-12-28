import { describe, it, expect } from "vitest";
import { AVATARS, getAvatarEmoji } from "./avatars";

describe("getAvatarEmoji", () => {
  it("returns the emoji of a known avatar", () => {
    expect(getAvatarEmoji("guitar")).toBe("🎸");
    expect(getAvatarEmoji("accordion")).toBe("🪗");
  });

  it("falls back to the default avatar for unknown or missing ids", () => {
    expect(getAvatarEmoji("cat")).toBe(AVATARS[0].emoji);
    expect(getAvatarEmoji(undefined)).toBe("🎶");
    expect(getAvatarEmoji(null)).toBe("🎶");
  });

  it("has unique ids", () => {
    const ids = AVATARS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
