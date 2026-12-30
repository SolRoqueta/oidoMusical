import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import GameStats from "./GameStats";

const ZERO = {
  solo: { games: 0, hits: 0, rounds: 0, accuracy: null, bestStreak: 0 },
  room: { games: 0, wins: 0 },
  hums: 0,
  topGenres: [],
  daily: { played: 0, solved: 0 },
};

const FULL = {
  solo: { games: 3, hits: 7, rounds: 12, accuracy: 58, bestStreak: 4 },
  room: { games: 5, wins: 2 },
  hums: 1,
  topGenres: [
    { id: 152, name: "Rock", hits: 3 },
    { id: 116, name: "Rap/Hip Hop", hits: 1 },
  ],
  daily: { played: 2, solved: 1 },
};

function respond(body, ok = true) {
  return Promise.resolve({ ok, json: () => Promise.resolve(body) });
}

function stat(label) {
  return screen.getByText(label).closest(".profile-stat").querySelector("dd").textContent;
}

describe("GameStats", () => {
  it("shows an empty state on your own profile when you haven't played", async () => {
    const fetchMock = vi.fn(() => respond(ZERO));
    vi.stubGlobal("fetch", fetchMock);
    render(<GameStats userId={7} own />);

    expect(await screen.findByText(/Todavía no jugaste ninguna partida/)).toBeInTheDocument();
    expect(screen.queryByText("Partidas en solitario")).not.toBeInTheDocument();
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/stats\/users\/7$/);
  });

  it("names the user in someone else's empty state", async () => {
    vi.stubGlobal("fetch", vi.fn(() => respond(ZERO)));
    render(<GameStats userId={8} username="beto" />);
    expect(await screen.findByText("beto todavía no jugó ninguna partida.")).toBeInTheDocument();
  });

  it("shows the stats and the top genres", async () => {
    vi.stubGlobal("fetch", vi.fn(() => respond(FULL)));
    render(<GameStats userId={7} own />);

    expect(await screen.findByText("Partidas en solitario")).toBeInTheDocument();
    expect(stat("Partidas en solitario")).toBe("3");
    expect(stat("Canciones adivinadas")).toBe("758% de aciertos");
    expect(stat("Mejor racha")).toBe("4aciertos seguidos");
    expect(stat("Partidas multijugador")).toBe("5");
    expect(stat("Partidas ganadas")).toBe("2");
    expect(stat("Aciertos tarareando")).toBe("1");
    expect(stat("Desafíos del día")).toBe("21 resuelto");

    expect(screen.getByRole("heading", { name: "Géneros que más adivinás" })).toBeInTheDocument();
    const genres = within(screen.getByRole("list")).getAllByRole("listitem").map((li) => li.textContent);
    expect(genres).toEqual(["Rock · 3 aciertos", "Rap/Hip Hop · 1 acierto"]);
  });

  it("uses the third person on someone else's profile", async () => {
    vi.stubGlobal("fetch", vi.fn(() => respond(FULL)));
    render(<GameStats userId={8} username="beto" />);
    expect(await screen.findByRole("heading", { name: "Géneros que más adivina" })).toBeInTheDocument();
  });

  it("shows the error and retries", async () => {
    const fetchMock = vi.fn()
      .mockReturnValueOnce(respond({ detail: "Usuario no encontrado" }, false))
      .mockReturnValueOnce(respond(FULL));
    vi.stubGlobal("fetch", fetchMock);
    render(<GameStats userId={7} own />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Usuario no encontrado");
    await userEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByText("Partidas en solitario")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The button is gone: focus is on the section's heading, not lost to <body>
    expect(screen.getByRole("heading", { name: "Estadísticas" })).toHaveFocus();
  });

  it("names a genre the server couldn't name", async () => {
    vi.stubGlobal("fetch", vi.fn(() => respond({ ...FULL, topGenres: [{ id: 152, name: null, hits: 3 }] })));
    render(<GameStats userId={7} own />);
    const genre = await screen.findByRole("listitem");
    expect(genre).toHaveTextContent("Otro género · 3 aciertos");
  });

  it("shows an error instead of crashing on an unexpected answer", async () => {
    const fetchMock = vi.fn().mockReturnValueOnce(respond({ token: "t2" })).mockReturnValue(respond(FULL));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<GameStats userId={7} own />);

    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudieron cargar las estadísticas");
    await user.click(screen.getByRole("button", { name: "Reintentar" }));

    expect(await screen.findByText("Partidas en solitario")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Estadísticas" })).toHaveFocus();
  });

  it("shows a Spanish message when the server can't be reached", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))));
    render(<GameStats userId={7} own />);
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudo conectar con el servidor");
  });
});
