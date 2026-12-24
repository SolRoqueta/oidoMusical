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

// fetch() that turns a network failure (TypeError "Failed to fetch") into a readable error
async function request(url, options) {
  try {
    return await fetch(url, options);
  } catch {
    throw new Error("No pudimos conectar con el servidor. Revisá tu conexión");
  }
}

function parseError(data, fallback) {
  if (typeof data.detail === "string") return data.detail;
  if (Array.isArray(data.detail)) return data.detail.map((e) => e.msg).join(", ");
  return fallback;
}

// `postId`: a challenge, the song of that post is the first round (#58)
export async function createRoom(invitedIds, postId = null) {
  const res = await request(`${API_URL}/game/rooms`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(postId ? { invited_ids: invitedIds, post_id: postId } : { invited_ids: invitedIds }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(parseError(data, "Error al crear sala"));
  }
  return await res.json();
}

// `throwOnError`: throw instead of returning [] when the list can't be loaded,
// so the caller can tell "no rooms" from "couldn't load them"
export async function getMyRooms({ throwOnError = false } = {}) {
  try {
    const res = await fetch(`${API_URL}/game/rooms`, {
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error("No pudimos cargar tus salas");
    return await res.json();
  } catch {
    if (throwOnError) throw new Error("No pudimos cargar tus salas");
    return [];
  }
}

export async function closeRoom(roomId) {
  const res = await request(`${API_URL}/game/rooms/${roomId}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(parseError(data, "Error al cerrar sala"));
  }
  return await res.json();
}

async function readJson(res, fallback) {
  let data = {};
  try {
    data = await res.json();
  } catch {
    // Non-JSON error page
  }
  if (!res.ok) throw new Error(parseError(data, fallback));
  return data;
}

// Room invite links (#83). The returned path is relative to the app origin.
export async function createRoomInvite(roomId) {
  const res = await fetch(`${API_URL}/game/rooms/${encodeURIComponent(roomId)}/invite-link`, {
    method: "POST",
    headers: authHeaders(),
  });
  return readJson(res, "No se pudo generar el link de la sala");
}

export async function joinRoomInvite(token) {
  const res = await fetch(`${API_URL}/game/room-invite/${encodeURIComponent(token)}/join`, {
    method: "POST",
    headers: authHeaders(),
  });
  return readJson(res, "No se pudo entrar a la sala");
}

export async function requestFromRoomInvite(token) {
  const res = await fetch(`${API_URL}/game/room-invite/${encodeURIComponent(token)}/request`, {
    method: "POST",
    headers: authHeaders(),
  });
  return readJson(res, "No se pudo enviar la solicitud de amistad");
}
