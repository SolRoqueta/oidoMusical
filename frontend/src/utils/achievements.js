const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

const EVENT = "oido:achievements";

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

// { streak, achievements: [{ code, icon, title, description, unlocked, progress, id?, posted? }], unlocked }
// Opening a profile can unlock achievements whose data predates them: `unlocked` (own profile only).
export async function getAchievements(userId) {
  const data = await request(`/achievements/users/${userId}`, {}, "No se pudieron cargar los logros");
  announceAchievements(data.unlocked);
  return data;
}

export function publishAchievement(achievementId, comment) {
  return request(
    "/posts",
    { method: "POST", body: JSON.stringify({ type: "badge", resultId: achievementId, comment }) },
    "No se pudo publicar"
  );
}

// Shows the toast for achievements a response says were just unlocked (AchievementToasts).
export function announceAchievements(list) {
  if (Array.isArray(list) && list.length > 0) {
    window.dispatchEvent(new CustomEvent(EVENT, { detail: list }));
  }
}

export function onAchievements(handler) {
  const listener = (e) => handler(e.detail);
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}

export function playStreakText(streak) {
  return `${streak} ${streak === 1 ? "día" : "días"} seguidos jugando`;
}
