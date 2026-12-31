import { createContext, useContext, useState, useEffect } from "react";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";
const AuthContext = createContext(null);

async function fetchWithRetry(url, options = {}, retries = 2, delay = 3000) {
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(url, options);
      return res;
    } catch (err) {
      if (i === retries) throw err;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [token, setToken] = useState(() => localStorage.getItem("oidoMusical_token"));
  const [loading, setLoading] = useState(true);
  const [backendReady, setBackendReady] = useState(false);

  // Wake up backend on mount (handles Render free-tier cold start)
  useEffect(() => {
    fetch(`${API_URL}/health`).then(() => setBackendReady(true)).catch(() => {
      // Retry once after 3s if backend is sleeping
      setTimeout(() => {
        fetch(`${API_URL}/health`).then(() => setBackendReady(true)).catch(() => setBackendReady(true));
      }, 3000);
    });
  }, []);

  // Bumped by retryAuth() to check the saved session again
  const [authAttempt, setAuthAttempt] = useState(0);
  // The saved session couldn't be checked (server asleep, offline): keep the
  // token and offer a retry instead of signing the user out.
  const [authUnreachable, setAuthUnreachable] = useState(false);

  useEffect(() => {
    if (!token) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    fetchWithRetry(`${API_URL}/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(async (res) => {
        if (res.status === 401 || res.status === 403) {
          // The server rejected the token: this session is really over
          const err = new Error("unauthorized");
          err.unauthorized = true;
          throw err;
        }
        if (!res.ok) throw new Error(`status ${res.status}`);
        const data = await res.json();
        if (!cancelled) setUser(data.user);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err.unauthorized) {
          localStorage.removeItem("oidoMusical_token");
          setToken(null);
          setUser(null);
        } else {
          setAuthUnreachable(true);
        }
      })
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [token, authAttempt]);

  const retryAuth = () => {
    setAuthUnreachable(false);
    setLoading(true);
    setAuthAttempt((n) => n + 1);
  };

  const loginWithGoogle = async (credential) => {
    let res;
    try {
      res = await fetchWithRetry(`${API_URL}/auth/google`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credential }),
      });
    } catch {
      throw new Error("No pudimos conectarnos con el servidor. Puede estar arrancando: probá de nuevo en unos segundos.");
    }
    let data;
    try {
      data = await res.json();
    } catch {
      throw new Error("El servidor tuvo un problema. Probá de nuevo en un rato.");
    }
    if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : "No pudimos iniciar sesión con Google. Probá de nuevo.");
    localStorage.setItem("oidoMusical_token", data.token);
    setToken(data.token);
    setUser(data.user);
  };

  const logout = () => {
    localStorage.removeItem("oidoMusical_token");
    setToken(null);
    setUser(null);
    setAuthUnreachable(false);
  };

  const refreshUser = (newToken, newUser) => {
    setToken(newToken);
    setUser(newUser);
  };

  return (
    <AuthContext.Provider value={{ user, token, loading, backendReady, authUnreachable, retryAuth, loginWithGoogle, logout, refreshUser }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
