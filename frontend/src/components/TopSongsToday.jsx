import { useState, useEffect } from "react";
import { getTopSongsToday } from "../utils/posts";
import SongLinks from "./SongLinks";

export default function TopSongsToday({ refreshKey }) {
  const [songs, setSongs] = useState(null);

  useEffect(() => {
    let cancelled = false;
    getTopSongsToday().then((data) => !cancelled && setSongs(data));
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  return (
    <section className="top-today">
      <h2>Lo más tarareado hoy</h2>
      {songs === null && <p className="status loading">Cargando...</p>}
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
