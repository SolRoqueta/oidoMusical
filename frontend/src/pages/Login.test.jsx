import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import Login from "./Login";
import { useAuth } from "../context/useAuth";
import { savePostLoginRedirect } from "../utils/redirect";

vi.mock("../context/useAuth", () => ({ useAuth: vi.fn() }));

// Stand-in for Google's button: lets the test trigger success or failure.
vi.mock("@react-oauth/google", () => ({
  GoogleLogin: ({ onSuccess, onError }) => (
    <>
      <button onClick={() => onSuccess({ credential: "google-cred" })}>Google OK</button>
      <button onClick={() => onError()}>Google falla</button>
    </>
  ),
}));

const tree = () => (
  <MemoryRouter initialEntries={["/login"]}>
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/" element={<p>Inicio</p>} />
      <Route path="/invite/:token" element={<p>Invitación</p>} />
    </Routes>
  </MemoryRouter>
);

const renderLogin = () => render(tree());

const auth = (overrides) => ({ user: null, backendReady: true, loginWithGoogle: vi.fn(), ...overrides });

describe("Login", () => {
  beforeEach(() => {
    vi.mocked(useAuth).mockReset();
  });

  it("sends the Google credential to loginWithGoogle", async () => {
    const loginWithGoogle = vi.fn().mockResolvedValue(undefined);
    vi.mocked(useAuth).mockReturnValue(auth({ loginWithGoogle }));
    const user = userEvent.setup();
    renderLogin();
    await user.click(screen.getByRole("button", { name: "Google OK" }));
    expect(loginWithGoogle).toHaveBeenCalledWith("google-cred");
  });

  it("shows 'signing in' while the login is in flight", async () => {
    let finish;
    const loginWithGoogle = vi.fn(() => new Promise((r) => (finish = r)));
    vi.mocked(useAuth).mockReturnValue(auth({ loginWithGoogle }));
    const user = userEvent.setup();
    renderLogin();
    await user.click(screen.getByRole("button", { name: "Google OK" }));
    expect(screen.getByRole("status")).toHaveTextContent("Iniciando sesión...");
    expect(screen.queryByRole("button", { name: "Google OK" })).not.toBeInTheDocument();
    finish();
    expect(await screen.findByRole("button", { name: "Google OK" })).toBeInTheDocument();
  });

  it("shows the error from a failed login and lets the user try again", async () => {
    const loginWithGoogle = vi.fn().mockRejectedValue(new Error("Cuenta bloqueada"));
    vi.mocked(useAuth).mockReturnValue(auth({ loginWithGoogle }));
    const user = userEvent.setup();
    renderLogin();
    await user.click(screen.getByRole("button", { name: "Google OK" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Cuenta bloqueada");
    expect(screen.getByRole("button", { name: "Google OK" })).toBeEnabled();
  });

  it("shows an error when Google's popup fails", async () => {
    vi.mocked(useAuth).mockReturnValue(auth());
    const user = userEvent.setup();
    renderLogin();
    await user.click(screen.getByRole("button", { name: "Google falla" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Error al iniciar sesión con Google. Intentá de nuevo.");
  });

  it("says it's waiting for the server while the backend wakes up", () => {
    vi.mocked(useAuth).mockReturnValue(auth({ backendReady: false }));
    renderLogin();
    expect(screen.getByRole("status")).toHaveTextContent("Conectando con el servidor...");
  });

  it("goes home once logged in", async () => {
    vi.mocked(useAuth).mockReturnValue(auth({ user: { id: 1 } }));
    renderLogin();
    expect(await screen.findByText("Inicio")).toBeInTheDocument();
  });

  it("goes back to a saved invite link once logged in, and hints about it before", async () => {
    savePostLoginRedirect("/invite/abc");
    vi.mocked(useAuth).mockReturnValue(auth());
    const { rerender } = renderLogin();
    expect(screen.getByText("Iniciá sesión para ver la invitación de tu amigo.")).toBeInTheDocument();
    vi.mocked(useAuth).mockReturnValue(auth({ user: { id: 1 } }));
    rerender(tree());
    await waitFor(() => expect(screen.getByText("Invitación")).toBeInTheDocument());
    // Consumed: a later login doesn't go back there again
    expect(sessionStorage.getItem("oidoMusical_postLoginRedirect")).toBeNull();
  });
});
