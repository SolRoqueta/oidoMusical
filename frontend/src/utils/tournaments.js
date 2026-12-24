const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

export const TOURNAMENT_SIZES = [4, 8, 16];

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

function post(path, body, fallback) {
  return request(path, { method: "POST", body: body ? JSON.stringify(body) : undefined }, fallback);
}

export function getTournaments() {
  return request("/tournaments", {}, "No se pudieron cargar los torneos");
}

export function getTournament(id) {
  return request(`/tournaments/${id}`, {}, "No se pudo cargar el torneo");
}

export function createTournament(size, invitedIds) {
  return post("/tournaments", { size, invited_ids: invitedIds }, "No se pudo armar el torneo");
}

export function inviteToTournament(id, invitedIds) {
  return post(`/tournaments/${id}/invite`, { invited_ids: invitedIds }, "No se pudo invitar");
}

export function respondTournament(id, accept) {
  return post(`/tournaments/${id}/respond`, { accept }, "No se pudo responder la invitación");
}

export function cancelTournament(id) {
  return post(`/tournaments/${id}/cancel`, null, "No se pudo cancelar el torneo");
}

// { roomId } of the match's room (created if needed)
export function playMatch(id, matchId) {
  return post(`/tournaments/${id}/matches/${matchId}/play`, null, "No se pudo abrir el partido");
}

export function publishTournament(id, comment) {
  return post("/posts", { type: "tourney", resultId: id, comment }, "No se pudo publicar");
}

// "Final", "Semifinal", "Cuartos de final", "Octavos de final" (rounds left to the end)
export function roundName(round, rounds) {
  const left = rounds - round;
  if (left === 0) return "Final";
  if (left === 1) return "Semifinal";
  if (left === 2) return "Cuartos de final";
  return "Octavos de final";
}

export function deadlineText(seconds) {
  if (seconds == null) return "";
  if (seconds <= 0) return "Venció el plazo";
  const hours = Math.floor(seconds / 3600);
  if (hours >= 1) return `Quedan ${hours} h para jugarlo`;
  return `Quedan ${Math.max(Math.ceil(seconds / 60), 1)} min para jugarlo`;
}

export const REASON_TEXT = {
  played: "",
  coin: "por sorteo tras el empate",
  forfeit: "por abandono",
  deadline: "porque venció el plazo",
};

export const STATUS_TEXT = {
  pending: "Esperando jugadores",
  active: "En juego",
  finished: "Terminado",
  cancelled: "Cancelado",
};
