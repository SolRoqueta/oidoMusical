import { describe, it, expect, vi } from "vitest";
import { savePostLoginRedirect, peekPostLoginRedirect, consumePostLoginRedirect } from "./redirect";

const KEY = "oidoMusical_postLoginRedirect";

describe("post-login redirect", () => {
  it("saves a same-app path and gives it back once", () => {
    savePostLoginRedirect("/invite/abc");
    expect(peekPostLoginRedirect()).toBe("/invite/abc");
    // peek doesn't consume
    expect(peekPostLoginRedirect()).toBe("/invite/abc");
    expect(consumePostLoginRedirect()).toBe("/invite/abc");
    expect(sessionStorage.getItem(KEY)).toBeNull();
    expect(consumePostLoginRedirect()).toBe("/");
  });

  it.each([
    ["protocol-relative URL", "//evil.example.com"],
    ["backslash trick", "/\\evil.example.com"],
    ["absolute URL", "https://evil.example.com/x"],
    ["the home page", "/"],
    ["the login page", "/login"],
    ["the login page with a query", "/login?x=1"],
    ["a non-string", 42],
  ])("ignores %s", (_, path) => {
    savePostLoginRedirect(path);
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it("does not trust an unsafe value already in storage", () => {
    sessionStorage.setItem(KEY, "//evil.example.com");
    expect(peekPostLoginRedirect()).toBeNull();
    expect(consumePostLoginRedirect()).toBe("/");
  });

  it("survives storage being unavailable", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(() => savePostLoginRedirect("/invite/abc")).not.toThrow();
    expect(peekPostLoginRedirect()).toBeNull();
    expect(consumePostLoginRedirect()).toBe("/");
  });
});
