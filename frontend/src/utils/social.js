import { apiRequest } from "./api";

// List loaders resolve to [] on failure: the pages render them as empty lists.
const orEmpty = (promise) => promise.catch(() => []);

export function searchUsers(query) {
  return orEmpty(apiRequest(`/social/search?q=${encodeURIComponent(query)}`, {}, "No se pudieron cargar los usuarios"));
}

export function sendFriendRequest(receiverId) {
  return apiRequest(
    "/social/friends/request",
    { method: "POST", body: JSON.stringify({ receiver_id: receiverId }) },
    "No se pudo enviar la solicitud"
  );
}

export function getPendingRequests() {
  return orEmpty(apiRequest("/social/friends/requests", {}, "No se pudieron cargar las solicitudes"));
}

export function acceptRequest(requestId) {
  return apiRequest(`/social/friends/requests/${requestId}/accept`, { method: "PUT" }, "No se pudo aceptar la solicitud");
}

export function rejectRequest(requestId) {
  return apiRequest(`/social/friends/requests/${requestId}/reject`, { method: "PUT" }, "No se pudo rechazar la solicitud");
}

export function getFriends() {
  return orEmpty(apiRequest("/social/friends", {}, "No se pudieron cargar tus amigos"));
}

export function removeFriend(friendshipId) {
  return apiRequest(`/social/friends/${friendshipId}`, { method: "DELETE" }, "No se pudo eliminar al amigo");
}

// Invite links (Compartir perfil). The returned path is relative to the app origin.
export function createInvite() {
  return apiRequest("/social/invite", { method: "POST" }, "No se pudo generar el link para compartir");
}

export function getInvite(token) {
  return apiRequest(`/social/invite/${encodeURIComponent(token)}`, {}, "No se pudo cargar la invitación");
}

export function requestFromInvite(token) {
  return apiRequest(
    `/social/invite/${encodeURIComponent(token)}/request`,
    { method: "POST" },
    "No se pudo enviar la solicitud de amistad"
  );
}

export function getPublicProfile(userId) {
  return apiRequest(`/social/users/${encodeURIComponent(userId)}`, {}, "No se pudo cargar el perfil");
}
