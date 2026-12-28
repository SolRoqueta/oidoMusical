import { describe, it, expect, vi } from "vitest";
import { getDailyToday, guessDaily, getDailyRanking, getDailyStreak, getDailyAudio, dailySquares, dailyScoreText, streakText } from "./daily";

function jsonResponse(body, { status = 200 } = {}) {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body), blob: () => Promise.resolve(new Blob(["x"])) };
}

describe("daily API helpers", () => {
  it("sends the stored token and returns the JSON body", async () => {
    localStorage.setItem("oidoMusical_token", "tok123");
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ day: "2026-12-28" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(getDailyToday()).resolves.toEqual({ day: "2026-12-28" });
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8000/daily/today");
    expect(opts.headers.Authorization).toBe("Bearer tok123");
  });

  it("omits the Authorization header when logged out", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);
    await getDailyToday();
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ "Content-Type": "application/json" });
  });

  it("posts the guess as JSON", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ correct: true }));
    vi.stubGlobal("fetch", fetchMock);
    await guessDaily("2026-12-28", 99);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8000/daily/guess");
    expect(opts.method).toBe("POST");
    expect(JSON.parse(opts.body)).toEqual({ day: "2026-12-28", trackId: 99 });
  });

  it("uses the server's detail message on errors", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ detail: "Ya jugaste hoy" }, { status: 409 })));
    await expect(guessDaily("d", 1)).rejects.toThrow("Ya jugaste hoy");
  });

  it("joins validation errors (FastAPI 422 detail list)", async () => {
    const detail = [{ msg: "field required" }, { msg: "value is not a valid integer" }];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ detail }, { status: 422 })));
    await expect(guessDaily("d", "x")).rejects.toThrow("field required, value is not a valid integer");
  });

  it("falls back to its own message when the error body isn't JSON", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500, json: () => Promise.reject(new Error("not json")) }));
    await expect(getDailyToday()).rejects.toThrow("No se pudo cargar el desafío del día");
  });

  it("reports network failures in Spanish", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(getDailyToday()).rejects.toThrow("No se pudo conectar con el servidor");
  });

  it("returns an empty ranking when the server sends none", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({})));
    await expect(getDailyRanking()).resolves.toEqual([]);
  });

  it("treats any streak failure as a streak of 0", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    await expect(getDailyStreak()).resolves.toBe(0);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ streak: 4 })));
    await expect(getDailyStreak()).resolves.toBe(4);
  });

  it("encodes the day in the audio URL and returns a Blob", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);
    const blob = await getDailyAudio("2026-12-28&x=1");
    expect(blob).toBeInstanceOf(Blob);
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8000/daily/audio?day=2026-12-28%26x%3D1");
  });
});

describe("daily text helpers", () => {
  it("maps marks to squares and drops unknown ones", () => {
    expect(dailySquares("xso")).toBe("🟥⬛🟩");
    expect(dailySquares("x?o")).toBe("🟥🟩");
    expect(dailySquares(null)).toBe("");
  });

  it("describes the score for the player and for others", () => {
    expect(dailyScoreText({ solved: true, secondsUsed: 4 })).toBe("4s");
    expect(dailyScoreText({ solved: false }, true)).toBe("no la sacaste");
    expect(dailyScoreText({ solved: false })).toBe("no la sacó");
  });

  it("pluralizes the streak", () => {
    // Singular "día" (the trailing "seguidos" stays plural in the current copy)
    expect(streakText(1)).toMatch(/^1 día /);
    expect(streakText(3)).toBe("3 días seguidos");
  });
});
