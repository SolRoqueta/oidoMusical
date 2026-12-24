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

function parseError(data, fallback) {
  if (typeof data.detail === "string") return data.detail;
  if (Array.isArray(data.detail)) return data.detail.map((e) => e.msg).join(", ");
  return fallback;
}

// List fetchers return [] on failure by default. Pass { throwOnError: true } to
// tell a network/server error apart from an empty list.
async function fetchList(url, throwOnError, fallback) {
  try {
    const res = await fetch(url, { headers: authHeaders() });
    if (!res.ok) {
      if (!throwOnError) return [];
      let data = {};
      try {
        data = await res.json();
      } catch {
        // Non-JSON error page
      }
      throw new Error(parseError(data, fallback));
    }
    return await res.json();
  } catch (err) {
    if (throwOnError) throw err;
    return [];
  }
}

export async function searchUsers(query, { throwOnError = false } = {}) {
  return fetchList(
    `${API_URL}/social/search?q=${encodeURIComponent(query)}`,
    throwOnError,
    "No pudimos cargar los usuarios"
  );
}

export async function sendFriendRequest(receiverId) {
  const res = await fetch(`${API_URL}/social/friends/request`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ receiver_id: receiverId }),
  });
  if (!res.ok) {
    const data = await res.json();
    throw new Error(parseError(data, "Error al enviar solicitud"));
  }
  return await res.json();
}

export async function getPendingRequests({ throwOnError = false } = {}) {
  return fetchList(
    `${API_URL}/social/friends/requests`,
    throwOnError,
    "No pudimos cargar las solicitudes"
  );
}

export async function acceptRequest(requestId) {
  const res = await fetch(
    `${API_URL}/social/friends/requests/${requestId}/accept`,
    { method: "PUT", headers: authHeaders() }
  );
  if (!res.ok) {
    const data = await res.json();
    throw new Error(parseError(data, "Error al aceptar solicitud"));
  }
  return await res.json();
}

export async function rejectRequest(requestId) {
  const res = await fetch(
    `${API_URL}/social/friends/requests/${requestId}/reject`,
    { method: "PUT", headers: authHeaders() }
  );
  if (!res.ok) {
    const data = await res.json();
    throw new Error(parseError(data, "Error al rechazar solicitud"));
  }
  return await res.json();
}

export async function getFriends({ throwOnError = false } = {}) {
  return fetchList(`${API_URL}/social/friends`, throwOnError, "No pudimos cargar tus amigos");
}

export async function removeFriend(friendshipId) {
  const res = await fetch(`${API_URL}/social/friends/${friendshipId}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!res.ok) {
    const data = await res.json();
    throw new Error(parseError(data, "Error al eliminar amigo"));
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

// Invite links (Compartir perfil). The returned path is relative to the app origin.
export async function createInvite() {
  const res = await fetch(`${API_URL}/social/invite`, {
    method: "POST",
    headers: authHeaders(),
  });
  return readJson(res, "No se pudo generar el link para compartir");
}

export async function getInvite(token) {
  const res = await fetch(`${API_URL}/social/invite/${encodeURIComponent(token)}`, {
    headers: authHeaders(),
  });
  return readJson(res, "No se pudo cargar la invitación");
}

export async function requestFromInvite(token) {
  const res = await fetch(`${API_URL}/social/invite/${encodeURIComponent(token)}/request`, {
    method: "POST",
    headers: authHeaders(),
  });
  return readJson(res, "No se pudo enviar la solicitud de amistad");
}

export async function getPublicProfile(userId) {
  const res = await fetch(`${API_URL}/social/users/${userId}`, {
    headers: authHeaders(),
  });
  if (!res.ok) {
    const data = await res.json();
    throw new Error(parseError(data, "Error al cargar perfil"));
  }
  return await res.json();
}
