import { variantById } from "./gameVariants";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

export const POST_COMMENT_MAX_LENGTH = 280;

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

export function publishSong(song, comment) {
  return request(
    "/posts",
    {
      method: "POST",
      body: JSON.stringify({ type: "song", song: { title: song.title, artist: song.artist }, comment }),
    },
    "No se pudo publicar"
  );
}

// A game result the server recorded (solo run or room game), by its id.
export function publishGameResult(resultId, comment) {
  return request(
    "/posts",
    { method: "POST", body: JSON.stringify({ type: "game", resultId, comment }) },
    "No se pudo publicar"
  );
}

const ROOM_MODE_LABELS = { in_person: "en persona", online: "en línea" };

// Header verb of a game post: "jugó en solitario", "jugó en línea", ...
export function gameModeText(mode) {
  return mode === "solo" ? "jugó en solitario" : `jugó ${ROOM_MODE_LABELS[mode] || "una partida"}`;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// { headline, detail } of a game result. `own` = said to the player ("Saliste")
// instead of about them ("Salió").
export function describeGameResult(result, own = false) {
  // Older results have no variant: they were all "normal"
  const variant = result.variant && result.variant !== "normal" ? variantById(result.variant).label : "";
  const withVariant = (text) => [variant, text].filter(Boolean).join(" · ");
  if (result.mode === "solo") {
    const headline = `${own ? "Adivinaste" : "Adivinó"} ${result.score} de ${plural(result.rounds, "canción", "canciones")}`;
    const detail = result.bestStreak ? `Mejor racha: ${result.bestStreak} seguidas` : "";
    return { headline, detail: withVariant(detail) };
  }
  const headline = `${own ? "Saliste" : "Salió"} ${result.place}.º de ${plural(result.players, "jugador", "jugadores")}`;
  const detail = `${plural(result.score, "punto", "puntos")} en ${plural(result.rounds, "ronda", "rondas")}`;
  return { headline, detail: withVariant(detail) };
}

export function deletePost(postId) {
  return request(`/posts/${postId}`, { method: "DELETE" }, "No se pudo borrar la publicación");
}

export function getFeed(cursor) {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
  return request(`/posts/feed${query}`, {}, "No se pudo cargar el feed");
}

export function getPost(postId) {
  return request(`/posts/${postId}`, {}, "Esta publicación ya no está disponible");
}

// Returns [] on failure unless `throwOnError`, so a caller can tell "nobody
// hummed yet" from a network error.
export async function getTopSongsToday({ throwOnError = false } = {}) {
  try {
    return await request("/songs/top-today", {}, "No se pudo cargar el top del día");
  } catch (err) {
    if (throwOnError) throw err;
    return [];
  }
}

export function formatPostDate(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return "recién";
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `hace ${hours} h`;
  return date.toLocaleDateString("es-AR", { day: "numeric", month: "short" });
}

export function reactToPost(postId, reaction) {
  return request(
    `/posts/${postId}/reaction`,
    { method: "PUT", body: JSON.stringify({ reaction }) },
    "No se pudo reaccionar"
  );
}

export const COMMENT_MAX_LENGTH = 300;

export function getComments(postId) {
  return request(`/posts/${postId}/comments`, {}, "No se pudieron cargar los comentarios");
}

export function addComment(postId, body) {
  return request(
    `/posts/${postId}/comments`,
    { method: "POST", body: JSON.stringify({ body }) },
    "No se pudo comentar"
  );
}

export function deleteComment(postId, commentId) {
  return request(`/posts/${postId}/comments/${commentId}`, { method: "DELETE" }, "No se pudo borrar el comentario");
}

export const REPORT_REASONS = [
  { value: "inapropiado", label: "Contenido inapropiado" },
  { value: "spam", label: "Spam" },
  { value: "otro", label: "Otro" },
];

export function reportPost(postId, reason) {
  return request(
    `/posts/${postId}/report`,
    { method: "POST", body: JSON.stringify({ reason }) },
    "No se pudo enviar el reporte"
  );
}

export function reportComment(postId, commentId, reason) {
  return request(
    `/posts/${postId}/comments/${commentId}/report`,
    { method: "POST", body: JSON.stringify({ reason }) },
    "No se pudo enviar el reporte"
  );
}
