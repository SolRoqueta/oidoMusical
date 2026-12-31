// Shared HTTP plumbing for the utils/*.js API modules.
export const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

export const NETWORK_ERROR = "No pudimos conectarnos con el servidor. Revisá tu conexión o probá de nuevo en unos segundos.";

export function getToken() {
  try {
    return localStorage.getItem("oidoMusical_token");
  } catch {
    return null;
  }
}

export function authHeaders(json = true) {
  const token = getToken();
  const headers = json ? { "Content-Type": "application/json" } : {};
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

// FastAPI sends `detail` as a string (HTTPException) or a list (422 validation).
export function parseError(data, fallback) {
  if (typeof data?.detail === "string") return data.detail;
  if (Array.isArray(data?.detail)) {
    return data.detail.map((e) => e?.msg).filter(Boolean).join(", ") || fallback;
  }
  return fallback;
}

// fetch + JSON with readable errors: a dropped connection, an HTML error page
// from the host (Render 502 during a cold start) or a non-JSON body never
// leak "Failed to fetch" or "Unexpected token <" to the user.
export async function apiRequest(path, options = {}, fallback = "Algo salió mal. Probá de nuevo.") {
  const isForm = options.body instanceof FormData;
  let res;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...options,
      headers: { ...authHeaders(!isForm), ...options.headers },
    });
  } catch {
    throw new Error(NETWORK_ERROR);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(res.status >= 500 && !data?.detail ? "El servidor tuvo un problema. Probá de nuevo en un rato." : parseError(data, fallback));
    err.status = res.status;
    throw err;
  }
  return data;
}

// Turns any thrown value into text that is safe to show.
export function errorText(err, fallback = "Algo salió mal. Probá de nuevo.") {
  if (err instanceof TypeError) return NETWORK_ERROR; // fetch rejected
  return (err && err.message) || fallback;
}
