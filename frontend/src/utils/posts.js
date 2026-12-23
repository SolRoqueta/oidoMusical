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

export function deletePost(postId) {
  return request(`/posts/${postId}`, { method: "DELETE" }, "No se pudo borrar la publicación");
}

export function getFeed(cursor) {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
  return request(`/posts/feed${query}`, {}, "No se pudo cargar el feed");
}
