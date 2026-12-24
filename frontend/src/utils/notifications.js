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

// { notifications, nextBefore, unread }; pass nextBefore to get the next page.
export function getNotifications(before) {
  const query = before ? `?before=${before}` : "";
  return request(`/notifications${query}`, {}, "No se pudieron cargar las notificaciones");
}

export async function getUnreadCount() {
  const data = await request("/notifications/unread-count", {}, "");
  return data.count;
}

export function markNotificationRead(id) {
  return request(`/notifications/${id}/read`, { method: "POST" }, "No se pudo marcar como leída");
}

export function markAllNotificationsRead() {
  return request("/notifications/read-all", { method: "POST" }, "No se pudieron marcar como leídas");
}
