import { apiRequest } from "./api";

export function createRoom(invitedIds) {
  return apiRequest(
    "/game/rooms",
    { method: "POST", body: JSON.stringify({ invited_ids: invitedIds }) },
    "No se pudo crear la sala"
  );
}

// Resolves to [] on failure: the page renders it as "no rooms".
export function getMyRooms() {
  return apiRequest("/game/rooms", {}, "No se pudieron cargar las salas").catch(() => []);
}

export function closeRoom(roomId) {
  return apiRequest(`/game/rooms/${encodeURIComponent(roomId)}`, { method: "DELETE" }, "No se pudo cerrar la sala");
}
