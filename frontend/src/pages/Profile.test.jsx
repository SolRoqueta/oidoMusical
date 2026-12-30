import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import Profile from "./Profile";
import { useAuth } from "../context/useAuth";
import { getProfileExtras, updateProfileExtras } from "../utils/profile";

vi.mock("../context/useAuth", () => ({ useAuth: vi.fn() }));
vi.mock("../components/Achievements", () => ({ default: () => null }));
// GameStats fetches on its own; this test only stubs the profile PUT.
vi.mock("../components/GameStats", () => ({ default: () => null }));
vi.mock("../utils/social", () => ({
  getFriends: vi.fn().mockResolvedValue([]),
  createInvite: vi.fn().mockResolvedValue({ path: "/invite/abc" }),
}));
vi.mock("../utils/daily", async (importOriginal) => ({
  ...(await importOriginal()),
  getDailyStreak: vi.fn().mockResolvedValue(0),
}));
vi.mock("../utils/profile", async (importOriginal) => ({
  ...(await importOriginal()),
  getProfileExtras: vi.fn(),
  updateProfileExtras: vi.fn(),
  getGenres: vi.fn().mockResolvedValue([]),
}));

const SAVED_EXTRAS = {
  bio: "Fan del rock",
  favoriteGenres: [{ id: 1, name: "Rock" }],
  favoriteSongs: [],
  favoriteArtists: [],
  spotifyUrl: "",
  youtubeMusicUrl: "",
};

const USER = { id: 7, username: "sol", email: "sol@example.com", role: "user", avatar: "default" };

describe("Profile extras retry", () => {
  let fetchMock;

  beforeEach(() => {
    vi.mocked(useAuth).mockReturnValue({ user: USER, token: "t", refreshUser: vi.fn() });
    vi.mocked(getProfileExtras).mockReset();
    vi.mocked(updateProfileExtras).mockReset();
    fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ token: "t2", user: { ...USER, avatar: "guitar" } }),
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps Editar disabled while retrying and doesn't wipe the extras on save", async () => {
    let finishRetry;
    vi.mocked(getProfileExtras)
      .mockRejectedValueOnce(new Error("No pudimos cargar tu perfil"))
      .mockImplementationOnce(() => new Promise((r) => (finishRetry = r)));
    const user = userEvent.setup();
    render(<MemoryRouter><Profile /></MemoryRouter>);

    await user.click(await screen.findByRole("button", { name: "Reintentar" }));
    expect(screen.getByRole("button", { name: "Reintentando…" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Editar perfil" })).toBeDisabled();

    finishRetry(SAVED_EXTRAS);
    const edit = await screen.findByRole("button", { name: "Editar perfil" });
    await waitFor(() => expect(edit).toBeEnabled());

    await user.click(edit);
    await user.click(screen.getByRole("radio", { name: "Guitarra" }));
    await user.click(screen.getByRole("button", { name: "Guardar cambios" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(updateProfileExtras).not.toHaveBeenCalled();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ avatar: "guitar" });
  }, 20000); // many userEvent steps: slow when the whole suite runs in parallel
});
