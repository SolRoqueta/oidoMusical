const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

function authHeaders() {
  const token = localStorage.getItem("oidoMusical_token");
  return token
    ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
    : { "Content-Type": "application/json" };
}

function parseError(data, fallback) {
  if (typeof data.detail === "string") return data.detail;
  if (Array.isArray(data.detail)) return data.detail.map((e) => e.msg).join(", ");
  return fallback;
}

async function request(path, options, fallback) {
  let res;
  try {
    res = await fetch(`${API_URL}${path}`, { ...options, headers: authHeaders() });
  } catch {
    throw new Error("No se pudo conectar con el servidor");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(parseError(data, fallback));
  return data;
}

// This week's table of the user's league (them + friends), the close time and
// last week's winners among them.
export function getLeague() {
  return request("/league", {}, "No se pudo cargar la liga semanal");
}

// "14/12": a week's Monday (ISO date) as shown in the app.
export function formatWeekDay(isoDate) {
  const [, month, day] = isoDate.split("-");
  return `${day}/${month}`;
}

// "2 d 5 h", "3 h 12 min", "8 min" until `closesAt`.
export function countdownText(closesAt, now = Date.now()) {
  const minutes = Math.max(0, Math.ceil((Date.parse(closesAt) - now) / 60000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return `${days} d ${hours} h`;
  if (hours > 0) return `${hours} h ${minutes % 60} min`;
  return `${minutes} min`;
}

export function pointsText(points) {
  return `${points} ${points === 1 ? "punto" : "puntos"}`;
}
