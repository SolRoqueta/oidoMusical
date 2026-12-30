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

async function request(path, options, fallback) {
  const res = await fetch(`${API_URL}${path}`, { headers: authHeaders(), ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(parseError(data, fallback));
  return data;
}

export function getProfileExtras() {
  return request("/profile/extras", {}, "Error al cargar el perfil");
}

export function updateProfileExtras(extras) {
  return request(
    "/profile/extras",
    { method: "PUT", body: JSON.stringify(extras) },
    "Error al guardar el perfil"
  );
}

export async function getGenres() {
  const data = await request("/game/genres", {}, "Error al cargar los géneros");
  return data.genres || [];
}

export async function searchTracks(query) {
  const data = await request(
    `/profile/search/tracks?q=${encodeURIComponent(query)}`,
    {},
    "Error al buscar canciones"
  );
  return data.results || [];
}

export async function searchArtists(query) {
  const data = await request(
    `/profile/search/artists?q=${encodeURIComponent(query)}`,
    {},
    "Error al buscar artistas"
  );
  return data.results || [];
}

// Deezer preview URLs expire, so the backend resolves a fresh one each time.
export async function getTrackPreview(trackId) {
  const data = await request(`/profile/tracks/${trackId}/preview`, {}, "No se pudo cargar el preview");
  return data.previewUrl;
}

export function hasProfileExtras(extras) {
  return Boolean(
    extras &&
      (extras.bio ||
        extras.favoriteGenres?.length ||
        extras.favoriteSongs?.length ||
        extras.favoriteArtists?.length ||
        extras.spotifyUrl ||
        extras.youtubeMusicUrl)
  );
}

// Game stats of a profile (#49): { solo: { games, hits, rounds, accuracy, bestStreak },
// room: { games, wins }, hums, topGenres: [{ id, name, hits }], daily: { played, solved } }.
// accuracy is a whole percentage, null with no solo rounds.
export async function getStats(userId) {
  try {
    return await request(`/stats/users/${userId}`, {}, "No se pudieron cargar las estadísticas");
  } catch (err) {
    // fetch() itself failing (no connection) throws a TypeError with a message in English.
    if (err instanceof TypeError) throw new Error("No se pudo conectar con el servidor");
    throw err;
  }
}
