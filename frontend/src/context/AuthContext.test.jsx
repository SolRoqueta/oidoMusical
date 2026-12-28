import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor, act, renderHook } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AuthProvider } from "./AuthContext";
import { useAuth } from "./useAuth";

const TOKEN_KEY = "oidoMusical_token";
const USER = { id: 1, username: "sol", avatar: "guitar" };

function json(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}

// fetch stub routed by path; /health always answers.
function stubFetch(routes) {
  const fetchMock = vi.fn(async (url, opts) => {
    const path = new URL(url).pathname;
    if (path === "/health") return json({ status: "ok" });
    const handler = routes[path];
    if (!handler) throw new Error(`unexpected fetch ${path}`);
    return handler(opts);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const callsTo = (fetchMock, path) => fetchMock.mock.calls.filter(([url]) => new URL(url).pathname === path);

function Probe() {
  const { user, token, loading, authError, retryAuth, logout, loginWithGoogle, refreshUser } = useAuth();
  return (
    <div>
      <p data-testid="state">{loading ? "loading" : user ? `user:${user.username}` : "anon"}</p>
      <p data-testid="token">{token ?? "none"}</p>
      <p data-testid="error">{authError ?? ""}</p>
      <button onClick={retryAuth}>retry</button>
      <button onClick={logout}>logout</button>
      <button onClick={() => loginWithGoogle("google-cred").catch((e) => (document.title = e.message))}>login</button>
      <button onClick={() => refreshUser("tok2", { ...USER, username: "sol2" })}>refresh</button>
    </div>
  );
}

const renderAuth = () =>
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>
  );

describe("useAuth", () => {
  it("throws outside the provider", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => renderHook(() => useAuth())).toThrow("useAuth must be used within AuthProvider");
  });
});

describe("AuthProvider", () => {
  it("is not loading and doesn't call /auth/me without a stored token", async () => {
    const fetchMock = stubFetch({});
    renderAuth();
    expect(screen.getByTestId("state")).toHaveTextContent("anon");
    await waitFor(() => expect(callsTo(fetchMock, "/health")).toHaveLength(1));
    expect(callsTo(fetchMock, "/auth/me")).toHaveLength(0);
  });

  it("loads the user of a stored token", async () => {
    localStorage.setItem(TOKEN_KEY, "tok1");
    const fetchMock = stubFetch({ "/auth/me": () => json({ user: USER }) });
    renderAuth();
    expect(screen.getByTestId("state")).toHaveTextContent("loading");
    await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent("user:sol"));
    const [, opts] = callsTo(fetchMock, "/auth/me")[0];
    expect(opts.headers.Authorization).toBe("Bearer tok1");
  });

  it.each([401, 403, 404])("forgets an invalid session (%i) and stops loading", async (status) => {
    localStorage.setItem(TOKEN_KEY, "expired");
    stubFetch({ "/auth/me": () => json({ detail: "x" }, status) });
    renderAuth();
    await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent("anon"));
    expect(screen.getByTestId("token")).toHaveTextContent("none");
    expect(screen.getByTestId("error")).toBeEmptyDOMElement();
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
  });

  it.each([500, 503, 408, 429])("keeps the token and reports a server problem (%i)", async (status) => {
    localStorage.setItem(TOKEN_KEY, "tok1");
    stubFetch({ "/auth/me": () => json({}, status) });
    renderAuth();
    await waitFor(() => expect(screen.getByTestId("error")).toHaveTextContent("No pudimos conectar con el servidor."));
    expect(screen.getByTestId("state")).toHaveTextContent("anon");
    expect(screen.getByTestId("token")).toHaveTextContent("tok1");
    expect(localStorage.getItem(TOKEN_KEY)).toBe("tok1");
  });

  it("retries /auth/me on demand", async () => {
    localStorage.setItem(TOKEN_KEY, "tok1");
    let fail = true;
    const fetchMock = stubFetch({ "/auth/me": () => (fail ? json({}, 502) : json({ user: USER })) });
    const user = userEvent.setup();
    renderAuth();
    await waitFor(() => expect(screen.getByTestId("error")).not.toBeEmptyDOMElement());
    fail = false;
    await user.click(screen.getByRole("button", { name: "retry" }));
    await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent("user:sol"));
    expect(screen.getByTestId("error")).toBeEmptyDOMElement();
    expect(callsTo(fetchMock, "/auth/me")).toHaveLength(2);
  });

  it("retries network failures before giving up", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.setItem(TOKEN_KEY, "tok1");
    let attempts = 0;
    stubFetch({
      "/auth/me": () => {
        attempts++;
        if (attempts < 3) throw new TypeError("Failed to fetch");
        return json({ user: USER });
      },
    });
    renderAuth();
    await act(() => vi.advanceTimersByTimeAsync(6000));
    await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent("user:sol"));
    expect(attempts).toBe(3);
  });

  it("logs out: clears the token everywhere", async () => {
    localStorage.setItem(TOKEN_KEY, "tok1");
    stubFetch({ "/auth/me": () => json({ user: USER }) });
    const user = userEvent.setup();
    renderAuth();
    await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent("user:sol"));
    await user.click(screen.getByRole("button", { name: "logout" }));
    expect(screen.getByTestId("state")).toHaveTextContent("anon");
    expect(screen.getByTestId("token")).toHaveTextContent("none");
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
  });

  it("logging out while /auth/me is still pending doesn't leave it loading", async () => {
    localStorage.setItem(TOKEN_KEY, "tok1");
    stubFetch({ "/auth/me": () => new Promise(() => {}) });
    const user = userEvent.setup();
    renderAuth();
    expect(screen.getByTestId("state")).toHaveTextContent("loading");
    await user.click(screen.getByRole("button", { name: "logout" }));
    expect(screen.getByTestId("state")).toHaveTextContent("anon");
  });

  it("logs in with Google and stores the session token", async () => {
    const fetchMock = stubFetch({
      "/auth/google": () => json({ token: "newtok", user: USER }),
      "/auth/me": () => json({ user: USER }),
    });
    const user = userEvent.setup();
    renderAuth();
    await user.click(screen.getByRole("button", { name: "login" }));
    await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent("user:sol"));
    expect(localStorage.getItem(TOKEN_KEY)).toBe("newtok");
    const [, opts] = callsTo(fetchMock, "/auth/google")[0];
    expect(opts.method).toBe("POST");
    expect(JSON.parse(opts.body)).toEqual({ credential: "google-cred" });
  });

  it("surfaces the server's login error and stays logged out", async () => {
    stubFetch({ "/auth/google": () => json({ detail: "Cuenta bloqueada" }, 403) });
    const user = userEvent.setup();
    renderAuth();
    await user.click(screen.getByRole("button", { name: "login" }));
    await waitFor(() => expect(document.title).toBe("Cuenta bloqueada"));
    expect(screen.getByTestId("state")).toHaveTextContent("anon");
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    document.title = "";
  });

  it("explains a login response that isn't JSON", async () => {
    stubFetch({ "/auth/google": () => ({ ok: false, status: 502, json: () => Promise.reject(new SyntaxError("bad")) }) });
    const user = userEvent.setup();
    renderAuth();
    await user.click(screen.getByRole("button", { name: "login" }));
    await waitFor(() => expect(document.title).toBe("Error del servidor (502). Intentá de nuevo."));
    document.title = "";
  });

  it("keeps the session on a network blip after refreshUser swaps the token", async () => {
    localStorage.setItem(TOKEN_KEY, "tok1");
    stubFetch({
      "/auth/me": (opts) => {
        if (opts.headers.Authorization === "Bearer tok1") return json({ user: USER });
        return json({}, 500);
      },
    });
    const user = userEvent.setup();
    renderAuth();
    await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent("user:sol"));
    await user.click(screen.getByRole("button", { name: "refresh" }));
    expect(screen.getByTestId("token")).toHaveTextContent("tok2");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId("state")).toHaveTextContent("user:sol2");
    expect(screen.getByTestId("error")).toBeEmptyDOMElement();
  });
});
