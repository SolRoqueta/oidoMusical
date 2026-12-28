import { useState, useEffect, useRef } from "react";
import { AuthContext } from "./useAuth";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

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
  // Only waits for /auth/me when there is a token to check.
  const [loading, setLoading] = useState(() => Boolean(token));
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
    // No token: nothing to check. Whatever clears the token (logout, an invalid
    // session) also resets loading/authError itself.
    if (!token) return;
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
          setLoading(false);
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
      throw new Error("No se pudo conectar al servidor. Puede estar iniciando, intentá de nuevo en unos segundos.");
    }
    let data;
    try {
      data = await res.json();
    } catch {
      throw new Error(`Error del servidor (${res.status}). Intentá de nuevo.`);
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
    setLoading(false);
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
