import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import ProtectedRoute from "./ProtectedRoute";
import { useAuth } from "../context/useAuth";
import { peekPostLoginRedirect } from "../utils/redirect";

vi.mock("../context/useAuth", () => ({ useAuth: vi.fn() }));

function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/login" element={<p>Página de login</p>} />
        <Route
          path="*"
          element={
            <ProtectedRoute>
              <p>Contenido privado</p>
            </ProtectedRoute>
          }
        />
      </Routes>
    </MemoryRouter>
  );
}

const auth = (overrides) => ({ user: null, loading: false, authError: null, retryAuth: vi.fn(), ...overrides });

describe("ProtectedRoute", () => {
  beforeEach(() => {
    vi.mocked(useAuth).mockReset();
  });

  it("shows a loading state while the session is checked", () => {
    vi.mocked(useAuth).mockReturnValue(auth({ loading: true }));
    renderAt("/profile");
    expect(screen.getByRole("status")).toHaveTextContent("Cargando...");
    expect(screen.queryByText("Contenido privado")).not.toBeInTheDocument();
  });

  it("renders the page for a logged-in user", () => {
    vi.mocked(useAuth).mockReturnValue(auth({ user: { id: 1 } }));
    renderAt("/profile");
    expect(screen.getByText("Contenido privado")).toBeInTheDocument();
  });

  it("sends a logged-out visitor to the login", () => {
    vi.mocked(useAuth).mockReturnValue(auth());
    renderAt("/profile");
    expect(screen.getByText("Página de login")).toBeInTheDocument();
    // Only invite links are remembered
    expect(peekPostLoginRedirect()).toBeNull();
  });

  it.each(["/invite/abc123", "/room-invite/xyz"])("remembers the invite link %s for after the login", (path) => {
    vi.mocked(useAuth).mockReturnValue(auth());
    renderAt(path);
    expect(screen.getByText("Página de login")).toBeInTheDocument();
    expect(peekPostLoginRedirect()).toBe(path);
  });

  it("offers a retry instead of the login when the server can't be reached", async () => {
    const retryAuth = vi.fn();
    vi.mocked(useAuth).mockReturnValue(auth({ authError: "No pudimos conectar con el servidor.", retryAuth }));
    const user = userEvent.setup();
    renderAt("/profile");
    expect(screen.getByRole("alert")).toHaveTextContent("No pudimos conectar con el servidor.");
    expect(screen.queryByText("Página de login")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(retryAuth).toHaveBeenCalledTimes(1);
  });
});
