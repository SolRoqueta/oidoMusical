import { apiRequest } from "./api";

const request = apiRequest;

export function getProfileExtras() {
  return request("/profile/extras", {}, "No se pudo cargar el perfil");
}

export function updateProfileExtras(extras) {
  return request(
    "/profile/extras",
    { method: "PUT", body: JSON.stringify(extras) },
    "No se pudo guardar el perfil"
  );
}

export async function getGenres() {
  const data = await request("/game/genres", {}, "No se pudieron cargar los géneros");
  return data.genres || [];
}

export async function searchTracks(query) {
  const data = await request(
    `/profile/search/tracks?q=${encodeURIComponent(query)}`,
    {},
    "No se pudieron buscar canciones"
  );
  return data.results || [];
}

export async function searchArtists(query) {
  const data = await request(
    `/profile/search/artists?q=${encodeURIComponent(query)}`,
    {},
    "No se pudieron buscar artistas"
  );
  return data.results || [];
}

// Deezer preview URLs expire, so the backend resolves a fresh one each time.
export async function getTrackPreview(trackId) {
  const data = await request(`/profile/tracks/${trackId}/preview`, {}, "No se pudo cargar el fragmento");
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
