const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

function getToken() {
  return localStorage.getItem("oidoMusical_token");
}

function authHeaders() {
  const token = getToken();
  return token
    ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
    : { "Content-Type": "application/json" };
}

export async function getHistory({ throwOnError = false } = {}) {
  try {
    const res = await fetch(`${API_URL}/history`, { headers: authHeaders() });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (throwOnError) throw err;
    return [];
  }
}

export async function addToHistory(song) {
  try {
    const res = await fetch(`${API_URL}/history`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(song),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function clearHistory() {
  const res = await fetch(`${API_URL}/history`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error("No se pudo borrar el historial");
}
