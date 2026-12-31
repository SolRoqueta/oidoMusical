import { useState, useRef, useCallback, useEffect } from "react";
import { addToHistory } from "../utils/history";
import WaveformPlayer from "./WaveformPlayer";
import PublishSongPrompt from "./PublishSongPrompt";
import { pickMimeType, extensionFor, micErrorText } from "../utils/recording";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

export default function AudioRecorder({ onHistoryUpdate, onPublished, onRecognized }) {
  const [recording, setRecording] = useState(false);
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState(null);
  const [error, setError] = useState(null);
  const [audioUrl, setAudioUrl] = useState(null);
  const [saved, setSaved] = useState({});
  // index -> "ask" (prompt open) | "published" | "dismissed"
  const [publishState, setPublishState] = useState({});
  const [starting, setStarting] = useState(false);
  const [elapsed, setElapsed] = useState(0); // seconds since the mic went live
  const mediaRecorder = useRef(null);
  const chunks = useRef([]);
  const streamRef = useRef(null);
  const startingRef = useRef(false);
  const unmounted = useRef(false);

  // Visible recording clock: a non-audio cue that the mic is live.
  useEffect(() => {
    if (!recording) return;
    setElapsed(0);
    const started = Date.now();
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 250);
    return () => clearInterval(id);
  }, [recording]);

  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      const r = mediaRecorder.current;
      if (r) {
        r.onstop = null;
        if (r.state !== "inactive") r.stop();
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  const startRecording = async () => {
    if (startingRef.current || mediaRecorder.current?.state === "recording") return;
    setResults(null);
    setError(null);
    setSaved({});
    setPublishState({});
    if (audioUrl) {
      URL.revokeObjectURL(audioUrl);
      setAudioUrl(null);
    }
    if (typeof window.MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setError("Tu navegador no soporta la grabación de audio.");
      return;
    }
    let stream = null;
    startingRef.current = true;
    setStarting(true);
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      startingRef.current = false;
      setStarting(false);
      setError(micErrorText(err));
      return;
    }
    startingRef.current = false;
    if (unmounted.current) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    setStarting(false);
    streamRef.current = stream;
    try {
      const mimeType = pickMimeType();
      mediaRecorder.current = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      chunks.current = [];

      mediaRecorder.current.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.current.push(e.data);
      };

      mediaRecorder.current.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        sendAudio();
      };

      mediaRecorder.current.start();
      setRecording(true);
    } catch {
      stream?.getTracks().forEach((t) => t.stop());
      mediaRecorder.current = null;
      setError("Tu navegador no soporta la grabación de audio.");
    }
  };

  const stopRecording = () => {
    if (mediaRecorder.current && mediaRecorder.current.state !== "inactive") {
      mediaRecorder.current.stop();
      setRecording(false);
    }
  };

  const sendAudio = async () => {
    setLoading(true);
    const mimeType =
      mediaRecorder.current?.mimeType || chunks.current[0]?.type || "audio/webm";
    const blob = new Blob(chunks.current, { type: mimeType });
    setAudioUrl(URL.createObjectURL(blob));
    const formData = new FormData();
    formData.append("audio", blob, `recording.${extensionFor(mimeType)}`);

    try {
      const token = localStorage.getItem("oidoMusical_token");
      const res = await fetch(`${API_URL}/recognize`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: formData,
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        setError(typeof errData.detail === "string" ? errData.detail : "Algo falló de nuestro lado. Probá de nuevo en un rato.");
        return;
      }
      const data = await res.json();
      setResults(data);
      // /recognize already logged the match, so the top of the day may have changed.
      if (data.found) onRecognized?.();
    } catch {
      setError("No pudimos enviar tu grabación. Revisá tu conexión y probá de nuevo.");
    } finally {
      setLoading(false);
    }
  };

  const handleSave = useCallback(async (song, index) => {
    if (saved[index]) return;
    setSaved((prev) => ({ ...prev, [index]: true }));
    setPublishState((prev) => (prev[index] ? prev : { ...prev, [index]: "ask" }));
    await addToHistory(song);
    onHistoryUpdate?.();
  }, [onHistoryUpdate, saved]);

  const announcement = recording
    ? "Grabando. Te escucho."
    : loading
      ? "Buscando tu canción."
      : error
        ? error
        : results
          ? results.found
            ? results.songs.length === 1
              ? `¡Es esta! ${results.songs[0].title}, de ${results.songs[0].artist}.`
              : `Encontré ${results.songs.length} canciones posibles.`
            : "Esta no la pude reconocer. Probá otra vez."
          : "";

  return (
    <div className="recorder">
      <p className="sr-only" role="status" aria-live="polite">{announcement}</p>
      <div className="recorder-controls">
        {!recording ? (
          <button className="btn btn-record" onClick={startRecording} disabled={loading || starting}>
            {results && !results.found ? "Probar de nuevo" : "Tararear"}
          </button>
        ) : (
          <button className="btn btn-stop" onClick={stopRecording}>
            Detener
          </button>
        )}
      </div>

      {recording && (
        <p className="status recording recorder-live">
          <span className="recorder-live-dot" aria-hidden="true" />
          <span>Te escucho… tarareá la parte que más te acordás</span>
          <span className="recorder-clock" aria-hidden="true">
            {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}
          </span>
        </p>
      )}

      {audioUrl && (
        <div className="playback">
          <p className="playback-label">Tu grabación:</p>
          <WaveformPlayer src={audioUrl} />
        </div>
      )}

      {loading && (
        <div className="recorder-searching">
          <span className="recorder-searching-bars" aria-hidden="true">
            <span /><span /><span /><span /><span />
          </span>
          <span className="status loading">Buscando tu canción…</span>
        </div>
      )}
      {error && <p className="status error">{error}</p>}

      {results && (
        <div className="results">
          {results.found ? (
            <>
              <h2 className="results-heading">
                {results.songs.length === 1 ? "¡Es esta!" : "¿Es alguna de estas?"}
              </h2>
              <ul className="song-list">
                {results.songs.map((song, i) => (
                  <li key={i} className="song-item" style={{ "--i": i }}>
                    <span className="song-title">{song.title}</span>
                    <span className="song-artist">{song.artist}</span>
                    {song.album && <span className="song-album">{song.album}</span>}
                    <div className="song-actions">
                      <div className="song-links">
                        <a
                          href={song.spotifyUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="song-link spotify-link"
                          title="Abrir en Spotify"
                          onClick={() => handleSave(song, i)}
                        >
                          <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                            <path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z"/>
                          </svg>
                        </a>
                        <a
                          href={song.youtubeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="song-link youtube-link"
                          title="Abrir en YouTube"
                          onClick={() => handleSave(song, i)}
                        >
                          <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                            <path d="M23.498 6.186a3.016 3.016 0 00-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 00.502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 002.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 002.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/>
                          </svg>
                        </a>
                      </div>
                      <button
                        className={`btn-save ${saved[i] ? "btn-saved" : ""}`}
                        onClick={() => handleSave(song, i)}
                        disabled={saved[i]}
                        title={saved[i] ? "Guardada" : "Guardar en historial"}
                      >
                        {saved[i] ? (
                          <>
                            <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
                            </svg>
                            Guardada
                          </>
                        ) : (
                          <>
                            <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                              <path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/>
                            </svg>
                            Guardar
                          </>
                        )}
                      </button>
                    </div>
                    {publishState[i] === "ask" && (
                      <PublishSongPrompt
                        song={song}
                        onDone={(published) => {
                          setPublishState((prev) => ({ ...prev, [i]: published ? "published" : "dismissed" }));
                          if (published) onPublished?.();
                        }}
                      />
                    )}
                    {publishState[i] === "published" && (
                      <p className="publish-done">Publicada para tus amigos</p>
                    )}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <div className="results-miss">
              <p className="results-miss-title">Esta no la pude reconocer</p>
              <p className="results-miss-hint">
                Probá otra vez, más cerca del micrófono y unos segundos más.
                Si podés, buscá un lugar con menos ruido.
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
