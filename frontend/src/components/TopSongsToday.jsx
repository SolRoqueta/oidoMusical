import { useState, useEffect } from "react";
import { getTopSongsToday } from "../utils/posts";
import SongLinks from "./SongLinks";

export default function TopSongsToday({ refreshKey }) {
  const [songs, setSongs] = useState(null);
  const [error, setError] = useState(null);
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    getTopSongsToday({ throwOnError: true })
      .then((data) => {
        if (cancelled) return;
        setSongs(data);
        setError(null);
      })
      .catch((err) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [refreshKey, retryKey]);

  const retry = () => {
    setError(null);
    setSongs(null);
    setRetryKey((k) => k + 1);
  };
  const loading = songs === null && !error;

  return (
    <section className="top-today">
      <h2>Lo más tarareado hoy</h2>
      <p role="status" className={loading ? "status loading" : "sr-only"}>{loading ? "Cargando..." : ""}</p>
      <div role="alert">
        {error && songs === null && (
          <>
            <p className="status error">{error}</p>
            <button type="button" className="btn-save" onClick={retry}>Reintentar</button>
          </>
        )}
      </div>
      {songs?.length === 0 && <p className="status">Todavía nadie tarareó hoy. ¡Arrancá vos!</p>}
      {songs?.length > 0 && (
        <ol className="top-today-list">
          {songs.map((song, i) => (
            <li key={`${song.title}-${song.artist}`} className="top-today-item">
              <span className="top-today-pos">{i + 1}</span>
              {song.cover ? (
                <img className="top-today-cover" src={song.cover} alt="" loading="lazy" />
              ) : (
                <span className="top-today-cover post-cover-empty" aria-hidden="true">🎵</span>
              )}
              <div className="top-today-info">
                <span className="song-title">{song.title}</span>
                <span className="song-artist">{song.artist}</span>
                <span className="top-today-count">
                  {song.users === 1 ? "1 persona" : `${song.users} personas`}
                </span>
              </div>
              <SongLinks spotifyUrl={song.spotifyUrl} youtubeUrl={song.youtubeUrl} title={song.title} />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
