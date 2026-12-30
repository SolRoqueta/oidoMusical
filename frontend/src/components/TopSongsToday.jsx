import { useState, useEffect, useRef } from "react";
import { getTopSongsToday } from "../utils/posts";
import SongLinks from "./SongLinks";

export default function TopSongsToday({ refreshKey }) {
  const [songs, setSongs] = useState(null);
  const [error, setError] = useState(null);
  const [retryKey, setRetryKey] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  const headingRef = useRef(null);
  // Set when a retry succeeds: the Reintentar button unmounts, so the heading takes the focus.
  const focusHeadingRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    getTopSongsToday({ throwOnError: true })
      .then((data) => {
        if (cancelled) return;
        setSongs(data);
        setError(null);
        if (retryingRef.current) focusHeadingRef.current = true;
        retryingRef.current = false;
        setRetrying(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err.message);
        retryingRef.current = false;
        setRetrying(false);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey, retryKey]);

  useEffect(() => {
    if (!focusHeadingRef.current || songs === null) return;
    focusHeadingRef.current = false;
    headingRef.current?.focus();
  }, [songs]);

  // The button stays mounted (and the error visible) until the retry succeeds.
  const retry = () => {
    if (retryingRef.current) return;
    retryingRef.current = true;
    setRetrying(true);
    setRetryKey((k) => k + 1);
  };
  const loading = songs === null && !error;

  return (
    <section className="top-today">
      <h2 ref={headingRef} tabIndex={-1}>Lo más tarareado hoy</h2>
      <p role="status" className={loading ? "status loading" : "sr-only"}>{loading ? "Cargando..." : ""}</p>
      <div role="alert">
        {error && songs === null && (
          <>
            <p className="status error">{error}</p>
            <button type="button" className="btn-save" onClick={retry} aria-disabled={retrying || undefined}>
              {retrying ? "Reintentando…" : "Reintentar"}
            </button>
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
