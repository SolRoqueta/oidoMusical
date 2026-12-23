import { useState, useEffect } from "react";
import { getTrackPreview, hasProfileExtras } from "../utils/profile";

// Read-only view of the profile extras, shared by "Mi perfil" and the public profile.
export default function ProfileExtras({ extras, emptyText }) {
  const [audio] = useState(() => new Audio());
  const [playingId, setPlayingId] = useState(null);
  const [loadingId, setLoadingId] = useState(null);
  const [previewError, setPreviewError] = useState(null);

  useEffect(() => {
    audio.onended = () => setPlayingId(null);
    return () => audio.pause();
  }, [audio]);

  const togglePreview = async (song) => {
    setPreviewError(null);
    if (playingId === song.id) {
      audio.pause();
      setPlayingId(null);
      return;
    }
    audio.pause();
    setPlayingId(null);
    setLoadingId(song.id);
    try {
      // Fetched on every play: Deezer preview URLs expire.
      const url = await getTrackPreview(song.id);
      audio.src = url;
      await audio.play();
      setPlayingId(song.id);
    } catch (err) {
      setPreviewError(err.message || "No se pudo reproducir el preview");
    } finally {
      setLoadingId(null);
    }
  };

  if (!hasProfileExtras(extras)) {
    return emptyText ? <p className="profile-extras-empty">{emptyText}</p> : null;
  }

  return (
    <div className="profile-extras">
      {extras.bio && <p className="profile-extras-bio">{extras.bio}</p>}

      {extras.favoriteGenres.length > 0 && (
        <div className="profile-extras-section">
          <h3 className="profile-extras-title">Géneros favoritos</h3>
          <div className="profile-extras-chips">
            {extras.favoriteGenres.map((g) => (
              <span key={g.id} className="profile-extras-chip">{g.name}</span>
            ))}
          </div>
        </div>
      )}

      {extras.favoriteSongs.length > 0 && (
        <div className="profile-extras-section">
          <h3 className="profile-extras-title">Canciones favoritas</h3>
          <ul className="profile-extras-list">
            {extras.favoriteSongs.map((s) => (
              <li key={s.id} className="profile-extras-item">
                {s.cover && <img src={s.cover} alt="" className="profile-extras-cover" />}
                <div className="profile-extras-text">
                  <span className="profile-extras-name">{s.title}</span>
                  <span className="profile-extras-sub">{s.artist}</span>
                </div>
                <button
                  type="button"
                  className="profile-extras-play"
                  onClick={() => togglePreview(s)}
                  disabled={loadingId === s.id}
                  title={playingId === s.id ? "Pausar" : "Escuchar preview"}
                  aria-label={playingId === s.id ? "Pausar" : "Escuchar preview"}
                >
                  {loadingId === s.id ? "…" : playingId === s.id ? "❚❚" : "▶"}
                </button>
              </li>
            ))}
          </ul>
          {previewError && <p className="auth-error">{previewError}</p>}
        </div>
      )}

      {extras.favoriteArtists.length > 0 && (
        <div className="profile-extras-section">
          <h3 className="profile-extras-title">Artistas favoritos</h3>
          <ul className="profile-extras-list">
            {extras.favoriteArtists.map((a) => (
              <li key={a.id} className="profile-extras-item">
                {a.picture && <img src={a.picture} alt="" className="profile-extras-cover round" />}
                <div className="profile-extras-text">
                  <span className="profile-extras-name">{a.name}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {(extras.spotifyUrl || extras.youtubeMusicUrl) && (
        <div className="profile-extras-links">
          {extras.spotifyUrl && (
            <a href={extras.spotifyUrl} target="_blank" rel="noopener noreferrer" className="profile-extras-link spotify">
              Spotify
            </a>
          )}
          {extras.youtubeMusicUrl && (
            <a href={extras.youtubeMusicUrl} target="_blank" rel="noopener noreferrer" className="profile-extras-link ytmusic">
              YouTube Music
            </a>
          )}
        </div>
      )}
    </div>
  );
}
