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

// State of today's challenge. The song ({title, artist, album, cover}) and the
// share text only come once the player finished.
export function getDailyToday() {
  return request("/daily/today", {}, "No se pudo cargar el desafío del día");
}

// The clip unlocked so far of the challenge of `day`, as a Blob (the server cuts
// it to the unlocked seconds; 409 if a new challenge started meanwhile).
export async function getDailyAudio(day) {
  let res;
  try {
    res = await fetch(`${API_URL}/daily/audio?day=${encodeURIComponent(day)}`, { headers: authHeaders() });
  } catch {
    throw new Error("No se pudo conectar con el servidor");
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(parseError(data, "No se pudo cargar el audio"));
  }
  return res.blob();
}

export function guessDaily(day, trackId) {
  return request(
    "/daily/guess",
    { method: "POST", body: JSON.stringify({ day, trackId }) },
    "No se pudo enviar la respuesta"
  );
}

export function skipDaily(day) {
  return request("/daily/skip", { method: "POST", body: JSON.stringify({ day }) }, "No se pudo saltar");
}

export async function getDailyRanking() {
  const data = await request("/daily/ranking", {}, "No se pudo cargar el ranking");
  return data.ranking || [];
}

export async function getDailyStreak() {
  try {
    const data = await request("/daily/streak", {}, "");
    return data.streak || 0;
  } catch {
    return 0;
  }
}

export function publishDailyResult(resultId, comment) {
  return request(
    "/posts",
    { method: "POST", body: JSON.stringify({ type: "daily", resultId, comment }) },
    "No se pudo publicar"
  );
}

const SQUARES = { x: "🟥", s: "⬛", o: "🟩" };

export function dailySquares(marks) {
  return [...(marks || "")].map((m) => SQUARES[m] || "").join("");
}

// "4s", or that it wasn't guessed. `own` = said to the player.
export function dailyScoreText(result, own = false) {
  if (result.solved) return `${result.secondsUsed}s`;
  return own ? "no la sacaste" : "no la sacó";
}

export function streakText(streak) {
  return `${streak} ${streak === 1 ? "día" : "días"} seguidos`;
}
