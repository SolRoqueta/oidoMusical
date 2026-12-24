import { createContext, useContext, useState, useEffect, useRef } from "react";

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
  const userRef = useRef(null);
  useEffect(() => {
    userRef.current = user;
  }, [user]);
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

  // Set when /auth/me could not be reached (network down, server waking up or failing).
  // The token is kept so the session survives; ProtectedRoute offers a retry.
  const [authError, setAuthError] = useState(null);
  const [authAttempt, setAuthAttempt] = useState(0);

  useEffect(() => {
    if (!token) {
      setAuthError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    fetchWithRetry(`${API_URL}/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(async (res) => {
        if (cancelled) return;
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          // The session is really invalid (expired, or the user was deleted): forget it and go to the login.
          localStorage.removeItem("oidoMusical_token");
          setToken(null);
          setUser(null);
          setAuthError(null);
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (cancelled) return;
        setUser(data.user);
        setAuthError(null);
      })
      .catch(() => {
        if (cancelled) return;
        // If a user is already loaded (e.g. refreshUser swapped the token mid-session),
        // keep them: a network blip must not kick an active session out.
        if (userRef.current) return;
        setUser(null);
        setAuthError("No pudimos conectar con el servidor.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token, authAttempt]);

  const retryAuth = () => {
    setAuthError(null);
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
      throw new Error("No se pudo conectar al servidor. Puede estar iniciando, intenta de nuevo en unos segundos.");
    }
    let data;
    try {
      data = await res.json();
    } catch {
      throw new Error(`Error del servidor (${res.status}). Intenta de nuevo.`);
    }
    if (!res.ok) throw new Error(data.detail || "Error al iniciar sesión con Google");
    localStorage.setItem("oidoMusical_token", data.token);
    setToken(data.token);
    setUser(data.user);
  };

  const logout = () => {
    localStorage.removeItem("oidoMusical_token");
    setToken(null);
    setUser(null);
    setAuthError(null);
  };

  const refreshUser = (newToken, newUser) => {
    setToken(newToken);
    setUser(newUser);
  };

  return (
    <AuthContext.Provider value={{ user, token, loading, backendReady, authError, retryAuth, loginWithGoogle, logout, refreshUser }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
